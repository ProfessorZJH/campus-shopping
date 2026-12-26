import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as VueRuntime from 'vue';
import { parse as parseSfc, compileScript } from '@vue/compiler-sfc';
import ts from 'typescript';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

const { createStateIdentity, isolateKeyOf } = await import('@iui/protocol/index.ts');
const {
  acquireSharedSandboxClient,
  cancelScheduledIsolateDispose,
  getSharedSandboxLifecycleStats,
  releaseSharedSandboxClient,
  resetSharedSandboxClientForTest,
  scheduleIsolateDispose,
  setSharedSandboxClientFactoryForTest,
} = await import('../src/genui/iui/sharedClient.ts');

function createFakeSandboxClient() {
  const calls = {
    loadProgram: [],
    dispatchEvent: [],
    setAuthority: [],
    dispose: [],
    terminate: 0,
  };
  let nextLoadDeferred = null;
  const client = {
    calls,
    deferNextLoad() {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      });
      nextLoadDeferred = { promise, resolve, reject };
      return nextLoadDeferred;
    },
    async loadProgram(program, _limits, opts) {
      calls.loadProgram.push({ program, opts });
      if (nextLoadDeferred) {
        const d = nextLoadDeferred;
        nextLoadDeferred = null;
        return d.promise;
      }
      return {
        protocolVersion: 'genui-proto/1.0.0',
        identity: program.identity,
        programVersion: program.programVersion || 1,
        renderSequence: calls.loadProgram.length,
        tree: { id: 'root', component: 'Stack', props: {}, children: [] },
        activeEventIds: [],
        patches: [],
        reconcileStats: { patchedNodes: 0, replacedNodes: 0, totalNodes: 1 },
        executionMs: 1,
        stateKeys: [],
        warnings: [],
        proposalDraft: [{ skuId: 'sku-1', quantity: 2 }],
        proposalBudgetCent: 1000,
      };
    },
    async setAuthority(identity, authority) {
      calls.setAuthority.push({ identity, authority });
      return null;
    },
    async dispatchEvent(dispatch) {
      calls.dispatchEvent.push(dispatch);
      return {
        protocolVersion: 'genui-proto/1.0.0',
        identity: dispatch.identity,
        programVersion: dispatch.programVersion,
        renderSequence: 99,
        tree: { id: 'root', component: 'Stack', props: {}, children: [] },
        activeEventIds: [],
        patches: [],
        reconcileStats: { patchedNodes: 0, replacedNodes: 0, totalNodes: 1 },
        executionMs: 1,
        stateKeys: [],
        warnings: [],
        proposalDraft: [{ skuId: 'sku-1', quantity: 1 }],
        proposalBudgetCent: 2000,
      };
    },
    async dispose(identity) {
      calls.dispose.push(isolateKeyOf(identity));
    },
    terminate() {
      calls.terminate += 1;
    },
  };
  return client;
}

/**
 * Compiles a Vue 3 `<script setup>` SFC with `@vue/compiler-sfc` + TypeScript so tests
 * execute the REAL component script logic with controlled dependency injection.
 */
async function loadSetupSfcModule(relPath, extraDeps = {}) {
  const absPath = join(FRONTEND_SRC_ROOT, relPath);
  const raw = readFileSync(absPath, 'utf8');
  const { descriptor } = parseSfc(raw, { filename: absPath });
  const compiled = compileScript(descriptor, {
    id: relPath.replace(/[^a-zA-Z0-9]/g, '_'),
    inlineTemplate: false,
  });
  let jsCode = ts.transpileModule(compiled.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath + '.ts',
  }).outputText;

  const moduleObj = { exports: {} };
  const fn = new Function('require', 'module', 'exports', jsCode);
  const customRequire = (spec) => {
    if (spec === 'vue') return extraDeps.vue ?? VueRuntime;
    if (Object.prototype.hasOwnProperty.call(extraDeps, spec)) return extraDeps[spec];
    throw new Error(`Unexpected require in test harness: ${spec}`);
  };
  fn(customRequire, moduleObj, moduleObj.exports);
  return {
    component: moduleObj.exports.default,
    template: descriptor.template?.content || '',
  };
}

test('sharedClient: ref-counted lifecycle, grace-window remount cancel, isolate dispose, and idle worker recycle', async (t) => {
  resetSharedSandboxClientForTest();
  t.after(() => resetSharedSandboxClientForTest());

  const fakeClients = [];
  setSharedSandboxClientFactoryForTest(() => {
    const c = createFakeSandboxClient();
    fakeClients.push(c);
    return c;
  });

  const idA = createStateIdentity({ conversationId: 'c1', messageId: 'm1', instanceId: 'iui-1' });
  const idB = createStateIdentity({ conversationId: 'c1', messageId: 'm2', instanceId: 'iui-1' });

  const c1 = acquireSharedSandboxClient();
  const c2 = acquireSharedSandboxClient();
  assert.equal(c1, c2);
  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 2);

  // Grace-window cancellation (streaming -> completed handoff with same isolateKey)
  scheduleIsolateDispose(idA, 40);
  assert.equal(getSharedSandboxLifecycleStats().pendingDisposeCount, 1);
  assert.equal(cancelScheduledIsolateDispose(idA), true);
  assert.equal(getSharedSandboxLifecycleStats().pendingDisposeCount, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(c1.calls.dispose, []);

  // Grace-window expiration disposes isolate cleanly
  scheduleIsolateDispose(idB, 25);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(c1.calls.dispose, [isolateKeyOf(idB)]);

  // Releasing 1 of 2 refs does NOT trigger idle recycle
  releaseSharedSandboxClient(40);
  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(c1.calls.terminate, 0);

  // Releasing last ref starts idle recycle, but re-acquiring before timeout cancels recycle
  releaseSharedSandboxClient(50);
  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 0);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, true);
  const c3 = acquireSharedSandboxClient();
  assert.equal(c3, c1);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, false);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(c1.calls.terminate, 0);

  // Releasing last ref and letting idle recycle fire terminates worker & clears singleton
  releaseSharedSandboxClient(30);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(c1.calls.terminate, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasClient, false);

  // Next mount creates a fresh worker client cleanly
  const fresh = acquireSharedSandboxClient();
  assert.notEqual(fresh, c1);
  assert.equal(fakeClients.length, 2);
});

test('IntelligentUiBlock: over-budget 2-step danger confirmation, auto-reset on change, and unmount async guard', async (t) => {
  resetSharedSandboxClientForTest();
  t.after(() => resetSharedSandboxClientForTest());

  const fakeClient = createFakeSandboxClient();
  setSharedSandboxClientFactoryForTest(() => fakeClient);

  const protocolMod = await import('@iui/protocol/index.ts');
  const sharedClientMod = await import('../src/genui/iui/sharedClient.ts');
  const unmountCallbacks = [];
  const vueHarness = {
    ...VueRuntime,
    provide: () => {},
    onBeforeUnmount: (cb) => unmountCallbacks.push(cb),
  };

  const { component } = await loadSetupSfcModule('genui/iui/IntelligentUiBlock.vue', {
    vue: vueHarness,
    '@iui/protocol/index.ts': protocolMod,
    './sharedClient.ts': sharedClientMod,
    './renderer/GenUiNodeRenderer.vue': { default: {} },
    './renderer/context.ts': { IUI_AUTHORITY_KEY: Symbol('auth') },
    './intelligent-ui.css': {},
  });

  const emitted = [];
  const props = VueRuntime.reactive({
    block: {
      id: 'blk-1',
      props: {
        conversationId: 'c-iui',
        messageId: 'm-iui',
        commitReady: true,
        program: {
          protocolVersion: 'genui-proto/1.0.0',
          programVersion: 1,
          codeHash: 'h1',
          code: '/* compiled */',
          completed: true,
        },
        authority: {
          itemsBySku: {
            'sku-1': {
              skuId: 'sku-1',
              title: '无糖乌龙茶',
              priceCent: 600,
              available: 10,
              tradable: true,
            },
          },
          items: [
            { skuId: 'sku-1', title: '无糖乌龙茶', priceCent: 600, available: 10, tradable: true },
          ],
          defaultSkuIds: ['sku-1'],
          selectableSkuIds: ['sku-1'],
          proposalQuantities: { 'sku-1': 2 },
          budgetMaxCent: 5000,
          proposalId: 'prop-iui-1',
          proposalStatus: 'PENDING',
          commitReady: true,
        },
      },
    },
    activeOwner: true,
    activeProposalId: 'prop-iui-1',
    selectedIds: ['sku-1'],
    itemQuantities: { 'sku-1': 2 },
    confirming: false,
    rejecting: false,
    streaming: false,
  });

  const setupState = component.setup(props, {
    emit: (event, payload) => emitted.push({ event, payload }),
    expose: () => {},
  });

  // Wait for initial loadProgram to resolve:
  // Fake client returns proposalDraft [{ skuId: 'sku-1', quantity: 2 }] (total 1200c) and proposalBudgetCent = 1000c!
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(setupState.reportedBudgetCent.value, 1000);
  assert.equal(setupState.activeBudgetCent.value, 1000);
  assert.equal(setupState.authoritativeTotalCent.value, 1200);
  assert.equal(setupState.overBudgetCent.value, 200);
  assert.equal(setupState.overBudgetArmed.value, false);

  // First click arms danger confirmation WITHOUT emitting confirm!
  setupState.handleConfirmClick();
  assert.equal(setupState.overBudgetArmed.value, true);
  assert.equal(emitted.filter((e) => e.event === 'confirm').length, 0);

  // Changing budget or selection auto-resets overBudgetArmed to false!
  setupState.reportedBudgetCent.value = 1100;
  await VueRuntime.nextTick();
  assert.equal(setupState.overBudgetArmed.value, false);
  assert.equal(setupState.overBudgetCent.value, 100);

  // Re-arm then confirm on second click
  setupState.handleConfirmClick();
  assert.equal(setupState.overBudgetArmed.value, true);
  setupState.handleConfirmClick();
  assert.equal(setupState.overBudgetArmed.value, false);
  const confirms = emitted.filter((e) => e.event === 'confirm');
  assert.equal(confirms.length, 1);
  assert.deepEqual(confirms[0].payload, {
    selectedSkuIds: ['sku-1'],
    itemQuantities: { 'sku-1': 2 },
  });

  // When within budget (overBudgetCent === 0), single click emits confirm immediately
  setupState.reportedBudgetCent.value = 1500;
  await VueRuntime.nextTick();
  assert.equal(setupState.overBudgetCent.value, 0);
  setupState.handleConfirmClick();
  assert.equal(emitted.filter((e) => e.event === 'confirm').length, 2);

  // Unmount schedules isolate disposal, releases refCount, and guards late-resolving async program loads
  const deferred = fakeClient.deferNextLoad();
  props.block = {
    ...props.block,
    props: {
      ...props.block.props,
      program: {
        protocolVersion: 'genui-proto/1.0.0',
        programVersion: 2,
        codeHash: 'h2',
        code: '/* v2 */',
        completed: true,
      },
    },
  };
  await VueRuntime.nextTick();
  assert.equal(unmountCallbacks.length, 1);
  unmountCallbacks[0]();

  assert.equal(getSharedSandboxLifecycleStats().activeRefCount, 0);
  assert.equal(getSharedSandboxLifecycleStats().pendingDisposeCount, 1);
  assert.equal(getSharedSandboxLifecycleStats().hasIdleRecycleTimer, true);

  const emittedCountAtUnmount = emitted.length;
  deferred.resolve({
    protocolVersion: 'genui-proto/1.0.0',
    identity: createStateIdentity({
      conversationId: 'c-iui',
      messageId: 'm-iui',
      instanceId: 'iui-1',
    }),
    programVersion: 2,
    renderSequence: 2,
    tree: { id: 'late-root', component: 'Stack', props: {}, children: [] },
    activeEventIds: [],
    patches: [],
    reconcileStats: { patchedNodes: 0, replacedNodes: 0, totalNodes: 1 },
    executionMs: 1,
    stateKeys: [],
    warnings: [],
    proposalDraft: [{ skuId: 'sku-1', quantity: 5 }],
    proposalBudgetCent: 9999,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    setupState.reportedBudgetCent.value,
    1500,
    'late async response after unmount must not mutate refs',
  );
  assert.equal(
    emitted.length,
    emittedCountAtUnmount,
    'late async response after unmount must not emit',
  );
});

test('IuiSlider: unmount cancels pending trailing throttle timer cleanly', async () => {
  const unmountCallbacks = [];
  const vueHarness = {
    ...VueRuntime,
    onBeforeUnmount: (cb) => unmountCallbacks.push(cb),
  };
  const { component } = await loadSetupSfcModule('genui/iui/renderer/primitives/IuiSlider.vue', {
    vue: vueHarness,
  });

  const emitted = [];
  const state = component.setup(
    {
      id: 'sl-1',
      min: 0,
      max: 100,
      step: 1,
      value: 20,
      disabled: false,
      eventId: 'evt-sl',
    },
    {
      emit: (e, id, val) => emitted.push([e, id, val]),
      expose: () => {},
    },
  );

  // Leading emit immediately, second call schedules trailing timer
  state.onInput({ target: { value: '30' } });
  state.onInput({ target: { value: '40' } });
  assert.deepEqual(emitted, [['dispatch', 'evt-sl', 30]]);

  // Unmount before 40ms timer fires -> trailing emit must NEVER fire
  assert.equal(unmountCallbacks.length, 1);
  unmountCallbacks[0]();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(emitted, [['dispatch', 'evt-sl', 30]]);
});

test('Guide.vue: memory deletion/clear failures rollback userMemory and notify with traceId, and guest skips /cart & /orders', async (t) => {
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
  replaceSession({ userId: 'u-mem', username: 'memUser' });

  const requestedUrls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    requestedUrls.push(`${init.method || 'GET'} ${u}`);
    if (u.endsWith('/auth/csrf')) {
      return new Response(
        JSON.stringify({ code: '0000', data: { headerName: 'X-CSRF-TOKEN', token: 'csrf-mem' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/auth/me')) {
      return new Response(JSON.stringify({ code: '0000', data: store.user }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.includes('/ai/memory/items')) {
      return new Response(
        JSON.stringify({ code: 'E5001', info: '记忆服务暂时不可用', traceId: 'tr-del-1' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/ai/memory') && init.method === 'DELETE') {
      return new Response(
        JSON.stringify({ code: 'E5002', info: '清空失败', traceId: 'tr-clr-2' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ code: '0000', data: null }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const vm = Guide.setup();
  const initialMemory = {
    dietaryExclusions: ['peanut'],
    tastePreferences: ['无糖'],
    defaultPickupZone: '北苑',
    dislikedTerms: [],
    version: 3,
  };
  vm.userMemory.value = initialMemory;
  store.toast = '';

  await vm.onRemoveMemoryItem({ field: 'dietaryExclusions', value: 'peanut' });
  assert.deepEqual(
    vm.userMemory.value,
    initialMemory,
    'onRemoveMemoryItem failure must restore previous memory',
  );
  assert.ok(store.toast.includes('tr-del-1'), `Expected traceId in toast, got: ${store.toast}`);

  store.toast = '';
  await vm.onClearMemory();
  assert.deepEqual(
    vm.userMemory.value,
    initialMemory,
    'onClearMemory failure must restore previous memory',
  );
  assert.ok(store.toast.includes('tr-clr-2'), `Expected traceId in toast, got: ${store.toast}`);

  // Guest guard check: /cart and /orders must NOT be called when !store.user
  replaceSession(null);
  const guideSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'pages/Guide.vue'), 'utf8');
  assert.match(guideSrc, /async function syncCartBadgeCount\(\)[\s\S]*?if \(!store\.user\)/);
  assert.match(
    guideSrc,
    /async function hydrateLiveOrderCard\([\s\S]*?if \(preview \|\| !store\.user\)/,
  );
});

test('Visual/layout collision & zero-<style scoped> regression guards', () => {
  const checkedVueFiles = [
    'genui/iui/IntelligentUiBlock.vue',
    'genui/iui/renderer/primitives/IuiProgress.vue',
    'genui/iui/renderer/primitives/IuiSlider.vue',
    'components/GuideComposer.vue',
    'components/GuideRecommendations.vue',
    'pages/Guide.vue',
  ];
  for (const rel of checkedVueFiles) {
    const src = readFileSync(join(FRONTEND_SRC_ROOT, rel), 'utf8');
    assert.equal(
      /<style\b[^>]*\bscoped\b/i.test(src),
      false,
      `${rel} must NEVER use <style scoped>`,
    );
  }

  const composerSrc = readFileSync(join(FRONTEND_SRC_ROOT, 'components/GuideComposer.vue'), 'utf8');
  assert.match(composerSrc, /Math\.floor\(props\.maxLength \* 0\.7\)/);
  assert.match(composerSrc, /v-if="showCharCount"/);

  const guideCss = readFileSync(join(FRONTEND_SRC_ROOT, 'styles/guide.css'), 'utf8');
  assert.match(guideCss, /\.consumer-page-ai \.toast\s*\{[^}]*top:\s*64px;[^}]*left:\s*50%;/s);
  assert.match(
    guideCss,
    /\.guide-chatgpt-shell \.inline-error\s*\{[^}]*justify-content:\s*flex-start;/s,
  );
  assert.match(guideCss, /\.guide-scroll-bottom-bar\s*\{[^}]*right:\s*16px;[^}]*top:\s*-18px;/s);
  assert.match(
    guideCss,
    /\.guide-chatgpt-shell \.recommendation-panel\s*\{[^}]*scroll-margin-top:\s*24px;[^}]*scroll-margin-bottom:\s*24px;/s,
  );

  const iuiCss = readFileSync(join(FRONTEND_SRC_ROOT, 'genui/iui/intelligent-ui.css'), 'utf8');
  assert.match(
    iuiCss,
    /\.iui-root\s*\{[^}]*scroll-margin-top:\s*24px;[^}]*scroll-margin-bottom:\s*24px;/s,
  );
  assert.match(iuiCss, /\.iui-root \.iui-progress__pct\.is-over\s*\{/);
  assert.match(iuiCss, /\.iui-root \.iui-action-total\.is-over-budget\s*\{/);
  assert.match(iuiCss, /\.iui-root \.iui-btn-danger\.is-armed\s*\{/);
});
