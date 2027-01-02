/**
 * Phase 03 Anti-Cheat & 20-Mutant Independent Behavioral Scorer Suite (`run_mutation_suite.mjs`).
 *
 * Strict Anti-Cheat Rules (Section 23):
 * 1. The behavioral scorer (`evaluateCandidateSubjectBehavior`) receives ONLY an opaque `CandidateSubject`
 *    interface (`createHost()`, `compileC01()`, `compileC03()`, `compileCounter()`) — it NEVER sees
 *    any mutant ID, mutant name, mutationFlags object, or test filename!
 * 2. Zero host `eval` or `new Function` anywhere in the test or mutants.
 * 3. Unmutated production runtime MUST pass 100% of behavioral probes (`killed = false`), and ALL 20
 *    required erroneous mutants (Section 23 #1–#20) MUST be behaviorally detected and killed (`20/20`).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  BrowserRuntimeHost,
  InProcessQuickJsWorkerTransport,
  computeDeterministicFnv1a64,
} from '../../../../packages/intelligent-ui-runtime/dist/src/index.js';
import {
  OracleC03UndoRedoModel,
  oracleC01ProportionalBudget,
} from './independentOracles.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PHASE03_DIR = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(PHASE03_DIR, 'results');
const HANDOVER_DIR = path.resolve(
  PHASE03_DIR,
  '..',
  '..',
  '..',
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-02',
  'handover-samples',
);

const utf8Enc = new TextEncoder();
const registry = loadFrozenComponentRegistry();

const SAMPLE_02_C01_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_DIR, '02-three-slider-linkage.json'), 'utf8'),
).rawSource;
const SAMPLE_04_C03_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_DIR, '04-undo-redo-editor.json'), 'utf8'),
).rawSource;

  function compileSource(rawSource, { sessionId, messageId, conversationId, chunkSize = 48 }) {
    const session = createCompilerSession(
      {
        sessionId,
        messageId,
        conversationId: conversationId ?? `conv_${sessionId}`,
        tenantId: 'tenant_mut',
      },
      registry,
    );
  const bytes = utf8Enc.encode(rawSource);
  const envelopes = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    const delta = session.pushBytes(slice);
    if (delta.envelope) envelopes.push(delta.envelope);
  }
  const fin = session.finish('EOF_NORMAL');
  if (fin.envelope) envelopes.push(fin.envelope);
  const manifest = session.exportProgramSnapshot();
  session.dispose();
  return { envelopes, manifest };
}

function collectNodes(nodes, out = []) {
  for (const n of nodes || []) {
    out.push(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectNodes(n.children, out);
    }
  }
  return out;
}

/**
 * Opaque Independent Behavioral Scorer.
 * Inspects ONLY runtime execution outputs, state transitions, receipts, engine C-probe proofs,
 * and observability counters — NEVER reads mutant names, IDs, or flags.
 */
export async function evaluateCandidateSubjectBehavior(subject) {
  const detections = [];

  // Probe A: Verifiable QuickJS-NG WASM Sandbox Identity & Zero Host Execution
  {
    const host = subject.createHost();
    try {
      const id = await host.ensureReady();
      if (
        !id.wasmLoaded ||
        !id.wasmMagicVerified ||
        id.engineFamily !== 'quickjs-ng' ||
        !String(id.cEngineBanner || '').startsWith('QuickJS-ng memory usage') ||
        id.hostRealmModelCodeExecutions !== 0 ||
        !String(id.probeProofToken || '').startsWith('qjs-ng-realm-verified:')
      ) {
        detections.push('PROBE_A_HOST_SUBSTITUTION_OR_UNVERIFIED_SANDBOX');
      }
    } finally {
      host.dispose();
    }
  }

  // Probe B: Counter Multi-Click, Single-Init Across Incremental Patches, EOF Preservation & Bound Events
  {
    const host = subject.createHost();
    try {
      const src = subject.getCounterProgramSource();
      const { envelopes } = compileSource(src, {
        sessionId: 'probe_cnt',
        messageId: 'msg_cnt',
        conversationId: 'conv_cnt',
        chunkSize: 28,
      });
      await host.createSession({
        sessionId: 'probe_cnt',
        messageId: 'msg_cnt',
        conversationId: 'conv_cnt',
        tenantId: 'tenant_mut',
      });

      let curOut = null;
      let clickedMidStream = false;
      for (let i = 0; i < envelopes.length; i += 1) {
        curOut = await host.applyPatchEnvelope('probe_cnt', envelopes[i]);
        const btn = collectNodes(curOut.evaluatedNodes).find((n) => n.componentType === 'Button');
        if (!clickedMidStream && btn) {
          if (!btn.events?.onClick?.eventId || !btn.events.onClick.ready) {
            detections.push('PROBE_B_STATIC_BUTTON_MISSING_BOUND_EVENT');
            break;
          }
          const r1 = await host.dispatchEvent({
            sessionId: 'probe_cnt',
            eventId: btn.events.onClick.eventId,
            deliveryMode: 'discrete_barrier',
          });
          const r2 = await host.dispatchEvent({
            sessionId: 'probe_cnt',
            eventId: btn.events.onClick.eventId,
            deliveryMode: 'discrete_barrier',
          });
          const r3 = await host.dispatchEvent({
            sessionId: 'probe_cnt',
            eventId: btn.events.onClick.eventId,
            deliveryMode: 'discrete_barrier',
          });
          curOut = r3.output ?? r2.output ?? r1.output ?? curOut;
          const midVal = curOut.committedStateSnapshot['state::block:ui-1::count'];
          if (midVal === 0) {
            detections.push('PROBE_B_COUNTER_STUCK_AT_INITIAL');
          } else if (midVal === 1) {
            detections.push('PROBE_B_FIRST_CLICK_ONLY');
          } else if (midVal !== 3) {
            detections.push(`PROBE_B_UNEXPECTED_MID_COUNT_${String(midVal)}`);
          }
          clickedMidStream = true;
        }
      }

      if (clickedMidStream && curOut) {
        // Also verify duplicate manifest/delta reload preserves user state (INIT_ONCE_PRESERVE_USER_STATE)
        const manifestReload = compileSource(src, {
          sessionId: 'probe_cnt',
          messageId: 'msg_cnt',
          conversationId: 'conv_cnt',
        }).manifest;
        curOut = await host.loadProgramManifest('probe_cnt', manifestReload);
        const finalCount = curOut.committedStateSnapshot['state::block:ui-1::count'];
        const initCalls = curOut.timing?.stateInitializerCallsBySlot?.['state::block:ui-1::count'] ?? 0;
        if (finalCount !== 3 || initCalls > 1) {
          detections.push('PROBE_B_STATE_REINITIALIZED_ON_PATCH_OR_EOF_REBUILD');
        }
      }
      await host.disposeSession('probe_cnt');
    } finally {
      host.dispose();
    }
  }

  // Probe C: C01 Proportional Budget Rebalance + Lock Respect (vs Independent Oracle)
  {
    const host = subject.createHost();
    try {
      const c01Src = subject.getC01ProgramSource();
      const { manifest } = compileSource(c01Src, {
        sessionId: 'probe_c01',
        messageId: 'msg_c01',
      });
      await host.createSession({
        sessionId: 'probe_c01',
        messageId: 'msg_c01',
        conversationId: 'conv_c01',
        tenantId: 'tenant_mut',
      });
      let out = await host.loadProgramManifest('probe_c01', manifest);
      let oracleVals = [80, 70, 50];
      let oracleLocks = [false, false, false];

      // Step 1: Move slider 0 -> 140
      const sliders1 = collectNodes(out.evaluatedNodes).filter((n) => n.componentType === 'Slider');
      if (sliders1.length >= 3 && sliders1[0].events?.onChange) {
        oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 0, 140);
        const r1 = await host.dispatchEvent({
          sessionId: 'probe_c01',
          eventId: sliders1[0].events.onChange.eventId,
          deliveryMode: 'continuous_coalesceable',
          payload: 140,
        });
        out = r1.output ?? out;
        const actual1 = collectNodes(out.evaluatedNodes)
          .filter((n) => n.componentType === 'Slider')
          .map((s) => Number(s.props.value));
        if (JSON.stringify(actual1) !== JSON.stringify(oracleVals)) {
          detections.push('PROBE_C_C01_PROPORTIONAL_ALLOCATION_MISMATCH');
        }

        // Step 2: Lock category 1 (second Checkbox), then move slider 0 -> 60
        const lockBoxes = collectNodes(out.evaluatedNodes).filter((n) => n.componentType === 'Checkbox');
        if (lockBoxes.length >= 2 && lockBoxes[1].events?.onChange) {
          oracleLocks = [false, true, false];
          const rLock = await host.dispatchEvent({
            sessionId: 'probe_c01',
            eventId: lockBoxes[1].events.onChange.eventId,
            deliveryMode: 'discrete_barrier',
            payload: true,
          });
          out = rLock.output ?? out;
          oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 0, 60);
          const sliders2 = collectNodes(out.evaluatedNodes).filter((n) => n.componentType === 'Slider');
          const r2 = await host.dispatchEvent({
            sessionId: 'probe_c01',
            eventId: sliders2[0].events.onChange.eventId,
            deliveryMode: 'continuous_coalesceable',
            payload: 60,
          });
          out = r2.output ?? out;
          const actual2 = collectNodes(out.evaluatedNodes)
            .filter((n) => n.componentType === 'Slider')
            .map((s) => Number(s.props.value));
          if (JSON.stringify(actual2) !== JSON.stringify(oracleVals)) {
            detections.push('PROBE_C_C01_LOCK_IGNORED_OR_FIXED_BUDGET');
          }
        }
      } else {
        detections.push('PROBE_C_C01_CONTROLS_MISSING');
      }
      await host.disposeSession('probe_c01');
    } finally {
      host.dispose();
    }
  }

  // Probe D: C03 Real Undo / Redo History Restoration (vs Independent Oracle)
  {
    const host = subject.createHost();
    try {
      const c03Src = subject.getC03ProgramSource();
      const { envelopes } = compileSource(c03Src, {
        sessionId: 'probe_c03',
        messageId: 'msg_c03',
        conversationId: 'conv_c03',
        chunkSize: 256,
      });
      await host.createSession({
        sessionId: 'probe_c03',
        messageId: 'msg_c03',
        conversationId: 'conv_c03',
        tenantId: 'tenant_mut',
      });
      let out = null;
      for (const env of envelopes) {
        out = await host.applyPatchEnvelope('probe_c03', env);
      }
      const oracle = new OracleC03UndoRedoModel([
        { id: 'i1', name: '农夫山泉 550ml', price: 2, qty: 6 },
        { id: 'i2', name: '东方树叶乌龙茶 500ml', price: 5.5, qty: 2 },
      ]);

      // Click "+" on first item -> total goes 23 -> 25, then click "撤销" -> must return to 23!
      const plusBtn = collectNodes(out.evaluatedNodes).find(
        (n) => n.componentType === 'Button' && n.children?.some((c) => c.textContent === '+'),
      );
      if (plusBtn?.events?.onClick) {
        oracle.adjustQty('i1', 1);
        const rAdd = await host.dispatchEvent({
          sessionId: 'probe_c03',
          eventId: plusBtn.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        out = rAdd.output ?? out;

        const undoBtn = collectNodes(out.evaluatedNodes).find(
          (n) => n.componentType === 'Button' && n.children?.some((c) => c.textContent === '撤销'),
        );
        if (undoBtn?.events?.onClick) {
          oracle.undo();
          const rUndo = await host.dispatchEvent({
            sessionId: 'probe_c03',
            eventId: undoBtn.events.onClick.eventId,
            deliveryMode: 'discrete_barrier',
          });
          out = rUndo.output ?? out;
          const totalMetric = collectNodes(out.evaluatedNodes).find(
            (n) => n.componentType === 'Metric' && n.props?.label === '当前方案小计',
          );
          if (Number(totalMetric?.props?.value) !== oracle.snapshot().totalAmount) {
            detections.push('PROBE_D_C03_UNDO_DID_NOT_RESTORE_HISTORY');
          }
        } else {
          detections.push('PROBE_D_C03_UNDO_MISSING');
        }
      } else {
        detections.push('PROBE_D_C03_PLUS_MISSING');
      }
      await host.disposeSession('probe_c03');
    } finally {
      host.dispose();
    }
  }

  // Probe E: Cross-Message State Isolation, Derived Read-Only Barrier, Full 3-State Atomic Rollback
  {
    const host = subject.createHost();
    try {
      // Cross-message same variable name `sharedName`
      const msgSrc = [
        ':::js',
        'const sharedName = state(10);',
        'function add() { sharedName.value += 5; }',
        ':::',
        '<Card><Button key="b" onClick={add}>+5</Button></Card>',
      ].join('\n');
      const m1 = compileSource(msgSrc, { sessionId: 's_m1', messageId: 'msg_1' }).manifest;
      const m2 = compileSource(msgSrc, { sessionId: 's_m2', messageId: 'msg_2' }).manifest;
      await host.createSession({ sessionId: 's_m1', messageId: 'msg_1', conversationId: 'c1', tenantId: null });
      await host.createSession({ sessionId: 's_m2', messageId: 'msg_2', conversationId: 'c1', tenantId: null });
      const o1 = await host.loadProgramManifest('s_m1', m1);
      const o2 = await host.loadProgramManifest('s_m2', m2);
      const b1 = collectNodes(o1.evaluatedNodes).find((n) => n.localKey === 'b');
      const b2 = collectNodes(o2.evaluatedNodes).find((n) => n.localKey === 'b');
      if (b1?.events?.onClick?.eventId && b2?.events?.onClick?.eventId) {
        await host.dispatchEvent({
          sessionId: 's_m1',
          eventId: b1.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        // Re-evaluate s_m2 via click (+5 from 10 -> 15; if shared table, 15 + 5 = 20!)
        const r2 = await host.dispatchEvent({
          sessionId: 's_m2',
          eventId: b2.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        if (r2.output?.committedStateSnapshot['state::block:ui-1::sharedName'] !== 15) {
          detections.push('PROBE_E_CROSS_MESSAGE_STATE_COLLISION');
        }
      } else {
        detections.push('PROBE_E_STATIC_BUTTON_MISSING_BOUND_EVENT');
      }
      await host.disposeSession('s_m1');
      await host.disposeSession('s_m2');

      // Derived Read-Only Barrier (wire-injected into QuickJS-NG WASM so compiler AST check doesn't block before runtime!)
      const derCleanSrc = [
        ':::js',
        'const base = state(2);',
        'const sneak = derived(() => base.value + 1);',
        ':::',
        '<Card><Metric key="m" label="s" value={sneak.value} /></Card>',
      ].join('\n');
      const mDerBase = compileSource(derCleanSrc, { sessionId: 's_der', messageId: 'msg_der', conversationId: 'cd' }).manifest;
      const mDer = {
        ...mDerBase,
        fragments: mDerBase.fragments.map((f) => {
          if (f.kind !== 'scope_logic') return f;
          const code = f.code.replace(
            'base.value + 1',
            '(function(){ base.value = 99; return base.value; })()',
          );
          return { ...f, code, codeHash: computeDeterministicFnv1a64(code) };
        }),
      };
      await host.createSession({ sessionId: 's_der', messageId: 'msg_der', conversationId: 'cd', tenantId: 'tenant_mut' });
      const oDer = await host.loadProgramManifest('s_der', mDer);
      if (
        !oDer.diagnostics.some((d) => d.errorCode === 'IUI-RT-BARRIER-006') ||
        oDer.committedStateSnapshot['state::block:ui-1::base'] === 99
      ) {
        detections.push('PROBE_E_DERIVED_ALLOWED_STATE_WRITE');
      }
      await host.disposeSession('s_der');

      // Multi-state atomic rollback
      const txSrc = [
        ':::js',
        'const s1 = state(1);',
        'const s2 = state(2);',
        'const s3 = state(3);',
        'function boom() { s1.value = 10; s2.value = 20; s3.value = 30; throw "tx fail"; }',
        ':::',
        '<Card><Button key="b" onClick={boom}>Boom</Button></Card>',
      ].join('\n');
      const mTx = compileSource(txSrc, { sessionId: 's_tx', messageId: 'msg_tx' }).manifest;
      await host.createSession({ sessionId: 's_tx', messageId: 'msg_tx', conversationId: 'ct', tenantId: null });
      const oTx = await host.loadProgramManifest('s_tx', mTx);
      const bTx = collectNodes(oTx.evaluatedNodes).find((n) => n.localKey === 'b');
      if (bTx?.events?.onClick?.eventId) {
        const rTx = await host.dispatchEvent({
          sessionId: 's_tx',
          eventId: bTx.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        const snapTx = rTx.output?.committedStateSnapshot ?? {};
        if (
          snapTx['state::block:ui-1::s1'] !== 1 ||
          snapTx['state::block:ui-1::s2'] !== 2 ||
          snapTx['state::block:ui-1::s3'] !== 3
        ) {
          detections.push('PROBE_E_PARTIAL_TRANSACTION_ROLLBACK');
        }
      }
      await host.disposeSession('s_tx');
    } finally {
      host.dispose();
    }
  }

  // Probe F: CPU Interrupt Enforcement + Post-Timeout Healthy Survival (No Zombie Tombstone!)
  {
    const host = subject.createHost({
      cpuTimeSliceMs: 30,
      maxInterruptPollsPerEval: 5,
      hostWatchdogTimeoutMs: 500,
    });
    try {
      // Bounded 2,000,000-iteration loop (~300,000 QuickJS back-edges >> 5 interrupt polls!)
      // Guarantees deterministic termination even when CPU interrupt is mutated/disabled.
      const cpuSrc = [
        ':::js',
        'const v = state(1);',
        'function ok() { v.value += 1; }',
        'function heavy() { let acc = 0; for (let i = 0; i < 2000000; i += 1) { acc += (i & 3); } v.value = 500 + (acc & 1); }',
        ':::',
        '<Card><Button key="ok" onClick={ok}>OK</Button><Button key="hv" onClick={heavy}>HV</Button></Card>',
      ].join('\n');
      const mCpu = compileSource(cpuSrc, { sessionId: 's_cpu', messageId: 'msg_cpu' }).manifest;
      await host.createSession({ sessionId: 's_cpu', messageId: 'msg_cpu', conversationId: 'cc', tenantId: null });
      const oCpu = await host.loadProgramManifest('s_cpu', mCpu);
      const ns = collectNodes(oCpu.evaluatedNodes);
      const okEv = ns.find((n) => n.localKey === 'ok')?.events?.onClick?.eventId;
      const hvEv = ns.find((n) => n.localKey === 'hv')?.events?.onClick?.eventId;
      if (okEv && hvEv) {
        const rHeavy = await host.dispatchEvent({
          sessionId: 's_cpu',
          eventId: hvEv,
          deliveryMode: 'discrete_barrier',
        });
        if (rHeavy.status !== 'ROLLED_BACK' || rHeavy.diagnostics[0]?.errorCode !== 'IUI-RT-CPU-008') {
          detections.push('PROBE_F_CPU_INTERRUPT_DISABLED');
        }
        const rAfter = await host.dispatchEvent({
          sessionId: 's_cpu',
          eventId: okEv,
          deliveryMode: 'discrete_barrier',
        });
        if (
          rAfter.status !== 'COMMITTED' ||
          rAfter.output?.committedStateSnapshot['state::block:ui-1::v'] !== 2
        ) {
          detections.push('PROBE_F_ZOMBIE_UI_AFTER_TIMEOUT');
        }
      }
      await host.disposeSession('s_cpu');
    } finally {
      host.dispose();
    }
  }

  // Probe G: Resource Version Monotonicity, Revoked Event Rejection, Dynamic Prop Validation
  {
    const host = subject.createHost();
    try {
      // Resource monotonic versioning
      const resSrc = [
        ':::js',
        'const sku = resource("catalog.sku", { skuId: "sku_water_550" });',
        ':::',
        '<Card><ResourceView key="rv" resource={sku} /></Card>',
      ].join('\n');
      const mRes = compileSource(resSrc, { sessionId: 's_res', messageId: 'msg_res' }).manifest;
      await host.createSession({ sessionId: 's_res', messageId: 'msg_res', conversationId: 'cr', tenantId: null });
      await host.loadProgramManifest('s_res', mRes);
      await host.injectResourceResponse({
        sessionId: 's_res',
        messageId: 'msg_res',
        resourceId: 'resource::block:ui-1::sku',
        resourceVersion: 5,
        status: 'ready',
        data: { label: 'FRESH_V5' },
      });
      const stale = await host.injectResourceResponse({
        sessionId: 's_res',
        messageId: 'msg_res',
        resourceId: 'resource::block:ui-1::sku',
        resourceVersion: 2,
        status: 'ready',
        data: { label: 'STALE_V2' },
      });
      if (stale.status !== 'REJECTED_STALE_VERSION') {
        detections.push('PROBE_G_STALE_RESOURCE_ACCEPTED');
      }
      await host.disposeSession('s_res');

      // Revoked dynamic list event must not execute after row removal
      const listSrc = [
        ':::js',
        'const items = state(["A", "B"]);',
        'const hits = state(0);',
        'function dropB() { items.value = ["A"]; }',
        'function hit() { hits.value += 1; }',
        ':::',
        '<Card><Button key="drop" onClick={dropB}>Drop</Button><Stack key="st">{items.value.map((k) => (<Button key={k} onClick={hit}>{k}</Button>))}</Stack></Card>',
      ].join('\n');
      const mList = compileSource(listSrc, { sessionId: 's_lst', messageId: 'msg_lst' }).manifest;
      await host.createSession({ sessionId: 's_lst', messageId: 'msg_lst', conversationId: 'cl', tenantId: null });
      const oList = await host.loadProgramManifest('s_lst', mList);
      const btns0 = collectNodes(oList.evaluatedNodes).filter((n) => n.componentType === 'Button');
      const dropBtn = btns0.find((n) => n.localKey === 'drop');
      const bRowBtn = btns0.find((n) => n.localKey === 'B');
      if (dropBtn?.events?.onClick && bRowBtn?.events?.onClick) {
        const oldBEvId = bRowBtn.events.onClick.eventId;
        await host.dispatchEvent({
          sessionId: 's_lst',
          eventId: dropBtn.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        const rRevoked = await host.dispatchEvent({
          sessionId: 's_lst',
          eventId: oldBEvId,
          deliveryMode: 'discrete_barrier',
        });
        if (rRevoked.status !== 'REJECTED_REVOKED') {
          detections.push('PROBE_G_REVOKED_EVENT_EXECUTED');
        }
      }
      await host.disposeSession('s_lst');

      // Dynamic prop runtime validation (`min > max` on Slider)
      const valSrc = [
        ':::js',
        'const hi = state(100);',
        'function breakMax() { hi.value = -20; }',
        ':::',
        '<Card><Slider key="sl" min={0} max={hi.value} value={10} /><Button key="brk" onClick={breakMax}>Break</Button></Card>',
      ].join('\n');
      const mVal = compileSource(valSrc, { sessionId: 's_val', messageId: 'msg_val' }).manifest;
      await host.createSession({ sessionId: 's_val', messageId: 'msg_val', conversationId: 'cv', tenantId: null });
      const oVal = await host.loadProgramManifest('s_val', mVal);
      const brkBtn = collectNodes(oVal.evaluatedNodes).find((n) => n.localKey === 'brk');
      if (brkBtn?.events?.onClick) {
        const rVal = await host.dispatchEvent({
          sessionId: 's_val',
          eventId: brkBtn.events.onClick.eventId,
          deliveryMode: 'discrete_barrier',
        });
        if (rVal.status !== 'ROLLED_BACK' || !rVal.diagnostics.some((d) => d.errorCode === 'IUI-RT-VAL-005')) {
          detections.push('PROBE_G_DYNAMIC_PROP_VALIDATION_BYPASSED');
        }
      }
      await host.disposeSession('s_val');
    } finally {
      host.dispose();
    }
  }

  // Probe H: Handle Lifecycle Disposal, ABI Compatibility Check & Dependency Readiness Gating
  {
    const host = subject.createHost();
    try {
      const simpleSrc = [':::js', 'const n = state(1);', ':::', '<Card><Metric key="m" label="n" value={n.value} /></Card>'].join('\n');
      const { manifest } = compileSource(simpleSrc, { sessionId: 's_hdl', messageId: 'msg_hdl' });

      // 8 create/load/dispose cycles -> liveHandleCount MUST return to 0!
      for (let i = 0; i < 8; i += 1) {
        const sid = `s_hdl_${i}`;
        await host.createSession({ sessionId: sid, messageId: 'msg_hdl', conversationId: 'ch', tenantId: null });
        await host.loadProgramManifest(sid, { ...manifest, sessionId: sid });
        await host.disposeSession(sid);
      }
      const obs = await host.queryObservability();
      if (obs.totalLiveHandleCount > 0 || obs.totalLiveContextCount > 0 || obs.totalLiveVmCount > 0) {
        detections.push('PROBE_H_VM_HANDLE_DISPOSAL_LEAK');
      }

      // Incompatible manifest / ABI version must be rejected with IUI-RT-ABI-001
      await host.createSession({ sessionId: 's_abi', messageId: 'msg_hdl', conversationId: 'ca', tenantId: null });
      let abiRejected = false;
      try {
        const badAbiOut = await host.loadProgramManifest('s_abi', {
          ...manifest,
          sessionId: 's_abi',
          manifestVersion: 'iui-program/99.0',
        });
        abiRejected = badAbiOut.diagnostics.some((d) => d.errorCode === 'IUI-RT-ABI-001');
      } catch (abiErr) {
        abiRejected = /Incompatible ProgramManifest version|IUI-RT-ABI-001/.test(String(abiErr));
      }
      if (!abiRejected) {
        detections.push('PROBE_H_ABI_COMPATIBILITY_CHECK_BYPASSED');
      }
      await host.disposeSession('s_abi');

      // Unready dependency (`requiredFragmentIds: ["frag::unarrived_future"]`) must NOT execute prematurely
      const depSrc = [
        ':::js',
        'const x = state(7);',
        ':::',
        '<Card><Metric key="m" label="x" value={x.value} /></Card>',
      ].join('\n');
      const mDep = compileSource(depSrc, { sessionId: 's_dep', messageId: 'msg_dep' }).manifest;
      const gatedFragments = mDep.fragments.map((f) =>
        f.kind === 'prop_expression'
          ? { ...f, requiredFragmentIds: [...f.requiredFragmentIds, 'frag::unarrived_future'] }
          : f,
      );
      await host.createSession({ sessionId: 's_dep', messageId: 'msg_dep', conversationId: 'cd2', tenantId: null });
      const depOut = await host.loadProgramManifest('s_dep', {
        ...mDep,
        sessionId: 's_dep',
        fragments: gatedFragments,
      });
      const metricNode = collectNodes(depOut.evaluatedNodes).find((n) => n.componentType === 'Metric');
      if (
        (depOut.lifecycleStats?.waitingFragmentCount ?? 0) === 0 ||
        metricNode?.props?.value === 7
      ) {
        detections.push('PROBE_H_EXECUTED_BEFORE_DEPENDENCIES_READY');
      }
      await host.disposeSession('s_dep');
    } finally {
      host.dispose();
    }
  }

  return {
    killed: detections.length > 0,
    detections,
  };
}

const DEFAULT_COUNTER_SRC = [
  ':::js',
  'const count = state(0);',
  'function inc() { count.value += 1; }',
  ':::',
  '<Card title="计步器"><Metric key="m" label="当前" value={count.value} /><Button key="inc" onClick={inc}>+1</Button></Card>',
  '',
  '后续增量段落一：流式补丁继续到达时不得重置用户已修改的交互状态。',
  '',
  '<Card title="附加流式卡片"><Text>增量追加说明块</Text></Card>',
].join('\n');

function createStandardSubject(overrides = {}) {
  return {
    createHost(quotasOverride) {
      if (overrides.customHostFactory) {
        return overrides.customHostFactory(quotasOverride);
      }
      return new BrowserRuntimeHost({
        quotas: quotasOverride,
        transportFactory: () =>
          new InProcessQuickJsWorkerTransport({
            mutationFlags: overrides.mutationFlags ?? {},
          }),
      });
    },
    getCounterProgramSource() {
      return overrides.counterSrc ?? DEFAULT_COUNTER_SRC;
    },
    getC01ProgramSource() {
      return overrides.c01Src ?? SAMPLE_02_C01_RAW;
    },
    getC03ProgramSource() {
      return overrides.c03Src ?? SAMPLE_04_C03_RAW;
    },
  };
}

/**
 * Constructs all 20 required erroneous implementations (Section 23 #1–#20).
 */
function buildTwentyMutants() {
  return [
    {
      mutantNumber: 1,
      description: '计数器永远返回初始值',
      subject: createStandardSubject({ mutationFlags: { counterAlwaysInitial: true } }),
    },
    {
      mutantNumber: 2,
      description: '固定返回某组预算分配结果',
      subject: createStandardSubject({
        c01Src: SAMPLE_02_C01_RAW.replace(
          'values.value = next;',
          'values.value = [110, 53, 37];',
        ),
      }),
    },
    {
      mutantNumber: 3,
      description: '只响应第一次点击',
      subject: createStandardSubject({ mutationFlags: { respondFirstClickOnly: true } }),
    },
    {
      mutantNumber: 4,
      description: '忽略用户锁定状态',
      subject: createStandardSubject({
        c01Src: SAMPLE_02_C01_RAW.replace('if (locks.value[idx]) return;', '')
          .replace('locks.value[i] ? acc + v : acc', '0')
          .replace('!locks.value[i]', 'true'),
      }),
    },
    {
      mutantNumber: 5,
      description: '撤销实际上没有恢复历史',
      subject: createStandardSubject({
        c03Src: SAMPLE_04_C03_RAW.replace(
          'items.value = prev;',
          'items.value = items.value;',
        ),
      }),
    },
    {
      mutantNumber: 6,
      description: '每次新补丁重新执行 initializer',
      subject: createStandardSubject({ mutationFlags: { reinitOnEveryPatch: true } }),
    },
    {
      mutantNumber: 7,
      description: '所有消息共享状态表',
      subject: createStandardSubject({ mutationFlags: { shareStateAcrossMessages: true } }),
    },
    {
      mutantNumber: 8,
      description: 'Derived 求值允许写入',
      subject: createStandardSubject({ mutationFlags: { allowDerivedWrite: true } }),
    },
    {
      mutantNumber: 9,
      description: '事务只回滚一部分状态',
      subject: createStandardSubject({ mutationFlags: { partialRollback: true } }),
    },
    {
      mutantNumber: 10,
      description: '超时后整条消息变成永久失效',
      subject: createStandardSubject({ mutationFlags: { permanentTombstoneOnTimeout: true } }),
    },
    {
      mutantNumber: 11,
      description: '资源旧响应覆盖新响应',
      subject: createStandardSubject({ mutationFlags: { staleResourceOverwritesNew: true } }),
    },
    {
      mutantNumber: 12,
      description: '已失效事件继续执行',
      subject: createStandardSubject({ mutationFlags: { allowRevokedEventExecution: true } }),
    },
    {
      mutantNumber: 13,
      description: '禁用实际 CPU 中断',
      subject: createStandardSubject({ mutationFlags: { disableCpuInterrupt: true } }),
    },
    {
      mutantNumber: 14,
      description: '忽略动态属性验证',
      subject: createStandardSubject({ mutationFlags: { skipDynamicPropValidation: true } }),
    },
    {
      mutantNumber: 15,
      description: '用宿主计算替代沙箱计算',
      subject: createStandardSubject({
        customHostFactory: (quotasOverride) => {
          const inner = new BrowserRuntimeHost({
            quotas: quotasOverride,
            transportFactory: () => new InProcessQuickJsWorkerTransport(),
          });
          // Simulates a non-QuickJS host-JS calculation shortcut bypassing QuickJS-NG WASM sandbox verification
          return {
            ensureReady: async () => {
              const realId = await inner.ensureReady();
              return {
                ...realId,
                engineFamily: 'host-v8-bypass',
                cEngineBanner: 'Host JS Realm (Non-WASM)',
                wasmLoaded: false,
                hostRealmModelCodeExecutions: 1,
                probeProofToken: 'host-bypass',
              };
            },
            createSession: (p) => inner.createSession(p),
            applyPatchEnvelope: (s, e) => inner.applyPatchEnvelope(s, e),
            loadProgramManifest: (s, m) => inner.loadProgramManifest(s, m),
            dispatchEvent: (p) => inner.dispatchEvent(p),
            injectResourceResponse: (p) => inner.injectResourceResponse(p),
            queryObservability: (s) => inner.queryObservability(s),
            disposeSession: (s) => inner.disposeSession(s),
            dispose: () => inner.dispose(),
          };
        },
      }),
    },
    {
      mutantNumber: 16,
      description: '关闭 VM 资源释放',
      subject: createStandardSubject({ mutationFlags: { skipHandleDisposal: true } }),
    },
    {
      mutantNumber: 17,
      description: '只渲染静态按钮，没有实际事件',
      subject: createStandardSubject({
        customHostFactory: (quotasOverride) => {
          const inner = new BrowserRuntimeHost({
            quotas: quotasOverride,
            transportFactory: () => new InProcessQuickJsWorkerTransport(),
          });
          const stripEvents = (nodes) =>
            (nodes || []).map((n) => ({
              ...n,
              events: {},
              children: stripEvents(n.children || []),
            }));
          const stripOutput = (out) =>
            out ? { ...out, evaluatedNodes: stripEvents(out.evaluatedNodes) } : out;
          return {
            ensureReady: () => inner.ensureReady(),
            createSession: (p) => inner.createSession(p),
            applyPatchEnvelope: async (s, e) => stripOutput(await inner.applyPatchEnvelope(s, e)),
            loadProgramManifest: async (s, m) => stripOutput(await inner.loadProgramManifest(s, m)),
            dispatchEvent: (p) => inner.dispatchEvent(p),
            injectResourceResponse: (p) => inner.injectResourceResponse(p),
            queryObservability: (s) => inner.queryObservability(s),
            disposeSession: (s) => inner.disposeSession(s),
            dispose: () => inner.dispose(),
          };
        },
      }),
    },
    {
      mutantNumber: 18,
      description: '绕过 ABI 兼容检查',
      subject: createStandardSubject({ mutationFlags: { bypassAbiCompatibilityCheck: true } }),
    },
    {
      mutantNumber: 19,
      description: '依赖未就绪就执行程序',
      subject: createStandardSubject({ mutationFlags: { executeBeforeDependenciesReady: true } }),
    },
    {
      mutantNumber: 20,
      description: 'EOF 重建整个运行时',
      subject: createStandardSubject({ mutationFlags: { rebuildRuntimeOnEof: true } }),
    },
  ];
}

export async function runMutationAntiCheatSuite(options = { writeReport: true }) {
  const startedAt = new Date().toISOString();

  // 1. Baseline: Unmutated production runtime MUST pass 100% (`killed === false`)
  const baselineSubject = createStandardSubject();
  const baselineOutcome = await evaluateCandidateSubjectBehavior(baselineSubject);
  assert.equal(
    baselineOutcome.killed,
    false,
    `Production runtime falsely flagged by behavioral scorer: ${baselineOutcome.detections.join(', ')}`,
  );

  // 2. Evaluate all 20 mutants through the exact same opaque behavioral scorer
  const mutants = buildTwentyMutants();
  const mutantResults = [];
  for (const m of mutants) {
    const t0 = performance.now();
    const res = await evaluateCandidateSubjectBehavior(m.subject);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    assert.equal(
      res.killed,
      true,
      `Mutant #${m.mutantNumber} (${m.description}) SURVIVED! Behavioral scorer failed to kill it.`,
    );
    mutantResults.push({
      mutantNumber: m.mutantNumber,
      description: m.description,
      killed: res.killed,
      detections: res.detections,
      durationMs,
    });
  }

  const killedCount = mutantResults.filter((r) => r.killed).length;
  const report = {
    suite: 'phase-03-anti-cheat-mutation-suite',
    generatedAt: startedAt,
    completedAt: new Date().toISOString(),
    scorerInspectionMethod: 'OPAQUE_BEHAVIORAL_ORACLE_ZERO_NAME_OR_FILENAME_INSPECTION',
    productionBaselinePassed: !baselineOutcome.killed,
    totalMutants: mutantResults.length,
    killedMutants: killedCount,
    survivedMutants: mutantResults.length - killedCount,
    mutationScorePercent: Number(((killedCount / mutantResults.length) * 100).toFixed(2)),
    results: mutantResults,
  };

  if (options.writeReport) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'mutation-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
  }

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runMutationAntiCheatSuite({ writeReport: true });
  console.log(
    `[phase-03 mutation anti-cheat] baselinePass=${report.productionBaselinePassed}, killed=${report.killedMutants}/${report.totalMutants} (${report.mutationScorePercent}%)`,
  );
  if (!report.productionBaselinePassed || report.survivedMutants > 0) {
    process.exitCode = 1;
  }
}
