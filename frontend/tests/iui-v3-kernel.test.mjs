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
  const exemplarBlocks = [...pySrc.matchAll(/:::iui\n([\s\S]*?)\n:::end/g)].map((m) => m[1]);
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
  assert.match(staticCss, /\.go\d+\s*\{/);

  // Neutralize runtime <style> injection across all 4 OpenUI module IDs
  const defaultsRes = plugin.transform(
    'injectGlobal();',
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
