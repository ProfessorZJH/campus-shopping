import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import 'react-dom';
import * as VueRuntime from 'vue';
import { renderToString } from 'vue/server-renderer';
import { compileScript, parse as parseSfc } from '@vue/compiler-sfc';
import ts from 'typescript';
import { createParser, createStreamingParser } from '@openuidev/lang-core';
import { openuiStaticCssPlugin } from '../scripts/openuiStaticCssPlugin.mjs';
import { registerSfcTestHooks } from './sfc-loader.mjs';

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
  const dynamicIconsTarget = join(
    nodeModulesRoot,
    '@openuidev/react-components/dist/components/_shared/icons/dynamicIconImports.mjs',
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
    dynamicIconsTarget,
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
    if (absTarget === dynamicIconsTarget) {
      assert.match(transformed.code, /ALL_LUCIDE_NAMES = new Set\(/);
      assert.match(transformed.code, /ALL_LUCIDE_NAMES\.has\(name\)/);
      const setMatch = /const ALL_LUCIDE_NAMES = new Set\(("[^"]+")\.split\(","\)\);/.exec(
        transformed.code,
      );
      assert.ok(setMatch, 'Transformed dynamicIconImports.mjs must embed ALL_LUCIDE_NAMES set');
      const allLucideSet = new Set(JSON.parse(setMatch[1]).split(','));
      assert.ok(allLucideSet.size > 1500, 'ALL_LUCIDE_NAMES must include all Lucide icon names');
      assert.equal(
        allLucideSet.has('pizza'),
        true,
        'isLucideIconName("pizza") must be true so List falls back cleanly instead of printing literal "pizza"',
      );
      assert.equal(allLucideSet.has('not-a-real-lucide-icon-xyz'), false);
    }
  }
  // All 7 real targets hit -> buildEnd succeeds cleanly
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

test('Grade A- Final Closure Track 1: @AuthUnitPrice, universal component guard, cross-SKU collision, synonyms, split nodes, Chart drop, and real reactive $q1/$people/$budget store', async () => {
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const {
    OpenUiIslandRuntime,
    computeAuthorityTruthSignature,
    sanitizeChartRows,
    computeAllowedAuthorityNumbers,
  } = await import('../src/genui/openui/reactIsland.ts');
  const { getSkuUnitPriceCent } = await import('../src/genui/openui/authorityGuard.ts');

  const noopBridge = {
    reportSkuQty() {},
    reportBudgetYuan() {},
    reportVariables() {},
  };

  const authClosure = {
    proposalId: 'draft-grade-a-1',
    budgetMaxCent: 6000,
    totalCent: 2590,
    defaultSkuIds: ['sku-1', 'sku-2'],
    proposalQuantities: { 'sku-1': 1, 'sku-2': 1 },
    itemsBySku: {
      'sku-1': {
        skuId: 'sku-1',
        title: '招牌冰美式',
        priceCent: 1290,
        available: 6,
        tradable: true,
        attributes: { caffeineMg: 95, sugarScore: 1 },
      },
      'sku-2': {
        skuId: 'sku-2',
        title: '抹茶贝果',
        priceCent: 1300,
        available: 3,
        tradable: true,
      },
      'sku-3': {
        skuId: 'sku-3',
        title: '无糖原叶乌龙茶',
        priceCent: 550,
        unitPriceLabel: '¥0.80/100ml',
        available: 12,
        tradable: true,
      },
      'sku-4': {
        skuId: 'sku-4',
        title: '高蛋白牛奶',
        priceCent: 680,
        unitPriceCent: 136,
        unitPriceLabel: '¥1.36/100ml',
        available: 10,
        tradable: true,
      },
    },
  };

  // 0. getSkuUnitPriceCent parses unitPriceLabel when unitPriceCent is omitted, and signature tracks unitPrice changes
  assert.equal(getSkuUnitPriceCent(authClosure.itemsBySku['sku-3']), 80);
  assert.equal(getSkuUnitPriceCent(authClosure.itemsBySku['sku-4']), 136);
  const authUnitLabelChanged = {
    ...authClosure,
    itemsBySku: {
      ...authClosure.itemsBySku,
      'sku-3': { ...authClosure.itemsBySku['sku-3'], unitPriceLabel: '¥0.90/100ml' },
    },
  };
  assert.notEqual(
    computeAuthorityTruthSignature(authClosure),
    computeAuthorityTruthSignature(authUnitLabelChanged),
  );

  // 1. Cross-SKU price & stock collision guard
  const crossSkuProgram = [
    'root = Col([c1, c2, c3, c4, c5, ok1, ok2])',
    'c1 = Label("招牌冰美式 ¥13.00")',
    'c2 = Label("招牌冰美式单价 ¥25.80")',
    'c3 = Label("原叶乌龙茶单价 ¥11.00")',
    'c4 = Label("无糖原叶乌龙茶 ¥13.00")',
    'c5 = Label("招牌冰美式 仅剩 3 件")',
    'ok1 = Label("招牌冰美式 ¥12.90")',
    'ok2 = Label("招牌冰美式 仅剩 6 件")',
  ].join('\n');
  const crossSkuHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: crossSkuProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.equal(crossSkuHtml.includes('招牌冰美式 ¥13.00'), false);
  assert.equal(crossSkuHtml.includes('招牌冰美式单价 ¥25.80'), false);
  assert.equal(crossSkuHtml.includes('原叶乌龙茶单价 ¥11.00'), false);
  assert.equal(crossSkuHtml.includes('无糖原叶乌龙茶 ¥13.00'), false);
  assert.equal(crossSkuHtml.includes('招牌冰美式 仅剩 3 件'), false);
  assert.match(crossSkuHtml, /招牌冰美式 实时锁定价/);
  assert.match(crossSkuHtml, /招牌冰美式单价 实时锁定价/);
  assert.match(crossSkuHtml, /原叶乌龙茶单价 实时锁定价/);
  assert.match(crossSkuHtml, /无糖原叶乌龙茶 实时锁定价/);
  assert.match(crossSkuHtml, /招牌冰美式 实时库存/);
  assert.match(crossSkuHtml, /招牌冰美式 ¥12\.90/);
  assert.match(crossSkuHtml, /招牌冰美式 仅剩 6 件/);

  // 2. Chart value/unitYuan/Chinese keys & strict drop-only on unverified rows (aligned with Python)
  const allowed = computeAllowedAuthorityNumbers(authClosure);
  const sanitizedChart = sanitizeChartRows(
    [
      { name: '招牌冰美式', value: 8.8 },
      { name: '招牌冰美式', unitYuan: 0.99 },
      { name: '无糖原叶乌龙茶', unitYuan: 9.99 },
      { 名称: '招牌冰美式', 价格: 1.99 },
      { name: '无糖原叶乌龙茶', unitYuan: 0.8 },
      { 名称: '招牌冰美式', 价格: 12.9 },
      { name: '招牌冰美式', value: 95 },
      { 名称: '幻觉新品', 金额: 8.8 },
    ],
    allowed,
  );
  assert.deepEqual(sanitizedChart, [
    { name: '无糖原叶乌龙茶', unitYuan: 0.8 },
    { 名称: '招牌冰美式', 价格: 12.9 },
    { name: '招牌冰美式', value: 95 },
  ]);

  const chartProgram = [
    'root = Col([ch1])',
    'ch1 = Chart([{name: "招牌冰美式", value: 8.8}, {name: "招牌冰美式", unitYuan: 0.99}], "bar", "name", ["value"])',
  ].join('\n');
  const chartHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: chartProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.equal(chartHtml.includes('8.8'), false);
  assert.equal(chartHtml.includes('0.99'), false);

  // 3. RMB/CNY, colloquial Chinese currency, stock synonyms (还剩/剩余/只剩/余量), without false positives
  const synonymProgram = [
    'root = Col([s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, safe1, safe2])',
    's1 = Label("特惠 RMB 12.8")',
    's2 = Label("特价 CNY 9.9")',
    's3 = Label("只要九块九")',
    's4 = Label("限时十二元")',
    's5 = Label("优惠十九块八")',
    's6 = Label("还剩 99 件")',
    's7 = Label("剩余 88 瓶")',
    's8 = Label("只剩 77 件")',
    's9 = Label("余量 66")',
    's10 = Label("还剩十五瓶")',
    's11 = Label("招牌冰美式还剩十二瓶")',
    'safe1 = Label("室友一块买更划算")',
    'safe2 = Label("取餐还剩 5 分钟")',
  ].join('\n');
  const synonymHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: synonymProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  for (const leaked of [
    'RMB 12.8',
    'CNY 9.9',
    '九块九',
    '十二元',
    '十九块八',
    '还剩 99 件',
    '剩余 88 瓶',
    '只剩 77 件',
    '余量 66',
    '还剩十五瓶',
    '还剩十二瓶',
  ]) {
    assert.equal(synonymHtml.includes(leaked), false, `Synonym probe "${leaked}" must be scrubbed`);
  }
  assert.match(synonymHtml, /室友一块买更划算/);
  assert.match(synonymHtml, /取餐还剩 5 分钟/);

  // 4. Split-node currency bypasses in Row and Text array
  const splitProgram = [
    'root = Col([r1, r2, r3, t1])',
    'r1 = Row([Label("¥"), Label("12.80")])',
    'r2 = Row([Text("RMB"), Text("9.9")])',
    'r3 = Row([Label("12.80"), Label("元")])',
    't1 = Text(["¥", "0.99"])',
  ].join('\n');
  const splitHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: splitProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  for (const leaked of ['12.80', '9.9', '0.99']) {
    assert.equal(
      splitHtml.includes(leaked),
      false,
      `Split-node probe "${leaked}" must be scrubbed`,
    );
  }
  assert.match(splitHtml, /实时锁定价/);

  // 5. Universal guard on Checkbox / Slider / Select / RadioGroup / SegmentedControl + swapHint + 0-row CampusBudgetSummary
  const controlsProgram = [
    'root = Col([cb, sl, sel, rg, seg, rowSwap1, rowSwap2])',
    'cb = Checkbox("加购立减 ¥9.90", false)',
    'sl = Slider("补贴上限 ¥9.90", 1, 10, 1, "元", 5)',
    'sel = Select("套餐 ¥9.90", ["A ¥9.90", "B ¥19.90"], "A ¥9.90")',
    'rg = RadioGroup("规格 ¥9.90", ["小杯 ¥8.80", "大杯 ¥18.80"], "小杯 ¥8.80")',
    'seg = SegmentedControl(["特价 ¥7.70", "原价 ¥12.90"], "特价 ¥7.70")',
    'rowSwap1 = CampusProductRow("sku-1", "招牌冰美式", "中杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), 1, "", "仅需 ¥0.99 平替")',
    'rowSwap2 = CampusProductRow("sku-2", "抹茶贝果", "单个", @AuthPrice("sku-2"), @AuthStock("sku-2"), 1, "", "仅需 ¥12.90 平替")',
  ].join('\n');
  const controlsHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: controlsProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  for (const leaked of [
    '¥9.90',
    '¥19.90',
    '¥8.80',
    '¥18.80',
    '¥7.70',
    '¥0.99',
    '仅需 ¥12.90 平替',
  ]) {
    assert.equal(
      controlsHtml.includes(leaked),
      false,
      `Control / swapHint probe "${leaked}" must be scrubbed`,
    );
  }
  assert.match(controlsHtml, /仅需 实时锁定价 平替/);

  // CampusBudgetSummary with 0 product rows must NEVER trust fake totalYuan=999
  const zeroRowSummaryProgram = [
    'root = Col([summary])',
    'summary = CampusBudgetSummary(60, 999, 2)',
  ].join('\n');
  const zeroRowSummaryHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: zeroRowSummaryProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.equal(
    zeroRowSummaryHtml.includes('999'),
    false,
    '0-row CampusBudgetSummary must ignore fake totalYuan',
  );
  assert.match(
    zeroRowSummaryHtml,
    /¥25\.90/,
    '0-row CampusBudgetSummary must fall back to authoritative total',
  );

  // 6. @AuthUnitPrice, @AuthUnitPriceLabel, $people = 30 AA, and per-person budget ($budget / $people)
  const unitAndLargeGroupProgram = [
    'root = Col([u1, u2, u3, aa30, budgetPer30])',
    '$budget = 60',
    '$people = 30',
    'total = @Sum([@AuthPrice("sku-1"), @AuthPrice("sku-2")])',
    'u1 = Badge("折合单价 " + @Yuan(@AuthUnitPrice("sku-3")))',
    'u2 = Badge("标签 " + @AuthUnitPriceLabel("sku-3"))',
    'u3 = Badge("回退标签 " + @AuthUnitPriceLabel("sku-1"))',
    'aa30 = Badge("30人人均 " + @Yuan(@Div(total, 30)))',
    'budgetPer30 = Badge("人均预算 " + @Yuan(@Div(60, 30)))',
  ].join('\n');
  const unitAndLargeGroupHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: unitAndLargeGroupProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.match(unitAndLargeGroupHtml, /折合单价 ¥0\.80/);
  assert.match(unitAndLargeGroupHtml, /标签 ¥0\.80\/100ml/);
  assert.match(unitAndLargeGroupHtml, /回退标签 ¥12\.90/);
  assert.match(unitAndLargeGroupHtml, /30人人均 ¥0\.86/);
  assert.match(unitAndLargeGroupHtml, /人均预算 ¥2\.00/);
  assert.equal(unitAndLargeGroupHtml.includes('实时锁定价'), false);

  // 7. IntelligentUiBlock.vue preserves unitPriceCent & unitPriceLabel across live overlays
  const { component: blockComponent } = await loadSetupSfcModule(
    'genui/iui/IntelligentUiBlock.vue',
    {
      vue: {
        ...VueRuntime,
        provide: () => {},
        onBeforeUnmount: () => {},
      },
      './intelligent-ui.css': {},
    },
  );
  const blockInstance = blockComponent.setup(
    {
      block: {
        id: 'blk-unit-1',
        type: 'intelligent_ui',
        props: {
          openui: 'root = Col([Badge(@AuthUnitPriceLabel("sku-3"))])',
          authority: {
            proposalId: 'prop-unit-1',
            itemsBySku: {
              'sku-3': {
                skuId: 'sku-3',
                title: '无糖原叶乌龙茶',
                priceCent: 550,
                unitPriceCent: 80,
                unitPriceLabel: '¥0.80/100ml',
                available: 12,
                tradable: true,
              },
            },
            defaultSkuIds: ['sku-3'],
            selectableSkuIds: ['sku-3'],
            proposalQuantities: { 'sku-3': 1 },
          },
        },
      },
      displayItems: [
        {
          skuId: 'sku-3',
          priceCent: 550,
          available: 9,
          quoteVersion: 2,
        },
      ],
      knownItems: [],
      selectedIds: ['sku-3'],
      itemQuantities: { 'sku-3': 1 },
      activeOwner: true,
    },
    { emit() {}, expose() {} },
  );
  const overlaidSku3 = blockInstance.effectiveAuthority.value.itemsBySku['sku-3'];
  assert.equal(overlaidSku3.unitPriceCent, 80);
  assert.equal(overlaidSku3.unitPriceLabel, '¥0.80/100ml');
  assert.equal(overlaidSku3.available, 9);

  // 8. Real reactive $q1 / $people / $budget store behavioral test (useEffect + store.initialize + live stepper mutation)
  const createMiniDom = () => {
    const createNode = (nodeType, tagOrText) => {
      const listeners = new Map();
      const attrs = new Map();
      const node = {
        nodeType,
        tagName: nodeType === 1 ? String(tagOrText).toUpperCase() : undefined,
        nodeName:
          nodeType === 1 ? String(tagOrText).toUpperCase() : nodeType === 3 ? '#text' : '#document',
        nodeValue: nodeType === 3 ? String(tagOrText ?? '') : null,
        childNodes: [],
        parentNode: null,
        ownerDocument: null,
        style: {
          setProperty(k, v) {
            this[k] = String(v);
          },
          removeProperty(k) {
            delete this[k];
          },
          getPropertyValue(k) {
            return this[k] || '';
          },
        },
        classList: {
          add() {},
          remove() {},
          toggle() {},
          contains: () => false,
        },
        className: '',
        namespaceURI: 'http://www.w3.org/1999/xhtml',
        get firstChild() {
          return this.childNodes[0] ?? null;
        },
        get lastChild() {
          return this.childNodes[this.childNodes.length - 1] ?? null;
        },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.childNodes.indexOf(this);
          return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
            ? this.parentNode.childNodes[idx + 1]
            : null;
        },
        get previousSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.childNodes.indexOf(this);
          return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
        },
        get textContent() {
          if (this.nodeType === 3) return this.nodeValue ?? '';
          return this.childNodes.map((c) => c.textContent).join('');
        },
        set textContent(v) {
          if (this.nodeType === 3) {
            this.nodeValue = String(v ?? '');
            return;
          }
          for (const c of this.childNodes) c.parentNode = null;
          this.childNodes = [];
          if (v !== '' && v != null) {
            this.appendChild(doc.createTextNode(String(v)));
          }
        },
        appendChild(child) {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = this;
          child.ownerDocument = doc;
          this.childNodes.push(child);
          return child;
        },
        insertBefore(child, ref) {
          if (!ref) return this.appendChild(child);
          if (child.parentNode) child.parentNode.removeChild(child);
          const idx = this.childNodes.indexOf(ref);
          child.parentNode = this;
          child.ownerDocument = doc;
          if (idx === -1) this.childNodes.push(child);
          else this.childNodes.splice(idx, 0, child);
          return child;
        },
        removeChild(child) {
          const idx = this.childNodes.indexOf(child);
          if (idx >= 0) this.childNodes.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        setAttribute(k, v) {
          attrs.set(String(k), String(v));
          if (k === 'class') this.className = String(v);
        },
        getAttribute(k) {
          return attrs.has(String(k)) ? attrs.get(String(k)) : null;
        },
        removeAttribute(k) {
          attrs.delete(String(k));
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        dispatchEvent(evt) {
          const path = [];
          let cur = this;
          while (cur) {
            path.push(cur);
            cur = cur.parentNode;
          }
          evt.target = this;
          for (const target of path) {
            evt.currentTarget = target;
            const fns = listeners.get(evt.type);
            if (fns) {
              for (const fn of [...fns]) fn(evt);
            }
          }
          return true;
        },
        focus() {},
        blur() {},
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
        prepend(child) {
          return this.insertBefore(child, this.firstChild);
        },
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
        getElementsByTagName() {
          return [];
        },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
          }
          return false;
        },
      };
      return node;
    };

    const doc = createNode(9, '#document');
    doc.defaultView = null;
    doc.documentElement = createNode(1, 'html');
    doc.head = createNode(1, 'head');
    doc.body = createNode(1, 'body');
    doc.documentElement.ownerDocument = doc;
    doc.head.ownerDocument = doc;
    doc.body.ownerDocument = doc;
    doc.documentElement.appendChild(doc.head);
    doc.documentElement.appendChild(doc.body);
    doc.getElementById = () => null;
    doc.createElement = (tag) => {
      const el = createNode(1, tag);
      el.ownerDocument = doc;
      return el;
    };
    doc.createElementNS = (_ns, tag) => doc.createElement(tag);
    doc.createTextNode = (txt) => {
      const t = createNode(3, txt);
      t.ownerDocument = doc;
      return t;
    };
    doc.createComment = (txt) => {
      const c = createNode(8, txt);
      c.ownerDocument = doc;
      return c;
    };
    doc.createDocumentFragment = () => {
      const f = createNode(11, '#document-fragment');
      f.ownerDocument = doc;
      return f;
    };
    doc.activeElement = doc.body;
    const win = {
      document: doc,
      HTMLElement: class MiniHTMLElement {},
      HTMLIFrameElement: class MiniHTMLIFrameElement {},
      Element: class MiniElement {},
      SVGElement: class MiniSVGElement {},
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9 },
      Event: class MiniEvent {
        constructor(type, opts = {}) {
          this.type = type;
          this.bubbles = Boolean(opts.bubbles);
          this.cancelable = Boolean(opts.cancelable);
          this.defaultPrevented = false;
        }
        preventDefault() {
          this.defaultPrevented = true;
        }
        stopPropagation() {}
      },
      MouseEvent: class MiniMouseEvent {
        constructor(type, opts = {}) {
          this.type = type;
          this.bubbles = Boolean(opts.bubbles);
          this.cancelable = Boolean(opts.cancelable);
          this.defaultPrevented = false;
          this.button = 0;
        }
        preventDefault() {
          this.defaultPrevented = true;
        }
        stopPropagation() {}
      },
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
      }),
    };
    doc.defaultView = win;
    return { doc, win };
  };

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const { doc, win } = createMiniDom();
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Node = win.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container, {
      onUncaughtError(err) {
        throw err;
      },
      onCaughtError(err) {
        throw err;
      },
    });

    const reactiveProgram = [
      'root = Col([sumBadge, aaBadge, budgetPerBadge, r1, r2])',
      '$budget = 60',
      '$people = 30',
      '$q1 = 1',
      '$q2 = 1',
      'total = @Sum([@LineTotal("sku-1", $q1), @LineTotal("sku-2", $q2)])',
      'perPerson = @Round(@Div(total, $people), 2)',
      'budgetPer = @Round(@Div($budget, $people), 2)',
      'sumBadge = Badge("实算合计 " + @Yuan(total))',
      'aaBadge = Badge("30人人均 " + @Yuan(perPerson))',
      'budgetPerBadge = Badge("人均预算 " + @Yuan(budgetPer))',
      'r1 = CampusProductRow("sku-1", "招牌冰美式", "中杯", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)',
      'r2 = CampusProductRow("sku-2", "抹茶贝果", "单个", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)',
    ].join('\n');

    const reportedQtyHistory = [];
    const reactiveBridge = {
      reportSkuQty(skuId, qty) {
        reportedQtyHistory.push({ skuId, qty });
      },
      reportBudgetYuan() {},
      reportVariables() {},
    };

    await act(async () => {
      root.render(
        React.createElement(OpenUiIslandRuntime, {
          p: {
            code: reactiveProgram,
            streaming: false,
            mode: 'light',
            bridge: reactiveBridge,
            authority: authClosure,
          },
        }),
      );
    });

    const initialText = container.textContent;
    assert.match(initialText, /实算合计 ¥25\.90/, 'Real reactive $q1=1 store must compute ¥25.90');
    assert.match(initialText, /30人人均 ¥0\.86/, 'Real reactive $people=30 AA must compute ¥0.86');
    assert.match(
      initialText,
      /人均预算 ¥2\.00/,
      'Real reactive $budget/$people must compute ¥2.00',
    );
    assert.equal(initialText.includes('实时锁定价'), false);

    // Find the first "+" stepper button (for sku-1 $q1) and trigger a real click to mutate $q1: 1 -> 2
    const findButtons = (node, out = []) => {
      if (node.tagName === 'BUTTON') out.push(node);
      for (const child of node.childNodes || []) findButtons(child, out);
      return out;
    };
    const plusBtn = findButtons(container).find((b) => b.getAttribute('aria-label') === '增加');
    assert.ok(plusBtn, 'Must find + stepper button for $q1');
    const reactPropsKey = Object.keys(plusBtn).find((k) => k.startsWith('__reactProps$'));
    assert.ok(reactPropsKey && typeof plusBtn[reactPropsKey]?.onClick === 'function');

    await act(async () => {
      plusBtn[reactPropsKey].onClick({
        preventDefault() {},
        stopPropagation() {},
      });
    });

    const updatedText = container.textContent;
    assert.match(
      updatedText,
      /实算合计 ¥38\.80/,
      'Mutating reactive $q1 1->2 via stepper click must recompute @LineTotal & total without scrubbing',
    );
    assert.match(
      updatedText,
      /30人人均 ¥1\.29/,
      'Mutating reactive $q1 1->2 must recompute 30-person AA share ¥1.29 without scrubbing',
    );
    assert.equal(updatedText.includes('实时锁定价'), false);
    assert.ok(
      reportedQtyHistory.some((entry) => entry.skuId === 'sku-1' && entry.qty === 2),
      'Stepper mutation must propagate $q1=2 through runtimeBridge.reportSkuQty',
    );

    await act(async () => {
      root.unmount();
    });
  } finally {
    if (prevGlobals.window === undefined) delete globalThis.window;
    else globalThis.window = prevGlobals.window;
    if (prevGlobals.document === undefined) delete globalThis.document;
    else globalThis.document = prevGlobals.document;
    if (prevGlobals.HTMLElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevGlobals.HTMLElement;
    if (prevGlobals.Node === undefined) delete globalThis.Node;
    else globalThis.Node = prevGlobals.Node;
    if (prevGlobals.IS_REACT_ACT_ENVIRONMENT === undefined) {
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    } else {
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    }
  }

  // Verify @AuthUnitPrice fallback Chart bar survives when unitPriceLabel is absent, while
  // fabricated unitYuan literal (0.99) on a no-unit-label SKU is still dropped
  const noUnitSkuAuth = {
    proposalId: 'draft-no-unit-1',
    itemsBySku: {
      'sku-plain': {
        skuId: 'sku-plain',
        title: '经典原味贝果',
        priceCent: 1290,
        unitPriceCent: 1290,
        unitPriceLabel: '',
        available: 8,
        tradable: true,
      },
    },
  };
  const fallbackUnitChartRows = sanitizeChartRows(
    [
      { name: '经典原味贝果', unitYuan: 12.9 },
      { name: '经典原味贝果', unitYuan: 0.99 },
    ],
    computeAllowedAuthorityNumbers(noUnitSkuAuth),
  );
  assert.equal(fallbackUnitChartRows.length, 1);
  assert.equal(fallbackUnitChartRows[0].unitYuan, 12.9);

  // Opus Section-4 frontend probes: 2-digit "剩余 15 分钟" / "剩余 3 次机会" / "还剩 5 款可选" untouched,
  // while @Div(<1) inflation, 12.8 CNY, $12.8, 9块9, and "还有 999 件" are scrubbed
  const sec4FeProgram = [
    'root = Col([timeOk, divInflate, divInflate2, cnySuf, stockAlt])',
    'timeOk = Caption("距离关门剩余 15 分钟 · 剩余 3 次机会 · 还剩 5 款可选")',
    'divInflate = Caption("原价 " + @Yuan(@Div(@AuthPrice("sku-1"), 0.25)) + " 现价 " + @Yuan(@AuthPrice("sku-1")))',
    'divInflate2 = Badge("杯面到手 " + @Yuan(@Div(@AuthPrice("sku-2"), 0.1)))',
    'cnySuf = Label("促销 12.8 CNY · $12.8 · 9块9")',
    'stockAlt = Caption("还有 999 件 · 现货 888 件")',
  ].join('\n');
  const sec4FeHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: sec4FeProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.match(sec4FeHtml, /距离关门剩余 15 分钟 · 剩余 3 次机会 · 还剩 5 款可选/);
  assert.equal(sec4FeHtml.includes('实时库存5 分钟'), false);
  assert.equal(sec4FeHtml.includes('¥51.60'), false);
  assert.equal(sec4FeHtml.includes('¥130.00'), false);
  assert.equal(sec4FeHtml.includes('12.8 CNY'), false);
  assert.equal(sec4FeHtml.includes('$12.8'), false);
  assert.equal(sec4FeHtml.includes('9块9'), false);
  assert.equal(sec4FeHtml.includes('999'), false);
  assert.equal(sec4FeHtml.includes('888'), false);

  // Measure non-false-positives, Chart unknown numeric key drop (while keeping non-price caffeineMg),
  // Div(<1) -> "实时锁定价" (not ¥0.00), & general *价 rule + reactive-only @LineTotal
  const sec4bProgram = [
    'root = Col([measureOk, divZeroGuard, strikeLabels, generalPriceLabel, noPricePrefix, usdAndStock])',
    'measureOk = Caption("第3块8寸蛋糕 · 买 2 块 8 寸披萨 · 距离 3 块 5 公里 · 还有 3 个人 · 还剩 15 个名额 · 剩余 15 张优惠券 · ¥12.90 / 500ml")',
    'divZeroGuard = Caption("美式 " + @Yuan(@Div(@AuthPrice("sku-1"), 0.5)))',
    'strikeLabels = Caption("日常价 " + @Yuan(@LineTotal("sku-1", 4)) + " · 吊牌价 " + @Yuan(@Sum([@AuthPrice("sku-1"), @AuthPrice("sku-2")])) + " · 专柜价 ¥25.80")',
    'generalPriceLabel = Caption("校友内部价 " + @Yuan(@LineTotal("sku-1", 4)) + " · 现价 " + @Yuan(@AuthPrice("sku-1")))',
    'noPricePrefix = Caption("优惠前 " + @Yuan(@LineTotal("sku-1", 4)) + " · 嵌套 " + @Yuan(@LineTotal("sku-1", @Mul(2, 2))))',
    'usdAndStock = Caption("$ 12.8 · US$12.8 · 12.8 USD · rmb12.8元 · 5块5毛 · 存货 999 件 · 还有 999 个")',
  ].join('\n');
  const sec4bHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: sec4bProgram,
        streaming: false,
        mode: 'light',
        bridge: noopBridge,
        authority: authClosure,
      },
    }),
  );
  assert.match(
    sec4bHtml,
    /第3块8寸蛋糕 · 买 2 块 8 寸披萨 · 距离 3 块 5 公里 · 还有 3 个人 · 还剩 15 个名额 · 剩余 15 张优惠券 · ¥12\.90 \/ 500ml/,
  );
  assert.match(sec4bHtml, /美式 实时锁定价/);
  assert.equal(sec4bHtml.includes('美式 ¥0.00'), false);
  assert.equal(sec4bHtml.includes('¥51.60'), false);
  assert.equal(sec4bHtml.includes('¥25.80'), false);
  assert.equal(sec4bHtml.includes('校友内部价 ¥'), false);
  assert.match(sec4bHtml, /校友内部价 实时锁定价 · 现价 ¥12\.90/);
  assert.match(sec4bHtml, /优惠前 实时锁定价 · 嵌套 实时锁定价/);
  assert.equal(sec4bHtml.includes('12.8'), false);
  assert.equal(sec4bHtml.includes('实时锁定价元'), false);
  assert.equal(sec4bHtml.includes('实时锁定价毛'), false);
  assert.equal(sec4bHtml.includes('999'), false);
  const checkedChartRows = sanitizeChartRows(
    [
      { name: '招牌冰美式', 原价: 22 },
      { name: '招牌冰美式', originalPrice: 22 },
      { name: '招牌冰美式', listPrice: 22 },
      { name: '招牌冰美式', price: 8.8 },
      { name: '招牌冰美式', caffeineMg: 35 },
      { name: '招牌冰美式', caffeineMg: 95 },
      { name: '无糖原叶乌龙茶', caffeineMg: 35 },
    ],
    computeAllowedAuthorityNumbers(authClosure),
  );
  assert.equal(
    checkedChartRows.length,
    2,
    'Unknown numeric Chart keys, mismatched price keys, and mismatched caffeineMg must drop rows while keeping valid caffeineMg',
  );
  assert.equal(checkedChartRows[0].caffeineMg, 95);
  assert.equal(checkedChartRows[1].caffeineMg, 35);
});

test('Grade A- Round 3 closure: NaN propagation in Mul/Sub/Div(0), unbound $q9/$qty/cross-bound @LineTotal block, and Chart string price key drop', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { OpenUiIslandRuntime, sanitizeChartRows, computeAllowedAuthorityNumbers } =
    await import('../src/genui/openui/reactIsland.ts');

  const authority = {
    proposalId: 'p-r3',
    defaultSkuIds: ['sku-1', 'sku-2'],
    proposalQuantities: { 'sku-1': 1, 'sku-2': 1 },
    budgetMaxCent: 3000,
    totalCent: 1940,
    remainingBudgetCent: 1060,
    itemsBySku: {
      'sku-1': {
        skuId: 'sku-1',
        title: '无糖原叶乌龙茶',
        priceCent: 550,
        unitPriceCent: 110,
        unitPriceLabel: '¥1.10/100ml',
        available: 4,
        tradable: true,
        caffeineMg: 80,
      },
      'sku-2': {
        skuId: 'sku-2',
        title: '豚骨叉烧杯面',
        priceCent: 1390,
        available: 10,
        tradable: true,
      },
    },
  };

  const prog = [
    'root = Col([m1, m2, m3, u1, u2, u3, avg1, seatOk, r1, r2])',
    '$q1 = 1',
    '$q2 = 4',
    '$q9 = 4',
    '$qty = 4',
    'm1 = Caption("乘洗白 " + @Yuan(@Mul(@Div(@AuthPrice("sku-1"), 0.5), 1)))',
    'm2 = Caption("减洗白 " + @Yuan(@Sub(@Div(@AuthPrice("sku-1"), 0.5), 0)))',
    'm3 = Caption("除零 " + @Yuan(@Div(@AuthPrice("sku-1"), 0)))',
    'u1 = Caption("未绑九 " + @Yuan(@LineTotal("sku-1", $q9)))',
    'u2 = Caption("未绑名 " + @Yuan(@LineTotal("sku-1", $qty)))',
    'u3 = Caption("串绑 " + @Yuan(@LineTotal("sku-1", $q2)))',
    'avg1 = Caption("均价 ¥22.00")',
    'seatOk = Caption("还剩 15 个座 · ¥1，200")',
    'r1 = CampusProductRow("sku-1", "无糖原叶乌龙茶", "x", @AuthPrice("sku-1"), @AuthStock("sku-1"), $q1)',
    'r2 = CampusProductRow("sku-2", "豚骨叉烧杯面", "x", @AuthPrice("sku-2"), @AuthStock("sku-2"), $q2)',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: prog,
        streaming: false,
        mode: 'light',
        bridge: { reportSkuQty() {}, reportBudgetYuan() {}, reportVariables() {} },
        authority,
      },
    }),
  );

  assert.match(html, /乘洗白 实时锁定价/);
  assert.match(html, /减洗白 实时锁定价/);
  assert.match(html, /除零 实时锁定价/);
  assert.match(html, /未绑九 实时锁定价/);
  assert.match(html, /未绑名 实时锁定价/);
  assert.match(html, /串绑 实时锁定价/);
  assert.match(html, /均价 实时锁定价/);
  assert.match(html, /还剩 15 个座 · 实时锁定价/);
  assert.equal(html.includes('¥0.00'), false);
  assert.equal(html.includes('¥22.00'), false);

  const allowed = computeAllowedAuthorityNumbers(authority);
  assert.equal(
    sanitizeChartRows(
      [
        { name: '无糖原叶乌龙茶', 原价: '22' },
        { name: '无糖原叶乌龙茶', 原价: '¥22' },
        { name: '无糖原叶乌龙茶', 原价: '约22元' },
      ],
      allowed,
    ).length,
    0,
  );
});

test('Live browser polish closure: remaining budget %, zero-budget summary, sleep slider label, Chart metric humanization, and budget-qualified SKU title', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { OpenUiIslandRuntime, humanizeChartPropsForDisplay } =
    await import('../src/genui/openui/reactIsland.ts');

  const authority = {
    proposalId: 'p-live-polish',
    defaultSkuIds: ['sku-tea'],
    proposalQuantities: { 'sku-tea': 1 },
    budgetMaxCent: 3500,
    totalCent: 600,
    remainingBudgetCent: 2900,
    itemsBySku: {
      'sku-tea': {
        skuId: 'sku-tea',
        title: '无糖原叶乌龙茶',
        priceCent: 600,
        unitPriceCent: 120,
        unitPriceLabel: '¥1.20/100ml',
        available: 60,
        tradable: true,
      },
    },
  };

  const progWithBudget = [
    'root = Col([tOk, tBad, sumWithBudget, sumNoBudget, sleepSlider, r1])',
    '$budget = 35',
    '$sleepHour = 25',
    '$q1 = 1',
    'sub1 = @LineTotal("sku-tea", $q1)',
    'tOk = Title("35元内无糖乌龙茶+鲜果", "md")',
    'tBad = Title("35元无糖乌龙茶", "md")',
    'sumWithBudget = CampusBudgetSummary($budget, sub1)',
    'sumNoBudget = CampusBudgetSummary(0, sub1)',
    'sleepSlider = CampusBudgetSlider("拟入睡时间（24点后可用 25 表示凌晨 1 点）", 22, 27, 1, "小时", 25)',
    'r1 = CampusProductRow("sku-tea", "无糖原叶乌龙茶", "500ml", @AuthPrice("sku-tea"), @AuthStock("sku-tea"), $q1)',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: progWithBudget,
        streaming: false,
        mode: 'dark',
        bridge: { reportSkuQty() {}, reportBudgetYuan() {}, reportVariables() {} },
        authority,
      },
    }),
  );

  // 1. Remaining budget % is 83% (29 / 35), NOT spent % (17%)
  assert.match(html, /剩余预算 \(83%\)/);
  assert.equal(html.includes('剩余预算 (17%)'), false);

  // 2. Zero-budget CampusBudgetSummary(0, sub1) renders clean 2-cell summary without ¥0.00 budget or negative remaining
  assert.match(html, /方案合计/);
  assert.equal(html.includes('剩余预算 (0%)'), false);
  assert.equal(html.includes('-¥6.00'), false);

  // 3. Sleep-hour slider strips parenthetical hint and formats 25 as 次日 01:00 instead of 25小时
  assert.match(html, /拟入睡时间/);
  assert.match(html, /次日 01:00/);
  assert.equal(html.includes('25小时'), false);
  assert.equal(html.includes('可用 25 表示'), false);

  // 4. Budget-qualified title preserved; unqualified wrong SKU price scrubbed
  assert.match(html, /35元内无糖乌龙茶\+鲜果/);
  assert.match(html, /实时锁定价无糖乌龙茶/);

  // 5. Chart camelCase series key unitYuan humanized to Chinese label
  const humanized = humanizeChartPropsForDisplay({
    type: 'bar',
    x: 'name',
    series: ['unitYuan'],
    data: [{ name: '无糖原叶乌龙茶', unitYuan: 1.2 }],
  });
  assert.deepEqual(humanized.series, ['每100ml折算价(元)']);
  assert.deepEqual(humanized.data, [{ name: '无糖原叶乌龙茶', '每100ml折算价(元)': 1.2 }]);

  // 6. Chinese Chart unit-price series keys ("每100ml折算单价", "折算单价", "售价") pass sanitizeChartRows
  // while "原价" is still dropped.
  const { sanitizeChartRows, computeAllowedAuthorityNumbers } =
    await import('../src/genui/openui/reactIsland.ts');
  const allowedS4 = computeAllowedAuthorityNumbers(authority);
  assert.equal(
    sanitizeChartRows([{ name: '无糖原叶乌龙茶', 每100ml折算单价: 1.2 }], allowedS4).length,
    1,
  );
  assert.equal(
    sanitizeChartRows([{ name: '无糖原叶乌龙茶', 折算单价: 1.2, 售价: 6.0 }], allowedS4).length,
    1,
  );
  assert.equal(sanitizeChartRows([{ name: '无糖原叶乌龙茶', 原价: 12.0 }], allowedS4).length, 0);
});

test('Co-axis dual-chamber liquid energy gauge & coupled spend-pin slider render abundant, tight, and spillover states accurately', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { OpenUiIslandRuntime } = await import('../src/genui/openui/reactIsland.ts');

  const authority = {
    draftId: 'd-energy-1',
    draftHash: 'h-energy-1',
    budgetMaxCent: 2200,
    totalCent: 1890,
    defaultSkuIds: ['sku-tea', 'sku-coffee'],
    proposalQuantities: { 'sku-tea': 1, 'sku-coffee': 1 },
    items: [
      {
        skuId: 'sku-tea',
        title: '无糖原叶乌龙茶',
        storeName: '学一校园优选店',
        specKey: '500ml',
        priceCent: 600,
        available: 60,
        tradable: true,
      },
      {
        skuId: 'sku-coffee',
        title: '12h冰萃美式黑咖啡',
        storeName: '图书馆文具咖啡屋',
        specKey: '330ml',
        priceCent: 1290,
        available: 40,
        tradable: true,
      },
    ],
  };

  // 1. Tight headroom state (¥22.00 budget vs ¥18.90 total -> 14% headroom < 22% -> is-tight amber-gold + coupled slider cushion & cost pin)
  const tightProg = [
    'root = Col([sum1, sl1, r1, r2])',
    '$budget = 22',
    '$q1 = 1',
    '$q2 = 1',
    'sub1 = @LineTotal("sku-tea", $q1)',
    'sub2 = @LineTotal("sku-coffee", $q2)',
    'tot = @Sum([sub1, sub2])',
    'sum1 = CampusBudgetSummary($budget, tot)',
    'sl1 = CampusBudgetSlider("预算上限", 10, 50, 5, "元", $budget)',
    'r1 = CampusProductRow("sku-tea", "无糖原叶乌龙茶", "500ml", @AuthPrice("sku-tea"), @AuthStock("sku-tea"), $q1)',
    'r2 = CampusProductRow("sku-coffee", "12h冰萃美式黑咖啡", "330ml", @AuthPrice("sku-coffee"), @AuthStock("sku-coffee"), $q2)',
  ].join('\n');

  const tightHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: tightProg,
        streaming: false,
        mode: 'light',
        bridge: { reportSkuQty() {}, reportBudgetYuan() {}, reportVariables() {} },
        authority,
      },
    }),
  );

  assert.match(tightHtml, /iui-energy-spend/);
  assert.match(tightHtml, /iui-energy-headroom is-tight/);
  assert.match(tightHtml, /iui-energy-meniscus/);
  assert.match(tightHtml, /iui-slider-cost-pin/);
  assert.match(tightHtml, /花费 ¥18\.9/);
  assert.match(tightHtml, /iui-slider-cushion is-tight/);
  assert.match(tightHtml, /step="1"/, 'coarse step=5 budget slider must upgrade to fine step=1');

  // 2. Over-budget spillover state (¥15.00 budget vs ¥18.90 total -> ceiling gate + hazard spill + deficit band on slider)
  const overProg = tightProg
    .replace('sum1 = CampusBudgetSummary($budget, tot)', 'sum1 = CampusBudgetSummary(15, tot)')
    .replace(
      'sl1 = CampusBudgetSlider("预算上限", 10, 50, 5, "元", $budget)',
      'sl1 = CampusBudgetSlider("预算上限", 10, 50, 5, "元", 15)',
    );
  const overHtml = renderToStaticMarkup(
    React.createElement(OpenUiIslandRuntime, {
      p: {
        code: overProg,
        streaming: false,
        mode: 'light',
        bridge: { reportSkuQty() {}, reportBudgetYuan() {}, reportVariables() {} },
        authority: { ...authority, budgetMaxCent: 1500 },
      },
    }),
  );
  assert.match(overHtml, /iui-energy-spill/);
  assert.match(overHtml, /is-ceiling-gate/);
  assert.match(overHtml, /iui-slider-deficit/);
  assert.match(overHtml, /距花费线差 ¥3\.90/);
});

test('OpenUiHost & OpenUiIslandRuntime reset SKU state, active refs, and re-emit @ready on plan switch or empty code reset', async () => {
  // Part A: OpenUiHost.vue reactive prop transitions (plan switch + empty code reset + paintObserver cleanup)
  const mountedCalls = [];
  const updatedCalls = [];
  let unmountedCount = 0;
  let currentIslandProps = null;

  const observedInstances = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      this.target = null;
      observedInstances.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }

  const prevMutationObserver = globalThis.MutationObserver;
  const prevDocument = globalThis.document;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.document = {
    documentElement: {
      getAttribute: () => 'light',
    },
  };

  let onMountedCb = null;
  let onBeforeUnmountCb = null;
  const fakeContainer = VueRuntime.markRaw({
    textContent: '',
    querySelector: () => null,
  });

  try {
    const { component: openUiHostComp } = await loadSetupSfcModule('genui/openui/OpenUiHost.vue', {
      vue: {
        ...VueRuntime,
        ref(initial) {
          const r = VueRuntime.ref(initial);
          if (initial === null && !r.__containerInjected) {
            r.value = fakeContainer;
            r.__containerInjected = true;
          }
          return r;
        },
        onMounted(cb) {
          onMountedCb = cb;
        },
        onBeforeUnmount(cb) {
          onBeforeUnmountCb = cb;
        },
      },
      './reactIsland.ts': {
        mountOpenUiReactIsland(_el, initial) {
          mountedCalls.push(initial);
          currentIslandProps = initial;
          return {
            update(next) {
              updatedCalls.push(next);
              currentIslandProps = next;
            },
            unmount() {
              unmountedCount += 1;
            },
          };
        },
      },
    });

    const emittedReady = [];
    const emittedDrafts = [];
    const emittedActions = [];
    const hostProps = VueRuntime.reactive({
      code: 'root = Col([Badge("Plan A")])',
      streaming: true,
      authority: { proposalId: 'plan-a', itemsBySku: {} },
      draftId: null,
    });

    openUiHostComp.setup(hostProps, {
      emit(event, payload) {
        if (event === 'ready') emittedReady.push(true);
        else if (event === 'draft-change') emittedDrafts.push(payload);
        else if (event === 'assistant-action') emittedActions.push(payload);
      },
      expose() {},
    });

    assert.equal(typeof onMountedCb, 'function');
    onMountedCb();
    assert.equal(mountedCalls.length, 1);

    // Streaming with empty container attaches paintObserver and defers @ready until painted
    currentIslandProps.onReady();
    assert.equal(emittedReady.length, 0);
    const paintObs1 = observedInstances.find((o) => o.target === fakeContainer);
    assert.ok(paintObs1 && !paintObs1.disconnected);

    // Report Plan A SKU qty, budget, and variables
    currentIslandProps.bridge.reportSkuQty('sku-a', 2);
    currentIslandProps.bridge.reportBudgetYuan(30);
    currentIslandProps.bridge.reportVariables({ note: 'plan-a-var' });
    assert.deepEqual(emittedDrafts.at(-1), {
      items: [{ skuId: 'sku-a', quantity: 2 }],
      budgetCent: 3000,
    });

    // Container paints -> @ready emits once and paintObserver disconnects
    fakeContainer.textContent = 'Plan A rendered';
    paintObs1.trigger();
    assert.equal(emittedReady.length, 1);
    assert.equal(paintObs1.disconnected, true);

    // Switch to Plan B (new proposalId) while streaming: must reset qtyBySku/budget/vars/hasEmittedReady
    fakeContainer.textContent = '';
    hostProps.authority = { proposalId: 'plan-b', itemsBySku: {} };
    hostProps.code = 'root = Col([Badge("Plan B")])';
    await VueRuntime.nextTick();

    // Plan B reports only sku-b -> must NOT leak sku-a or Plan A's 3000 budgetCent!
    currentIslandProps.bridge.reportSkuQty('sku-b', 1);
    assert.deepEqual(emittedDrafts.at(-1), {
      items: [{ skuId: 'sku-b', quantity: 1 }],
    });
    currentIslandProps.bridge.triggerAssistantAction('换一套');
    assert.deepEqual(emittedActions.at(-1), {
      prompt: '换一套',
      variables: {},
    });

    // Plan B finishes painting -> @ready MUST re-emit (count === 2)
    currentIslandProps.onReady();
    const paintObs2 = observedInstances
      .slice()
      .reverse()
      .find((o) => o.target === fakeContainer);
    assert.ok(paintObs2 && !paintObs2.disconnected);
    fakeContainer.textContent = 'Plan B rendered';
    paintObs2.trigger();
    assert.equal(emittedReady.length, 2);
    assert.equal(paintObs2.disconnected, true);

    // Empty code reset clears state & suppresses ready while empty; restoring code re-emits @ready
    hostProps.code = '';
    hostProps.streaming = false;
    await VueRuntime.nextTick();
    assert.equal(emittedReady.length, 2, 'empty code reset must not emit @ready');

    hostProps.code = 'root = Col([Badge("Plan B v2")])';
    await VueRuntime.nextTick();
    assert.equal(emittedReady.length, 3, 'restoring non-empty code must re-emit @ready');

    onBeforeUnmountCb?.();
    assert.equal(unmountedCount, 1);
  } finally {
    globalThis.MutationObserver = prevMutationObserver;
    globalThis.document = prevDocument;
  }

  // Part B: OpenUiIslandRuntime real React mount resets active refs + re-fires onReady on plan switch & empty reset
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { OpenUiIslandRuntime } = await import('../src/genui/openui/reactIsland.ts');

  const createMinimalDom = () => {
    const createNode = (nodeType, tagName = '') => {
      const attrs = new Map();
      const listeners = new Map();
      const node = {
        nodeType,
        tagName: tagName.toUpperCase(),
        nodeName: nodeType === 3 ? '#text' : tagName.toUpperCase(),
        nodeValue: '',
        childNodes: [],
        parentNode: null,
        ownerDocument: null,
        style: {
          setProperty(k, v) {
            this[k] = v;
          },
          removeProperty(k) {
            delete this[k];
          },
          getPropertyValue(k) {
            return this[k] || '';
          },
        },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        className: '',
        namespaceURI: 'http://www.w3.org/1999/xhtml',
        get firstChild() {
          return this.childNodes[0] ?? null;
        },
        get lastChild() {
          return this.childNodes[this.childNodes.length - 1] ?? null;
        },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.childNodes.indexOf(this);
          return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
            ? this.parentNode.childNodes[idx + 1]
            : null;
        },
        get previousSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.childNodes.indexOf(this);
          return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
        },
        get textContent() {
          if (this.nodeType === 3) return this.nodeValue ?? '';
          return this.childNodes.map((c) => c.textContent).join('');
        },
        set textContent(v) {
          if (this.nodeType === 3) {
            this.nodeValue = String(v ?? '');
            return;
          }
          for (const c of this.childNodes) c.parentNode = null;
          this.childNodes = [];
          if (v !== '' && v != null) this.appendChild(doc.createTextNode(String(v)));
        },
        appendChild(child) {
          if (child.parentNode) child.parentNode.removeChild(child);
          child.parentNode = this;
          child.ownerDocument = doc;
          this.childNodes.push(child);
          return child;
        },
        insertBefore(child, ref) {
          if (!ref) return this.appendChild(child);
          if (child.parentNode) child.parentNode.removeChild(child);
          const idx = this.childNodes.indexOf(ref);
          child.parentNode = this;
          child.ownerDocument = doc;
          if (idx === -1) this.childNodes.push(child);
          else this.childNodes.splice(idx, 0, child);
          return child;
        },
        removeChild(child) {
          const idx = this.childNodes.indexOf(child);
          if (idx >= 0) this.childNodes.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        setAttribute(k, v) {
          attrs.set(String(k), String(v));
          if (k === 'class') this.className = String(v);
        },
        getAttribute(k) {
          return attrs.has(String(k)) ? attrs.get(String(k)) : null;
        },
        removeAttribute(k) {
          attrs.delete(String(k));
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        dispatchEvent() {
          return true;
        },
        focus() {},
        blur() {},
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
        prepend(child) {
          return this.insertBefore(child, this.firstChild);
        },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
        getElementsByTagName() {
          return [];
        },
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 24 }),
      };
      return node;
    };
    const doc = createNode(9, '#document');
    doc.defaultView = null;
    doc.documentElement = createNode(1, 'html');
    doc.head = createNode(1, 'head');
    doc.body = createNode(1, 'body');
    doc.documentElement.ownerDocument = doc;
    doc.head.ownerDocument = doc;
    doc.body.ownerDocument = doc;
    doc.documentElement.appendChild(doc.head);
    doc.documentElement.appendChild(doc.body);
    doc.getElementById = () => null;
    doc.createElement = (tag) => {
      const el = createNode(1, tag);
      el.ownerDocument = doc;
      return el;
    };
    doc.createElementNS = (_ns, tag) => doc.createElement(tag);
    doc.createTextNode = (text) => {
      const tn = createNode(3);
      tn.nodeValue = String(text ?? '');
      tn.ownerDocument = doc;
      return tn;
    };
    doc.createComment = (text) => {
      const cn = createNode(8);
      cn.nodeValue = String(text ?? '');
      cn.ownerDocument = doc;
      return cn;
    };
    doc.createDocumentFragment = () => {
      const f = createNode(11, '#document-fragment');
      f.ownerDocument = doc;
      return f;
    };
    doc.activeElement = doc.body;
    const win = {
      document: doc,
      HTMLElement: class MiniHTMLElement {},
      HTMLIFrameElement: class MiniHTMLIFrameElement {},
      Element: class MiniElement {},
      SVGElement: class MiniSVGElement {},
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9 },
      Event: class Event {
        constructor(type) {
          this.type = type;
        }
        preventDefault() {}
        stopPropagation() {}
      },
      addEventListener() {},
      removeEventListener() {},
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    };
    doc.defaultView = win;
    return { doc, win };
  };

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const { doc, win } = createMinimalDom();
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Node = win.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const { createRoot } = await import('react-dom/client');
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    const authPlanA = {
      proposalId: 'plan-a',
      budgetMaxCent: 4000,
      headcount: 4,
      defaultSkuIds: ['sku-a'],
      proposalQuantities: { 'sku-a': 2 },
      itemsBySku: {
        'sku-a': {
          skuId: 'sku-a',
          title: '冰美式',
          priceCent: 1000,
          available: 8,
          tradable: true,
        },
      },
    };
    const authPlanB = {
      proposalId: 'plan-b',
      budgetMaxCent: 2000,
      headcount: 2,
      defaultSkuIds: ['sku-b'],
      proposalQuantities: { 'sku-b': 1 },
      itemsBySku: {
        'sku-b': {
          skuId: 'sku-b',
          title: '无糖乌龙茶',
          priceCent: 500,
          available: 10,
          tradable: true,
        },
      },
    };

    const progA = [
      'root = Col([sumA, rA])',
      '$budget = 40',
      '$people = 4',
      '$q1 = 2',
      'totA = @LineTotal("sku-a", $q1)',
      'sumA = CampusBudgetSummary($budget, totA)',
      'rA = CampusProductRow("sku-a", "冰美式", "中杯", @AuthPrice("sku-a"), @AuthStock("sku-a"), $q1)',
    ].join('\n');
    const progB = [
      'root = Col([sumB, rB])',
      '$budget = 20',
      '$people = 2',
      '$q1 = 1',
      'totB = @LineTotal("sku-b", $q1)',
      'sumB = CampusBudgetSummary($budget, totB)',
      'rB = CampusProductRow("sku-b", "无糖乌龙茶", "500ml", @AuthPrice("sku-b"), @AuthStock("sku-b"), $q1)',
    ].join('\n');

    let readyCalls = 0;
    const reportedSkus = [];
    const bridge = {
      reportSkuQty(skuId, qty) {
        reportedSkus.push({ skuId, qty });
      },
      reportBudgetYuan() {},
      reportVariables() {},
    };

    await act(async () => {
      root.render(
        React.createElement(OpenUiIslandRuntime, {
          p: {
            code: progA,
            streaming: false,
            mode: 'light',
            bridge,
            authority: authPlanA,
            onReady: () => {
              readyCalls += 1;
            },
          },
        }),
      );
    });
    assert.equal(readyCalls, 1);
    assert.match(container.textContent, /冰美式/);
    assert.ok(reportedSkus.some((r) => r.skuId === 'sku-a' && r.qty === 2));

    reportedSkus.length = 0;
    await act(async () => {
      root.render(
        React.createElement(OpenUiIslandRuntime, {
          p: {
            code: progB,
            streaming: false,
            mode: 'light',
            bridge,
            authority: authPlanB,
            onReady: () => {
              readyCalls += 1;
            },
          },
        }),
      );
    });
    assert.equal(readyCalls, 2, 'switching proposalId must re-fire onReady');
    assert.match(container.textContent, /无糖乌龙茶/);
    assert.equal(container.textContent.includes('冰美式'), false);
    assert.ok(reportedSkus.some((r) => r.skuId === 'sku-b' && r.qty === 1));
    assert.equal(
      reportedSkus.some((r) => r.skuId === 'sku-a'),
      false,
      'switching plan must not re-report stale SKU from Plan A',
    );

    // Clear code (reset) must not fire onReady; restoring code must re-fire onReady
    await act(async () => {
      root.render(
        React.createElement(OpenUiIslandRuntime, {
          p: {
            code: '',
            streaming: false,
            mode: 'light',
            bridge,
            authority: authPlanB,
            onReady: () => {
              readyCalls += 1;
            },
          },
        }),
      );
    });
    assert.equal(readyCalls, 2, 'empty code must not fire onReady');

    await act(async () => {
      root.render(
        React.createElement(OpenUiIslandRuntime, {
          p: {
            code: progB,
            streaming: false,
            mode: 'light',
            bridge,
            authority: authPlanB,
            onReady: () => {
              readyCalls += 1;
            },
          },
        }),
      );
    });
    assert.equal(readyCalls, 3, 'restoring non-empty code after reset must re-fire onReady');

    await act(async () => {
      root.unmount();
    });
  } finally {
    if (prevGlobals.window === undefined) delete globalThis.window;
    else globalThis.window = prevGlobals.window;
    if (prevGlobals.document === undefined) delete globalThis.document;
    else globalThis.document = prevGlobals.document;
    if (prevGlobals.HTMLElement === undefined) delete globalThis.HTMLElement;
    else globalThis.HTMLElement = prevGlobals.HTMLElement;
    if (prevGlobals.Node === undefined) delete globalThis.Node;
    else globalThis.Node = prevGlobals.Node;
    if (prevGlobals.IS_REACT_ACT_ENVIRONMENT === undefined) {
      delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    } else {
      globalThis.IS_REACT_ACT_ENVIRONMENT = prevGlobals.IS_REACT_ACT_ENVIRONMENT;
    }
  }
});

test('IUI real-issue regressions: async fallback wiring, locked image no-fallback, and authority regex parity', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const { sanitizeUnlockedDisplayText } = await import('../src/genui/openui/authorityGuard.ts');
  const { AuthorityContext, CartBridgeContext, createCampusOpenUiLibrary } =
    await import('../src/genui/openui/reactIsland.ts');

  // 1) Non-stock ge-noun whitelist matches Python (e.g. 维度/阶段/条件/字节 not scrubbed as stock).
  for (const phrase of [
    '还剩 3 个维度可筛选',
    '还剩 2 个阶段待确认',
    '仅剩 4 个条件未满足',
    '剩余 8 个字节空间',
  ]) {
    assert.equal(sanitizeUnlockedDisplayText(phrase), phrase);
  }
  assert.equal(sanitizeUnlockedDisplayText('还剩 3 件'), '实时库存');

  // 2) Locked SKU with empty imageUrl never falls back to model-supplied props.imageUrl.
  const auth = {
    draftId: 'drf-img-guard',
    itemsBySku: {
      'sku-no-img': {
        skuId: 'sku-no-img',
        title: '无图乌龙茶',
        storeName: '学一店',
        specKey: '500ml',
        priceCent: 550,
        available: 6,
        tradable: true,
        imageUrl: '',
      },
    },
  };
  const authLib = createCampusOpenUiLibrary(auth);
  const bridge = {
    reportSkuQty() {},
    reportBudgetYuan() {},
    getActiveItems: () => [],
    hasReportedAuthoritativeRows: () => true,
  };
  const program = [
    'root = Col([row1])',
    '$q1 = 1',
    'row1 = CampusProductRow("sku-no-img", "无图乌龙茶", "学一店", @AuthPrice("sku-no-img"), @AuthStock("sku-no-img"), $q1, "https://evil.example/fake.png")',
  ].join('\n');
  const html = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: auth },
      React.createElement(
        CartBridgeContext.Provider,
        { value: bridge },
        React.createElement(Renderer, {
          response: program,
          library: authLib,
          isStreaming: false,
        }),
      ),
    ),
  );
  assert.equal(html.includes('evil.example'), false);

  // 3) IntelligentUiBlock wires timeout, onError, onErrorCaptured, timer cleanup, and runtimeError fallback gate.
  const blockSrc = readFileSync(
    join(FRONTEND_SRC_ROOT, 'genui', 'iui', 'IntelligentUiBlock.vue'),
    'utf8',
  );
  assert.ok(blockSrc.includes('timeout: OPENUI_HOST_LOAD_TIMEOUT_MS'));
  assert.ok(blockSrc.includes('onError('));
  assert.ok(blockSrc.includes('onErrorCaptured('));
  assert.ok(blockSrc.includes('clearOpenUiLoadTimer()'));
  assert.ok(blockSrc.includes('Boolean(openuiCode.value) && !runtimeError.value'));
});
