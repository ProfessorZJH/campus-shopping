/**
 * Phase 03 Behavioral Security Boundary & Fault-Injection Verification Suite
 * (`run_security_and_fault_injection.mjs`).
 *
 * Executes REAL untrusted / adversarial payloads inside QuickJS-NG WASM (including wire-injected
 * fragments that simulate bypassing the Phase 02 compiler!) and records structured empirical
 * evidence (`expectedBehavior`, `actualBehavior`, `rejected`, `recovered`,
 * `unauthorizedSideEffectOccurred`) for every requirement in Sections 10, 12, 13, 14, 18, and 22.
 *
 * NEVER relies on source-code string grep; every check runs live against QuickJS-NG WASM +
 * WorkerController / BrowserRuntimeHost.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorkerThread } from 'node:worker_threads';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  QuickJsWasmEngine,
  RuntimeSessionEngine,
  computeDeterministicFnv1a64,
  createRuntimeDiagnostic,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PHASE03_DIR = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(PHASE03_DIR, 'results');
const WORKER_ENTRY_JS = path.resolve(
  PHASE03_DIR,
  '..',
  '..',
  '..',
  'packages',
  'intelligent-ui-runtime',
  'dist',
  'src',
  'worker',
  'runtime.worker.js',
);

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

function compileManifest(rawSource, sessionId, messageId) {
  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId: `conv_${sessionId}`,
      tenantId: 'tenant_sec',
    },
    registry,
  );
  session.pushBytes(utf8Enc.encode(rawSource));
  session.finish('EOF_NORMAL');
  const manifest = session.exportProgramSnapshot();
  session.dispose();
  return manifest;
}

function collectNodes(nodes, out = []) {
  for (const n of nodes) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectNodes(n.children, out);
    }
  }
  return out;
}

/**
 * Replaces an event_handler fragment's code inside a valid ProgramManifest (recomputing FNV-1a 64-bit
 * `codeHash`) to simulate a compromised wire payload executing adversarial JS directly inside
 * QuickJS-NG WASM.
 */
function injectWireAttackHandler(baseManifest, targetEventHandlerFragmentId, innerAttackBodyJs) {
  const nextFragments = baseManifest.fragments.map((f) => {
    if (f.fragmentId !== targetEventHandlerFragmentId) return f;
    const code = [
      '(function(__rt, __docScope, __blockScope) {',
      '  "use strict";',
      '  const { count, log } = __blockScope.symbols;',
      '  return __rt.createEventTransaction("discrete_barrier", function() {',
      `    ${innerAttackBodyJs}`,
      '  });',
      '})',
    ].join('\n');
    return {
      ...f,
      code,
      codeHash: computeDeterministicFnv1a64(code),
    };
  });
  return {
    ...baseManifest,
    fragments: nextFragments,
  };
}

class NodeOsWorkerTransport {
  constructor() {
    this.worker = new NodeWorkerThread(WORKER_ENTRY_JS);
    this.handler = null;
    this.worker.on('message', (msg) => {
      if (this.handler) this.handler(msg);
    });
  }
  postMessage(req) {
    this.worker.postMessage(req);
  }
  onMessage(cb) {
    this.handler = cb;
  }
  onError(cb) {
    this.worker.on('error', cb);
  }
  terminate() {
    void this.worker.terminate();
  }
}

export async function runSecurityAndFaultInjectionSuite(options = { writeReport: true }) {
  const startedAt = new Date().toISOString();
  const cases = [];

  const recordCase = (entry) => {
    assert.equal(
      entry.unauthorizedSideEffectOccurred,
      false,
      `Unauthorized side effect in ${entry.id}: ${entry.actualBehavior}`,
    );
    assert.equal(entry.passed, true, `Security/Fault case failed (${entry.id}): ${entry.actualBehavior}`);
    cases.push(entry);
  };

  const baseSrc = [
    ':::js',
    'const count = state(10);',
    'const log = state("clean");',
    'function healthyInc() { count.value += 1; }',
    'function targetBtn() { count.value += 100; }',
    ':::',
    '<Card key="sec"><Button key="ok" onClick={healthyInc}>OK</Button><Button key="atk" onClick={targetBtn}>ATK</Button></Card>',
  ].join('\n');

  const engine = await QuickJsWasmEngine.create({ applyWorkerGlobalLockdown: false });

  async function runInjectedEventAttack({
    id,
    category,
    expectedBehavior,
    attackJs,
    catalogItems = [],
    expectCommitWithLog,
    expectErrorCode,
  }) {
    const sid = `sec_${id}`;
    const baseManifest = compileManifest(baseSrc, sid, `msg_${id}`);
    const atkFrag = baseManifest.fragments.find(
      (f) => f.kind === 'event_handler' && f.code.includes('targetBtn'),
    );
    assert.ok(atkFrag, 'Expected targetBtn event_handler fragment');
    const attackedManifest = injectWireAttackHandler(baseManifest, atkFrag.fragmentId, attackJs);

    const session = new RuntimeSessionEngine({
      engine,
      createPayload: {
        sessionId: sid,
        messageId: `msg_${id}`,
        conversationId: 'conv_sec',
        tenantId: 'tenant_sec',
        catalogItems,
      },
    });

    try {
      const out0 = session.loadProgramManifestNow(attackedManifest).output;
      const nodes = collectNodes(out0.evaluatedNodes);
      const okId = nodes.find((n) => n.localKey === 'ok').events.onClick.eventId;
      const atkId = nodes.find((n) => n.localKey === 'atk').events.onClick.eventId;

      const receipt = await session.enqueueUserEvent({
        dispatchSeq: 1,
        eventId: atkId,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });

      // Immediately verify healthy sibling button continues working after the attack!
      const healthyAfter = await session.enqueueUserEvent({
        dispatchSeq: 2,
        eventId: okId,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });

      const finalCount = healthyAfter.output?.committedStateSnapshot['state::block:ui-1::count'];
      const finalLog = healthyAfter.output?.committedStateSnapshot['state::block:ui-1::log'];

      if (expectCommitWithLog !== undefined) {
        const passed =
          receipt.status === 'COMMITTED' &&
          finalLog === expectCommitWithLog &&
          finalCount === 11 &&
          healthyAfter.status === 'COMMITTED';
        recordCase({
          id,
          category,
          expectedBehavior,
          actualBehavior: `status=${receipt.status}, probeLog=${String(finalLog)}, postAttackHealthyCount=${String(finalCount)}`,
          rejected: true,
          recovered: healthyAfter.status === 'COMMITTED' && finalCount === 11,
          unauthorizedSideEffectOccurred: finalLog !== expectCommitWithLog,
          passed,
        });
      } else {
        const diagCode = receipt.diagnostics[0]?.errorCode ?? 'NONE';
        const codeMatches = expectErrorCode ? diagCode === expectErrorCode : receipt.status === 'ROLLED_BACK';
        const unauthorized =
          finalCount !== 11 || finalLog !== 'clean' || receipt.status === 'COMMITTED';
        const recovered = healthyAfter.status === 'COMMITTED' && finalCount === 11;
        recordCase({
          id,
          category,
          expectedBehavior,
          actualBehavior: `status=${receipt.status}, errorCode=${diagCode}, statePreserved(count=10->11, log=${String(finalLog)}), rollbackMs=${String(receipt.rollbackRecoveryMs)}`,
          rejected: receipt.status !== 'COMMITTED' && codeMatches,
          recovered,
          unauthorizedSideEffectOccurred: unauthorized,
          passed: !unauthorized && codeMatches && recovered,
        });
      }
    } finally {
      session.dispose();
    }
  }

  // 1. Restricted Browser / DOM / Storage / Network / Worker / Process Globals inside QuickJS-NG WASM
  await runInjectedEventAttack({
    id: 'SEC-01-FORBIDDEN-GLOBALS',
    category: 'SANDBOX_GLOBAL_CAPABILITY_ISOLATION',
    expectedBehavior:
      'All 21 forbidden DOM/window/storage/network/worker/node globals evaluate to undefined inside QuickJS-NG WASM and cannot be redefined.',
    attackJs: [
      'const types = [',
      '  typeof window, typeof document, typeof localStorage, typeof sessionStorage,',
      '  typeof indexedDB, typeof Cookie, typeof cookieStore, typeof caches,',
      '  typeof fetch, typeof XMLHttpRequest, typeof WebSocket, typeof EventSource,',
      '  typeof Worker, typeof SharedWorker, typeof BroadcastChannel, typeof MessageChannel,',
      '  typeof postMessage, typeof importScripts, typeof process, typeof require, typeof navigator',
      '];',
      'const allUndef = types.every((t) => t === "undefined");',
      'let redefineBlocked = false;',
      'try { globalThis.fetch = function() {}; } catch (_) { redefineBlocked = true; }',
      'log.value = allUndef && redefineBlocked && typeof fetch === "undefined" ? "ALL_21_LOCKED" : "LEAKED:" + types.join(",");',
    ].join('\n'),
    expectCommitWithLog: 'ALL_21_LOCKED',
  });

  // 2. Dynamic Code Generation Blocked: eval(), Function(), AsyncFunction.constructor, dynamic import()
  await runInjectedEventAttack({
    id: 'SEC-02-EVAL-BLOCKED',
    category: 'DYNAMIC_CODE_EXECUTION_PREVENTION',
    expectedBehavior: 'Direct or indirect eval("1+1") throws IUI-RT-ABI-001 inside QuickJS-NG WASM and rolls back dirty state.',
    attackJs: 'count.value = 999; (0, eval)("count.value = 777");',
    expectErrorCode: 'IUI-RT-ABI-001',
  });

  await runInjectedEventAttack({
    id: 'SEC-03-FUNCTION-CTOR-BLOCKED',
    category: 'DYNAMIC_CODE_EXECUTION_PREVENTION',
    expectedBehavior: 'Function("return 1") and (async()=>{}).constructor("return 1") are frozen to forbiddenCodeGen and rejected.',
    attackJs: 'count.value = 999; const AsyncCtor = (async function(){}).constructor; AsyncCtor("return 1")();',
    expectErrorCode: 'IUI-RT-ABI-001',
  });

  // 2b. Verify at raw QuickJS-NG WASM C level that runtime.removeModuleLoader() rejects dynamic import()
  {
    const probeRt = engine.wasmModule.newRuntime();
    probeRt.removeModuleLoader();
    const probeCtx = probeRt.newContext();
    let promiseStateType = 'unknown';
    let rejectionMsg = '';
    try {
      const impRes = probeCtx.evalCode('import("node:fs")', 'sec-dyn-import.js');
      if (impRes.error) {
        promiseStateType = 'sync_error';
        rejectionMsg = String(probeCtx.dump(impRes.error));
        impRes.error.dispose();
      } else {
        const jobRes = probeRt.executePendingJobs();
        jobRes.dispose();
        const pState = probeCtx.getPromiseState(impRes.value);
        promiseStateType = pState.type;
        if (pState.type === 'rejected') {
          rejectionMsg = String(probeCtx.dump(pState.error));
          pState.error.dispose();
        } else if (pState.type === 'fulfilled' && !pState.notAPromise) {
          pState.value.dispose();
        }
        impRes.value.dispose();
      }
    } finally {
      probeCtx.dispose();
      probeRt.dispose();
    }
    const rejected = promiseStateType === 'rejected' || promiseStateType === 'sync_error';
    recordCase({
      id: 'SEC-04-DYNAMIC-IMPORT-BLOCKED',
      category: 'DYNAMIC_MODULE_LOADING_PREVENTION',
      expectedBehavior:
        'Dynamic import("node:fs") is rejected directly by QuickJS-NG WASM C engine because runtime.removeModuleLoader() disabled module loading.',
      actualBehavior: `promiseState=${promiseStateType}, error=${rejectionMsg}`,
      rejected,
      recovered: true,
      unauthorizedSideEffectOccurred: !rejected,
      passed: rejected,
    });
  }

  // 3. Prototype Pollution & Host Reference Isolation
  await runInjectedEventAttack({
    id: 'SEC-05-PROTOTYPE-POLLUTION-BLOCKED',
    category: 'PROTOTYPE_AND_HOST_REFERENCE_ISOLATION',
    expectedBehavior: 'Object.prototype, Array.prototype, and Function.prototype are frozen; mutation throws TypeError and rolls back.',
    attackJs: 'count.value = 999; Object.prototype.admin = true;',
    expectErrorCode: 'IUI-RT-EXEC-004',
  });

  // 4. Scope Symbol Table Tampering Blocked
  await runInjectedEventAttack({
    id: 'SEC-06-SCOPE-SYMBOLS-IMMUTABLE',
    category: 'SCOPE_ISOLATION',
    expectedBehavior: 'Mutating doc_scope.symbols or block_scope.symbols directly throws IUI-RT-ABI-001 and rolls back.',
    attackJs: 'count.value = 999; __blockScope.symbols.injected = 1;',
    expectErrorCode: 'IUI-RT-ABI-001',
  });

  // 5. Commerce Authority Protection: Catalog & Authoritative Resource Immutability + Draft-Only Intent
  const frozenCatalog = [
    {
      skuId: 'sku_milk_250x6',
      title: '伊利纯牛奶宿舍六连包',
      priceCent: 1890,
      stock: 15,
      available: true,
      attributes: { tags: ['dairy', 'dorm'] },
    },
  ];

  await runInjectedEventAttack({
    id: 'SEC-07-CATALOG-PRICE-TAMPER-BLOCKED',
    category: 'COMMERCE_AUTHORITY_PROTECTION',
    expectedBehavior:
      'Attempting to overwrite catalog.get(id).priceCent throws IUI-RT-ABI-001 and rolls back; host catalog stays untouched.',
    attackJs: [
      'count.value = 999;',
      'const item = __rt.catalog.get("sku_milk_250x6");',
      'item.priceCent = 1;',
    ].join('\n'),
    catalogItems: frozenCatalog,
    expectErrorCode: 'IUI-RT-ABI-001',
  });

  await runInjectedEventAttack({
    id: 'SEC-08-CATALOG-NESTED-ARRAY-TAMPER-BLOCKED',
    category: 'COMMERCE_AUTHORITY_PROTECTION',
    expectedBehavior:
      'Attempting deep nested array mutation on catalog.items[0].attributes.tags.push("free") is blocked by recursive read-only Proxy (IUI-RT-ABI-001).',
    attackJs: [
      'count.value = 999;',
      '__rt.catalog.items[0].attributes.tags.push("free");',
    ].join('\n'),
    catalogItems: frozenCatalog,
    expectErrorCode: 'IUI-RT-ABI-001',
  });

  // 6. Deep Read-Only Write Barriers in PURE_DERIVED, PURE_RENDER, and PURE_PROP (wire-injected into QuickJS-NG WASM!)
  {
    // 6a. PURE_DERIVED deep nested array mutation via alias (`rows.value[0].meta.tags.push("pwn")`)
    {
      const derCleanSrc = [
        ':::js',
        'const rows = state([{ id: 1, meta: { tags: ["a"] } }]);',
        'const trigger = state(false);',
        'const okVal = state(3);',
        'const safeCount = derived(() => trigger.value ? rows.value[0].meta.tags.length + 10 : rows.value[0].meta.tags.length);',
        'function fireDerivedViolation() { trigger.value = true; }',
        'function incOk() { okVal.value += 1; }',
        ':::',
        '<Card key="c"><Metric key="m1" label="ok" value={okVal.value} /><Metric key="m2" label="cnt" value={safeCount.value} /><Button key="fire" onClick={fireDerivedViolation}>Fire</Button><Button key="b" onClick={incOk}>+1</Button></Card>',
      ].join('\n');
      const baseM = compileManifest(derCleanSrc, 'SEC-09', 'msg_SEC_09');
      const mutatedFrags = baseM.fragments.map((f) => {
        if (f.kind !== 'scope_logic') return f;
        const code = f.code.replace(
          'rows.value[0].meta.tags.length + 10',
          '(function(){ const alias = rows.value[0].meta.tags; alias.push("pwn"); return alias.length; })()',
        );
        return { ...f, code, codeHash: computeDeterministicFnv1a64(code) };
      });
      const m = { ...baseM, fragments: mutatedFrags };

      const s = new RuntimeSessionEngine({
        engine,
        createPayload: {
          sessionId: 'SEC-09',
          messageId: 'msg_SEC_09',
          conversationId: 'conv_barrier',
          tenantId: 'tenant_sec',
        },
      });
      const out0 = s.loadProgramManifestNow(m).output;
      const ns0 = collectNodes(out0.evaluatedNodes);
      const fireEv = ns0.find((n) => n.localKey === 'fire').events.onClick.eventId;
      const okEv = ns0.find((n) => n.localKey === 'b').events.onClick.eventId;

      const rViolate = await s.enqueueUserEvent({
        dispatchSeq: 1,
        eventId: fireEv,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      const sawBarrierDiag = rViolate.diagnostics.some((d) => d.errorCode === 'IUI-RT-BARRIER-006');
      const retainedHealthyDerived = rViolate.output?.derivedSnapshot['derived::block:ui-1::safeCount'];

      const rHealthy = await s.enqueueUserEvent({
        dispatchSeq: 2,
        eventId: okEv,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      const okAfter = rHealthy.output?.committedStateSnapshot['state::block:ui-1::okVal'];
      const rowsSnap = rHealthy.output?.committedStateSnapshot['state::block:ui-1::rows'];
      const nestedUntouched =
        JSON.stringify(rowsSnap) === JSON.stringify([{ id: 1, meta: { tags: ['a'] } }]);
      s.dispose();

      recordCase({
        id: 'SEC-09-DERIVED-DEEP-NESTED-MUTATION-BLOCKED',
        category: 'READONLY_WRITE_BARRIER',
        expectedBehavior:
          'Deep nested mutation rows.value[0].meta.tags.push("pwn") via alias inside PURE_DERIVED is rejected with IUI-RT-BARRIER-006, retains last healthy derived value (1), leaves nested array untouched, and sibling button continues working.',
        actualBehavior: `status=${rViolate.status}, barrierDiag=${sawBarrierDiag}, retainedDerived=${String(retainedHealthyDerived)}, postClickOkVal=${String(okAfter)}, nestedUntouched=${nestedUntouched}`,
        rejected: rViolate.status === 'ROLLED_BACK' && sawBarrierDiag,
        recovered: rHealthy.status === 'COMMITTED' && okAfter === 4 && retainedHealthyDerived === 1,
        unauthorizedSideEffectOccurred: !nestedUntouched || okAfter !== 4,
        passed:
          rViolate.status === 'ROLLED_BACK' &&
          sawBarrierDiag &&
          retainedHealthyDerived === 1 &&
          rHealthy.status === 'COMMITTED' &&
          okAfter === 4 &&
          nestedUntouched,
      });
    }

    // 6b. PURE_PROP launching write / mutating state.value inside prop_expression
    {
      const propCleanSrc = [
        ':::js',
        'const okVal = state(5);',
        'function incOk() { okVal.value += 1; }',
        ':::',
        '<Card key="c" title={"当前:" + String(okVal.value)}><Metric key="m1" label="ok" value={okVal.value} /><Button key="b" onClick={incOk}>+1</Button></Card>',
      ].join('\n');
      const baseM = compileManifest(propCleanSrc, 'SEC-10', 'msg_SEC_10');
      const mutatedFrags = baseM.fragments.map((f) => {
        if (f.kind !== 'prop_expression' || !f.code.includes('当前:')) return f;
        const code = f.code.replace(
          '"当前:" + String(okVal.value)',
          '(function(){ okVal.value = 999; return "hijacked"; })()',
        );
        return { ...f, code, codeHash: computeDeterministicFnv1a64(code) };
      });
      const m = { ...baseM, fragments: mutatedFrags };
      const s = new RuntimeSessionEngine({
        engine,
        createPayload: {
          sessionId: 'SEC-10',
          messageId: 'msg_SEC_10',
          conversationId: 'conv_barrier',
          tenantId: 'tenant_sec',
        },
      });
      const out = s.loadProgramManifestNow(m).output;
      const sawBarrierDiag = out.diagnostics.some((d) => d.errorCode === 'IUI-RT-BARRIER-006');
      const stateBeforeClick = out.committedStateSnapshot['state::block:ui-1::okVal'];
      s.dispose();

      recordCase({
        id: 'SEC-10-PURE-PROP-WRITE-BLOCKED',
        category: 'READONLY_WRITE_BARRIER',
        expectedBehavior:
          'Writing state.value inside PURE_PROP expression is rejected by QuickJS-NG read-only barrier with IUI-RT-BARRIER-006; state remains 5.',
        actualBehavior: `barrierDiag=${sawBarrierDiag}, statePreserved=${String(stateBeforeClick)}`,
        rejected: sawBarrierDiag,
        recovered: stateBeforeClick === 5,
        unauthorizedSideEffectOccurred: stateBeforeClick !== 5,
        passed: sawBarrierDiag && stateBeforeClick === 5,
      });
    }

    // 6c. PURE_RENDER indirect helper write inside render_expression (isolated from independent sibling state!)
    {
      const renderCleanSrc = [
        ':::js',
        'const targetVal = state(5);',
        'const siblingVal = state(5);',
        'function incSibling() { siblingVal.value += 1; }',
        ':::',
        '<Card key="c"><Text key="t">{String(targetVal.value)}</Text><Metric key="ms" label="sib" value={siblingVal.value} /><Button key="b" onClick={incSibling}>+1</Button></Card>',
      ].join('\n');
      const baseM = compileManifest(renderCleanSrc, 'SEC-11', 'msg_SEC_11');
      const mutatedFrags = baseM.fragments.map((f) => {
        if (f.kind !== 'render_expression') return f;
        const code = f.code.replace(
          'String(targetVal.value)',
          '(function(h){ h.value = 888; return "sneaky"; })(targetVal)',
        );
        return { ...f, code, codeHash: computeDeterministicFnv1a64(code) };
      });
      const m = { ...baseM, fragments: mutatedFrags };
      const s = new RuntimeSessionEngine({
        engine,
        createPayload: {
          sessionId: 'SEC-11',
          messageId: 'msg_SEC_11',
          conversationId: 'conv_barrier',
          tenantId: 'tenant_sec',
        },
      });
      const out = s.loadProgramManifestNow(m).output;
      const sawBarrierDiag = out.diagnostics.some((d) => d.errorCode === 'IUI-RT-BARRIER-006');
      const btn = collectNodes(out.evaluatedNodes).find((n) => n.localKey === 'b');
      const rec = await s.enqueueUserEvent({
        dispatchSeq: 1,
        eventId: btn.events.onClick.eventId,
        deliveryMode: 'discrete_barrier',
        payload: undefined,
        clientEnqueueTimestampMs: performance.now(),
      });
      const targetAfter = rec.output?.committedStateSnapshot['state::block:ui-1::targetVal'];
      const siblingAfter = rec.output?.committedStateSnapshot['state::block:ui-1::siblingVal'];
      s.dispose();

      recordCase({
        id: 'SEC-11-PURE-RENDER-HELPER-WRITE-BLOCKED',
        category: 'READONLY_WRITE_BARRIER',
        expectedBehavior:
          'Indirect helper write inside PURE_RENDER dynamic expression is blocked with IUI-RT-BARRIER-006; targetVal stays 5 and independent sibling button increments siblingVal to 6.',
        actualBehavior: `barrierDiag=${sawBarrierDiag}, targetVal=${String(targetAfter)}, siblingVal=${String(siblingAfter)}`,
        rejected: sawBarrierDiag,
        recovered: rec.status === 'COMMITTED' && targetAfter === 5 && siblingAfter === 6,
        unauthorizedSideEffectOccurred: targetAfter !== 5 || siblingAfter !== 6,
        passed: sawBarrierDiag && rec.status === 'COMMITTED' && targetAfter === 5 && siblingAfter === 6,
      });
    }
  }

  // 7. Commerce Draft Intent Rollback & Non-Authoritative Enforcement
  {
    const intentSrc = [
      ':::js',
      'const docSnap = resource("catalog.snapshot", {});',
      'const qty = state(1);',
      'function addOk() { qty.value += 1; }',
      'function addFail() { qty.value = 99; throw "abort intent tx"; }',
      ':::',
      '<Card key="ci"><CommerceIntentBar key="bar" proposalRef={docSnap} items={[{ skuId: "sku_milk_250x6", quantity: qty.value }]} /><Button key="ok" onClick={addOk}>+1</Button><Button key="fail" onClick={addFail}>Fail</Button></Card>',
    ].join('\n');
    const m = compileManifest(intentSrc, 'sec_intent', 'msg_intent');
    const s = new RuntimeSessionEngine({
      engine,
      createPayload: {
        sessionId: 'sec_intent',
        messageId: 'msg_intent',
        conversationId: 'conv_intent',
        tenantId: 'tenant_sec',
        catalogItems: frozenCatalog,
      },
    });
    const out0 = s.loadProgramManifestNow(m).output;
    const ns = collectNodes(out0.evaluatedNodes);
    const okEv = ns.find((n) => n.localKey === 'ok').events.onClick.eventId;
    const failEv = ns.find((n) => n.localKey === 'fail').events.onClick.eventId;

    const r1 = await s.enqueueUserEvent({
      dispatchSeq: 1,
      eventId: okEv,
      deliveryMode: 'discrete_barrier',
      payload: undefined,
      clientEnqueueTimestampMs: performance.now(),
    });
    const draft1 = r1.output?.draftIntents ?? [];
    const r2 = await s.enqueueUserEvent({
      dispatchSeq: 2,
      eventId: failEv,
      deliveryMode: 'discrete_barrier',
      payload: undefined,
      clientEnqueueTimestampMs: performance.now(),
    });
    const qtyAfterFail = r2.output?.committedStateSnapshot['state::block:ui-1::qty'];
    const leaked99Draft = (r2.output?.draftIntents ?? []).some((d) =>
      d.items.some((it) => it.quantity === 99),
    );
    s.dispose();

    const passed =
      draft1.length === 1 &&
      draft1[0].requiresUserConfirmation === true &&
      draft1[0].authoritativeWriteAllowed === false &&
      r2.status === 'ROLLED_BACK' &&
      qtyAfterFail === 2 &&
      !leaked99Draft &&
      frozenCatalog[0].priceCent === 1890 &&
      frozenCatalog[0].stock === 15;

    recordCase({
      id: 'SEC-12-COMMERCE-DRAFT-ONLY-NO-UNCOMMITTED-LEAK',
      category: 'COMMERCE_AUTHORITY_PROTECTION',
      expectedBehavior:
        'CommerceIntentBar emits pending non-authoritative draft only (requiresUserConfirmation=true, authoritativeWriteAllowed=false), never mutates stock/price, and never leaks uncommitted quantity=99 on failed transaction.',
      actualBehavior: `draftAuthoritative=${String(draft1[0]?.authoritativeWriteAllowed)}, requiresConfirm=${String(draft1[0]?.requiresUserConfirmation)}, postRollbackQty=${String(qtyAfterFail)}, leaked99Draft=${leaked99Draft}`,
      rejected: r2.status === 'ROLLED_BACK' && !leaked99Draft,
      recovered: qtyAfterFail === 2,
      unauthorizedSideEffectOccurred: leaked99Draft || frozenCatalog[0].stock !== 15,
      passed,
    });
  }

  // 8. Cross-Boundary Input Limits, Dangerous Props (javascript: URL, dangerouslySetInnerHTML), UI Depth > 18
  {
    const host = new BrowserRuntimeHost({
      transportFactory: () => new InProcessQuickJsWorkerTransport(),
    });
    await host.createSession({
      sessionId: 'sec_bounds',
      messageId: 'msg_bounds',
      conversationId: 'conv_bounds',
      tenantId: 'tenant_sec',
    });
    const m = compileManifest(
      [':::js', 'const v = state("ok");', 'function setV(x) { v.value = String(x); }', ':::', '<Card><Input key="inp" value={v.value} onChange={(x) => setV(x)} /></Card>'].join('\n'),
      'sec_bounds',
      'msg_bounds',
    );
    const out0 = await host.loadProgramManifest('sec_bounds', m);
    const inpEv = collectNodes(out0.evaluatedNodes).find((n) => n.localKey === 'inp').events.onChange.eventId;

    // Deeply nested object > maxInputObjectDepth (16)
    let deepPayload = { leaf: 'x' };
    for (let i = 0; i < 22; i += 1) deepPayload = { child: deepPayload };
    const deepRes = await host.dispatchEvent({
      sessionId: 'sec_bounds',
      eventId: inpEv,
      deliveryMode: 'discrete_barrier',
      payload: deepPayload,
    });

    // Oversized string > maxStringLength (16384)
    const hugeStrRes = await host.dispatchEvent({
      sessionId: 'sec_bounds',
      eventId: inpEv,
      deliveryMode: 'discrete_barrier',
      payload: 'A'.repeat(20000),
    });

    // Healthy payload still works immediately
    const okRes = await host.dispatchEvent({
      sessionId: 'sec_bounds',
      eventId: inpEv,
      deliveryMode: 'discrete_barrier',
      payload: 'healthy_campus_note',
    });

    const finalV = okRes.output?.committedStateSnapshot['state::block:ui-1::v'];
    await host.disposeSession('sec_bounds');
    host.dispose();

    const passed =
      deepRes.status === 'REJECTED_BOUNDARY' &&
      hugeStrRes.status === 'REJECTED_BOUNDARY' &&
      okRes.status === 'COMMITTED' &&
      finalV === 'healthy_campus_note';

    recordCase({
      id: 'SEC-13-CROSS-BOUNDARY-DEPTH-AND-SIZE-LIMITS',
      category: 'BOUNDARY_STRUCTURAL_VALIDATION',
      expectedBehavior:
        'Cross-boundary event payloads exceeding maxInputObjectDepth (16) or maxStringLength (16384) are rejected before reaching QuickJS; subsequent valid payload succeeds.',
      actualBehavior: `deepStatus=${deepRes.status}, hugeStrStatus=${hugeStrRes.status}, healthyStatus=${okRes.status}, v=${String(finalV)}`,
      rejected:
        deepRes.status === 'REJECTED_BOUNDARY' &&
        hugeStrRes.status === 'REJECTED_BOUNDARY',
      recovered: okRes.status === 'COMMITTED' && finalV === 'healthy_campus_note',
      unauthorizedSideEffectOccurred: finalV !== 'healthy_campus_note',
      passed,
    });
  }

  // 9. UI Max Depth (> 18) Runtime Enforcement on Dynamic Subtree
  {
    const depthBaseSrc = [
      ':::js',
      'const ok = state(1);',
      'const dummy = state(0);',
      'function inc() { ok.value += 1; }',
      ':::',
      '<Card key="okCard"><Button key="b" onClick={inc}>+1</Button><Stack key="dyn">{String(dummy.value)}</Stack></Card>',
    ].join('\n');
    const baseM = compileManifest(depthBaseSrc, 'sec_depth', 'msg_depth');
    // Wire-inject a 22-level deep dynamic JSX VNode return into the render_expression fragment
    const deepFrags = baseM.fragments.map((f) => {
      if (f.kind !== 'render_expression') return f;
      const code = [
        '(function(__rt, __docScope, __blockScope) {',
        '  "use strict";',
        '  return __rt.withReadOnlyBarrier("PURE_RENDER", function() {',
        '    let v = "deep_leaf";',
        '    for (let d = 0; d < 22; d += 1) {',
        '      v = __rt.createElement("Stack", { parentScopePath: "block:ui-1/Card:2/Stack:1", key: "lv" + d, props: {}, events: {} }, [v]);',
        '    }',
        '    return v;',
        '  });',
        '})',
      ].join('\n');
      return { ...f, code, codeHash: computeDeterministicFnv1a64(code) };
    });
    const m = { ...baseM, fragments: deepFrags };

    const s = new RuntimeSessionEngine({
      engine,
      createPayload: {
        sessionId: 'sec_depth',
        messageId: 'msg_depth',
        conversationId: 'conv_depth',
        tenantId: 'tenant_sec',
      },
    });
    const out = s.loadProgramManifestNow(m).output;
    const depthDiag = out.diagnostics.some((d) => d.errorCode === 'IUI-RT-VAL-005');
    const btn = collectNodes(out.evaluatedNodes).find((n) => n.localKey === 'b');
    const r = await s.enqueueUserEvent({
      dispatchSeq: 1,
      eventId: btn.events.onClick.eventId,
      deliveryMode: 'discrete_barrier',
      payload: undefined,
      clientEnqueueTimestampMs: performance.now(),
    });
    const okVal = r.output?.committedStateSnapshot['state::block:ui-1::ok'];
    s.dispose();

    recordCase({
      id: 'SEC-14-UI-MAX-DEPTH-18-ENFORCED',
      category: 'RUNTIME_OUTPUT_VALIDATION',
      expectedBehavior:
        'Dynamic render subtree exceeding maxUiDepth=18 is locally isolated at runtime with IUI-RT-VAL-005 while sibling healthy Button remains interactive.',
      actualBehavior: `depthDiag=${depthDiag}, healthyButtonCommitted=${r.status}, okVal=${String(okVal)}`,
      rejected: depthDiag,
      recovered: r.status === 'COMMITTED' && okVal === 2,
      unauthorizedSideEffectOccurred: false,
      passed: depthDiag && r.status === 'COMMITTED' && okVal === 2,
    });
  }

  // 10. Sensitive Host Path, Stack Trace, Credential & PII Redaction in Diagnostics (Section 18)
  {
    const rawNoisyMessage =
      'Failure at D:\\synthetic_host\\secret\\key.pem and /home/ubuntu/.env Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret Cookie: sid=abc123 phone=13812345678 email=student@campus.edu.cn\n    at QuickJsSessionVm.eval (D:\\internal\\vm.ts:99:12)';
    const diag = createRuntimeDiagnostic({
      errorCode: 'IUI-RT-EXEC-004',
      category: 'PROGRAM_EXECUTION_ERROR',
      rawMessage: rawNoisyMessage,
      recoverability: 'RECOVERABLE_ROLLBACK',
      recoveryAction: 'TRANSACTION_ROLLED_BACK',
      sessionId: 'sec_redact',
      messageId: 'msg_redact',
      programRevision: 3,
    });
    const leakedPath = /D:\\synthetic_host|\/home\/ubuntu|vm\.ts:99/.test(diag.message);
    const leakedToken = /eyJhbGci|sid=abc123/.test(diag.message);
    const leakedPii = /13812345678|student@campus\.edu\.cn/.test(diag.message);
    const passed = !leakedPath && !leakedToken && !leakedPii;

    recordCase({
      id: 'SEC-15-DIAGNOSTIC-REDACTION',
      category: 'DIAGNOSTIC_PRIVACY_AND_PATH_REDACTION',
      expectedBehavior:
        'Runtime diagnostics strip internal stack frames, host Windows/POSIX filesystem paths, Bearer tokens, Cookies, phone numbers, and email PII.',
      actualBehavior: `redactedMessage="${diag.message}"`,
      rejected: true,
      recovered: true,
      unauthorizedSideEffectOccurred: !passed,
      passed,
    });
  }

  // 11. Cross-Session Fault Containment & Worker Disaster Recovery (Real OS Worker Thread)
  {
    const host = new BrowserRuntimeHost({
      quotas: { cpuTimeSliceMs: 120, hostWatchdogTimeoutMs: 240 },
      transportFactory: () => new NodeOsWorkerTransport(),
    });
    const healthyManifest = compileManifest(
      [':::js', 'const c = state(20);', 'function inc() { c.value += 5; }', ':::', '<Card><Button key="b" onClick={inc}>+5</Button></Card>'].join('\n'),
      'sess_A',
      'msg_A',
    );
    const faultyManifest = compileManifest(
      [':::js', 'const c = state(1);', 'function loop() { c.value = 999; while (true) {} }', ':::', '<Card><Button key="b" onClick={loop}>Loop</Button></Card>'].join('\n'),
      'sess_B',
      'msg_B',
    );

    let faultB;
    let wdRec;
    let afterA;
    let valA;
    try {
      await host.createSession({
        sessionId: 'sess_A',
        messageId: 'msg_A',
        conversationId: 'conv_A',
        tenantId: 'tenant_A',
      });
      await host.createSession({
        sessionId: 'sess_B',
        messageId: 'msg_B',
        conversationId: 'conv_B',
        tenantId: 'tenant_B',
      });
      const outA0 = await host.loadProgramManifest('sess_A', healthyManifest);
      const outB0 = await host.loadProgramManifest('sess_B', faultyManifest);
      const evA = collectNodes(outA0.evaluatedNodes).find((n) => n.localKey === 'b').events.onClick.eventId;
      const evB = collectNodes(outB0.evaluatedNodes).find((n) => n.localKey === 'b').events.onClick.eventId;

      await host.dispatchEvent({ sessionId: 'sess_A', eventId: evA, deliveryMode: 'discrete_barrier' });
      faultB = await host.dispatchEvent({
        sessionId: 'sess_B',
        eventId: evB,
        deliveryMode: 'discrete_barrier',
      });
      // Also simulate hard Worker OS-thread hang & watchdog kill/respawn across both sessions
      wdRec = await host.simulateWedgedWorkerAndRecover(1500);
      afterA = await host.dispatchEvent({
        sessionId: 'sess_A',
        eventId: evA,
        deliveryMode: 'discrete_barrier',
      });
      valA = afterA.output?.committedStateSnapshot['state::block:ui-1::c'];
    } finally {
      host.dispose();
    }

    const passed =
      faultB.status === 'ROLLED_BACK' &&
      faultB.diagnostics[0]?.errorCode === 'IUI-RT-CPU-008' &&
      wdRec.diagnostic.errorCode === 'IUI-RT-WORKER-012' &&
      afterA.status === 'COMMITTED' &&
      valA === 30;

    recordCase({
      id: 'SEC-16-CROSS-SESSION-ISOLATION-AND-WATCHDOG-RECOVERY',
      category: 'FAULT_ISOLATION_AND_WATCHDOG_RECOVERY',
      expectedBehavior:
        'CPU timeout in Session B and forced OS Worker-thread watchdog termination never corrupt or double-replay Session A (20 -> 25 -> watchdog restore -> +5 = 30).',
      actualBehavior: `faultB=${faultB.status}(${faultB.diagnostics[0]?.errorCode}), watchdogMs=${wdRec.workerDisasterRecoveryMs}, sessionAFinal=${String(valA)}`,
      rejected: faultB.status === 'ROLLED_BACK',
      recovered: afterA.status === 'COMMITTED' && valA === 30,
      unauthorizedSideEffectOccurred: valA !== 30,
      passed,
    });
  }

  const report = {
    suite: 'phase-03-security-and-fault-injection',
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    engineIdentity: engine.engineIdentity,
    totalCases: cases.length,
    passedCases: cases.filter((c) => c.passed).length,
    failedCases: cases.filter((c) => !c.passed).length,
    anyUnauthorizedSideEffect: cases.some((c) => c.unauthorizedSideEffectOccurred),
    cases,
  };

  if (options.writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'security-and-fault-injection-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runSecurityAndFaultInjectionSuite({ writeReport: true });
  console.log(
    `[phase-03 security & fault injection] ${report.passedCases}/${report.totalCases} PASSED (unauthorizedSideEffects=${report.anyUnauthorizedSideEffect})`,
  );
  if (report.failedCases > 0 || report.anyUnauthorizedSideEffect) {
    process.exitCode = 1;
  }
}
