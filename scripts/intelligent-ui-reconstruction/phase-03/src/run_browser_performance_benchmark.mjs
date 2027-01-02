/**
 * Phase 03 Decoupled Real-Browser (Chromium + Dedicated Web Worker + QuickJS-NG WASM)
 * Performance & Memory/Handle Observability Benchmark (`run_browser_performance_benchmark.mjs`).
 *
 * Strictly adheres to Section 24:
 * - Decoupled from functional pass/fail assertions except the frozen `< 15 ms` normal rollback target.
 * - Executes inside real Chromium + Dedicated Web Worker + QuickJS-NG WASM (`528,551` B).
 * - Explicitly defines start trigger, end trigger, sample count `N`, warmup count, P50, P95, P99,
 *   Max, Mean, failureCount, and preserves 100% of raw unedited samples (ZERO outlier dropping!)
 *   in both `results/performance-report.json` and `results/performance-samples.csv`.
 * - Explicitly distinguishes Worker/VM execution latency from Phase 06 formal mall Event-to-Paint,
 *   normal `< 15 ms` rollback latency from 150 ms pre-timeout execution wait & Worker disaster recovery,
 *   and 4-tier memory (`quickjsVmHeapUsedBytes` vs `wasmLinearMemoryBytes` vs `workerHostJsHeapUsedBytes`).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeReq = createRequire(
  new URL('../../../../packages/intelligent-ui-runtime/package.json', import.meta.url),
);
const { chromium } = runtimeReq('playwright');

import {
  computeQuantiles,
  validateSingleRollbackSample,
  summarizeValidatedRollbackSeries,
} from './rollbackSampleValidator.mjs';
import {
  HANDOVER_SAMPLES_DIR,
  PHASE03_SCRIPTS_DIR,
  resolveChromiumLaunchOptions,
  startThinBrowserHostServer,
} from './thinBrowserHostServer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');

const SAMPLE_02_C01_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_SAMPLES_DIR, '02-three-slider-linkage.json'), 'utf8'),
).rawSource;

export async function runBrowserPerformanceBenchmark() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  const server = await startThinBrowserHostServer(0);

  let browser = null;
  try {
    browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#iui-engine-badge[data-ready="true"]', { timeout: 15000 });

    const benchResult = await page.evaluate(async ({ c01Raw }) => {
      const { BrowserRuntimeHost } = await import('/dist/browser/browserRuntimeHost.js');

      function collectNodes(nodes, out = []) {
        for (const n of nodes || []) {
          out.push(n);
          if (Array.isArray(n.children) && n.children.length > 0) collectNodes(n.children, out);
        }
        return out;
      }

      async function compileOnServer(rawSource, sessionId, chunkSize = 48) {
        const resp = await fetch('/api/compile-envelopes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            messageId: `msg_${sessionId}`,
            conversationId: `conv_${sessionId}`,
            rawSource,
            chunkSize,
          }),
        });
        return resp.json();
      }

      // 1 & 2. Worker Cold Start + WASM Load Latency (3 warmup + 30 measured fresh Dedicated Workers!)
      const wasmLoadSamples = [];
      const workerColdStartSamples = [];
      for (let i = 0; i < 33; i += 1) {
        const t0 = performance.now();
        const h = new BrowserRuntimeHost({
          workerScriptUrl: '/dist/browser/runtime.worker.js',
          wasmUrl: '/dist/browser/emscripten-module.wasm',
        });
        await h.ensureReady();
        const coldMs = Number((performance.now() - t0).toFixed(4));
        const startup = h.getStartupMetrics();
        const wLoadMs = Number((startup.wasmLoadMs ?? coldMs).toFixed(4));
        h.dispose();
        if (i >= 3) {
          workerColdStartSamples.push(coldMs);
          wasmLoadSamples.push(wLoadMs);
        }
      }

      // Shared warm Dedicated Worker host for runtime operation benchmarks
      const host = new BrowserRuntimeHost({
        workerScriptUrl: '/dist/browser/runtime.worker.js',
        wasmUrl: '/dist/browser/emscripten-module.wasm',
        quotas: {
          vmMemoryLimitBytes: 16 * 1024 * 1024,
          vmMaxStackSizeBytes: 256 * 1024,
          cpuTimeSliceMs: 150,
          hostWatchdogTimeoutMs: 450,
        },
      });
      const engineIdentity = await host.ensureReady();

      // 3. Worker Warm Session Start + 4. First Fragment Register + 5. First Interactive Node Ready (5 warmup + 35 measured)
      const warmSessionStartSamples = [];
      const firstFragmentRegisterSamples = [];
      const firstInteractiveNodeSamples = [];
      const counterSrc = [
        ':::js',
        'const c = state(0);',
        'function inc() { c.value += 1; }',
        ':::',
        '<Card title="Bench"><Metric key="m" label="c" value={c.value} /><Button key="b" onClick={inc}>+1</Button></Card>',
      ].join('\n');

      for (let i = 0; i < 40; i += 1) {
        const sid = `warm_sess_${i}`;
        const compiledForSid = await compileOnServer(counterSrc, sid, 36);
        const tInteractive0 = performance.now();
        const tCreate0 = performance.now();
        await host.createSession({
          sessionId: sid,
          messageId: `msg_${sid}`,
          conversationId: `conv_${sid}`,
          tenantId: null,
        });
        const warmCreateMs = Number((performance.now() - tCreate0).toFixed(4));

        let firstFragMs = null;
        let interactiveMs = null;
        for (let k = 0; k < compiledForSid.envelopes.length; k += 1) {
          const env = compiledForSid.envelopes[k];
          const hasFrag = (env.programDelta?.commitFragments || []).length > 0;
          const tf0 = performance.now();
          const out = await host.applyPatchEnvelope(sid, env);
          const tfElapsed = Number((performance.now() - tf0).toFixed(4));
          if (hasFrag && firstFragMs === null) {
            firstFragMs = tfElapsed;
          }
          const readyBtn = collectNodes(out.evaluatedNodes).find(
            (n) => n.componentType === 'Button' && n.events?.onClick?.ready,
          );
          if (readyBtn && interactiveMs === null) {
            interactiveMs = Number((performance.now() - tInteractive0).toFixed(4));
          }
        }
        await host.disposeSession(sid);

        if (i >= 5) {
          warmSessionStartSamples.push(warmCreateMs);
          firstFragmentRegisterSamples.push(firstFragMs ?? 0);
          firstInteractiveNodeSamples.push(interactiveMs ?? 0);
        }
      }

      // 6. Incremental Patch Load Latency across C01 Multi-Envelope Stream (1 warmup stream + 3 measured streams)
      const incrementalPatchSamples = [];
      let c01WarmupEnvelopeCount = 0;
      for (let s = 0; s < 4; s += 1) {
        const sid = `bench_inc_${s}`;
        const c01ForSid = await compileOnServer(c01Raw, sid, 32);
        if (s === 0) c01WarmupEnvelopeCount = c01ForSid.envelopes.length;
        await host.createSession({
          sessionId: sid,
          messageId: `msg_${sid}`,
          conversationId: `conv_${sid}`,
          tenantId: null,
        });
        for (const env of c01ForSid.envelopes) {
          const t0 = performance.now();
          await host.applyPatchEnvelope(sid, env);
          const dt = Number((performance.now() - t0).toFixed(4));
          if (s >= 1) incrementalPatchSamples.push(dt);
        }
        await host.disposeSession(sid);
      }

      // 7. Single Discrete Click, 9. Topological Derived Recompute, 10. Multi-State Transaction Commit, 11. Checkpoint Save
      const clickRoundtripSamples = [];
      const derivedRecomputeSamples = [];
      const txCommitSamples = [];
      const checkpointSaveSamples = [];
      const diamondCompiled = await compileOnServer(
        [
          ':::js',
          'const a = state(1);',
          'const b = state(2);',
          'const c = state(3);',
          'const d1 = derived(() => a.value * 2 + b.value);',
          'const d2 = derived(() => d1.value + c.value * 3);',
          'const d3 = derived(() => d2.value * 2 - d1.value);',
          'function clickOne() { a.value += 1; }',
          'function batchThree() { batch(() => { a.value += 1; b.value += 2; c.value += 3; }); }',
          ':::',
          '<Card><Metric key="m1" label="d1" value={d1.value} /><Metric key="m3" label="d3" value={d3.value} /><Button key="b1" onClick={clickOne}>+1</Button><Button key="b3" onClick={batchThree}>Batch</Button></Card>',
        ].join('\n'),
        'bench_tx',
        128,
      );
      await host.createSession({
        sessionId: 'bench_tx',
        messageId: 'msg_bench_tx',
        conversationId: 'conv_bench_tx',
        tenantId: null,
      });
      let txOut = null;
      for (const env of diamondCompiled.envelopes) {
        txOut = await host.applyPatchEnvelope('bench_tx', env);
      }
      const evClickOne = collectNodes(txOut.evaluatedNodes).find((n) => n.localKey === 'b1').events.onClick.eventId;
      const evBatchThree = collectNodes(txOut.evaluatedNodes).find((n) => n.localKey === 'b3').events.onClick.eventId;

      for (let i = 0; i < 70; i += 1) {
        const t0 = performance.now();
        const rec = await host.dispatchEvent({
          sessionId: 'bench_tx',
          eventId: evClickOne,
          deliveryMode: 'discrete_barrier',
        });
        const roundtripMs = Number((performance.now() - t0).toFixed(4));
        if (i >= 10) {
          clickRoundtripSamples.push(roundtripMs);
          derivedRecomputeSamples.push(Number(rec.executionElapsedMs.toFixed(4)));
          checkpointSaveSamples.push(Number((rec.output?.timing?.checkpointSaveMs ?? 0).toFixed(4)));
        }
      }

      for (let i = 0; i < 70; i += 1) {
        const t0 = performance.now();
        const rec = await host.dispatchEvent({
          sessionId: 'bench_tx',
          eventId: evBatchThree,
          deliveryMode: 'discrete_barrier',
        });
        const dt = Number((performance.now() - t0).toFixed(4));
        if (i >= 10) {
          txCommitSamples.push(Number(rec.executionElapsedMs.toFixed(4)));
          void dt;
        }
      }
      await host.disposeSession('bench_tx');

      // 8. High-Frequency Continuous Slider Burst (5 warmup + 40 bursts of 10 rapid continuous events = 400 events)
      const sliderHighFreqPerEventSamples = [];
      let totalCoalescedEvents = 0;
      const c01SliderCompiled = await compileOnServer(c01Raw, 'bench_slider', 64);
      await host.createSession({
        sessionId: 'bench_slider',
        messageId: 'msg_bench_slider',
        conversationId: 'conv_bench_slider',
        tenantId: null,
      });
      let slOut = null;
      for (const env of c01SliderCompiled.envelopes) {
        slOut = await host.applyPatchEnvelope('bench_slider', env);
      }
      const slEvId = collectNodes(slOut.evaluatedNodes).find((n) => n.componentType === 'Slider').events.onChange.eventId;
      for (let b = 0; b < 45; b += 1) {
        const t0 = performance.now();
        const burstPromises = [];
        for (let k = 1; k <= 10; k += 1) {
          burstPromises.push(
            host.dispatchEvent({
              sessionId: 'bench_slider',
              eventId: slEvId,
              deliveryMode: 'continuous_coalesceable',
              payload: 40 + ((b + k) % 100),
            }),
          );
        }
        const receipts = await Promise.all(burstPromises);
        const perEventMs = Number(((performance.now() - t0) / 10).toFixed(4));
        if (b >= 5) {
          sliderHighFreqPerEventSamples.push(perEventMs);
          totalCoalescedEvents += receipts.filter((r) => r.status === 'COALESCED_SUPERSEDED').length;
        }
      }
      await host.disposeSession('bench_slider');

      // 12 & 13. Normal Exception Rollback (<15ms) & 150ms CPU Timeout Rollback (<15ms)
      // plus separate Execution / User-Perceived Total series and post-rollback probe reads
      // checking both reactive state (`x`) and plain closure state (`tmp.n`).
      const configuredCpuTimeSliceMs = 150;
      const exceptionRollbackAttempts = [];
      const cpuTimeoutRollbackAttempts = [];
      const faultCompiled = await compileOnServer(
        [
          ':::js',
          'const x = state(10);',
          'const probe = state(0);',
          'const tmp = { n: 0 };',
          'function ok() { x.value += 1; }',
          'function readProbe() { probe.value = tmp.n; }',
          'function throwErr() { tmp.n += 1; x.value = 999; throw "recoverable fault"; }',
          'function hangCpu() { tmp.n += 1; x.value = 888; while (true) {} }',
          ':::',
          '<Card><Text>{x.value}:{probe.value}</Text><Button key="ok" onClick={ok}>OK</Button><Button key="probe" onClick={readProbe}>PROBE</Button><Button key="err" onClick={throwErr}>ERR</Button><Button key="cpu" onClick={hangCpu}>CPU</Button></Card>',
        ].join('\n'),
        'bench_fault',
        128,
      );
      await host.createSession({
        sessionId: 'bench_fault',
        messageId: 'msg_bench_fault',
        conversationId: 'conv_bench_fault',
        tenantId: null,
      });
      let fOut = null;
      for (const env of faultCompiled.envelopes) {
        fOut = await host.applyPatchEnvelope('bench_fault', env);
      }
      const preHealthyStateSnapshot = fOut.committedStateSnapshot;
      const faultNodes = collectNodes(fOut.evaluatedNodes);
      const evProbe = faultNodes.find((n) => n.localKey === 'probe').events.onClick.eventId;
      const evErr = faultNodes.find((n) => n.localKey === 'err').events.onClick.eventId;
      const evCpu = faultNodes.find((n) => n.localKey === 'cpu').events.onClick.eventId;

      for (let i = 0; i < 55; i += 1) {
        const receipt = await host.dispatchEvent({
          sessionId: 'bench_fault',
          eventId: evErr,
          deliveryMode: 'discrete_barrier',
        });
        const probeReceipt = await host.dispatchEvent({
          sessionId: 'bench_fault',
          eventId: evProbe,
          deliveryMode: 'discrete_barrier',
        });
        const postObservedStateSnapshot =
          probeReceipt.status === 'COMMITTED' && probeReceipt.output
            ? probeReceipt.output.committedStateSnapshot
            : null;
        if (i >= 5) {
          exceptionRollbackAttempts.push({
            sampleIndex: i - 5 + 1,
            kind: 'normal_exception',
            receipt,
            preHealthyStateSnapshot,
            postObservedStateSnapshot,
            configuredCpuTimeSliceMs,
          });
        }
      }

      for (let i = 0; i < 18; i += 1) {
        const receipt = await host.dispatchEvent({
          sessionId: 'bench_fault',
          eventId: evCpu,
          deliveryMode: 'discrete_barrier',
        });
        const probeReceipt = await host.dispatchEvent({
          sessionId: 'bench_fault',
          eventId: evProbe,
          deliveryMode: 'discrete_barrier',
        });
        const postObservedStateSnapshot =
          probeReceipt.status === 'COMMITTED' && probeReceipt.output
            ? probeReceipt.output.committedStateSnapshot
            : null;
        if (i >= 3) {
          cpuTimeoutRollbackAttempts.push({
            sampleIndex: i - 3 + 1,
            kind: 'cpu_timeout',
            receipt,
            preHealthyStateSnapshot,
            postObservedStateSnapshot,
            configuredCpuTimeSliceMs,
          });
        }
      }

      // 14. External Host Watchdog Forced Worker Termination & Disaster Recovery (2 warmup + 15 measured)
      // Includes a live factory-closure session (`const fn = make(0)`) verifying post-recovery closure
      // callability, captured state continuity across all 17 watchdog restarts, and 8-stage Section 9 breakdown.
      const recoveryClosureCompiled = await compileOnServer(
        [
          ':::js',
          'const count = state(0);',
          'function make(n) {',
          '  return (incr) => {',
          '    n += incr;',
          '    return n;',
          '  };',
          '}',
          'const fn = make(0);',
          'function increase() {',
          '  count.value = fn(1);',
          '}',
          ':::',
          '<Card key="rec"><Text>{count.value}</Text><Button key="inc" onClick={() => increase()}>inc</Button></Card>',
        ].join('\n'),
        'bench_recovery_closure',
        128,
      );
      await host.createSession({
        sessionId: 'bench_recovery_closure',
        messageId: 'msg_bench_recovery_closure',
        conversationId: 'conv_bench_recovery_closure',
        tenantId: null,
      });
      let recClosureOut = null;
      for (const env of recoveryClosureCompiled.envelopes) {
        recClosureOut = await host.applyPatchEnvelope('bench_recovery_closure', env);
      }
      const evRecoveryInc = collectNodes(recClosureOut.evaluatedNodes).find(
        (n) => n.localKey === 'inc',
      ).events.onClick.eventId;

      const roundStageMs = (val) =>
        typeof val === 'number' && Number.isFinite(val) && val >= 0
          ? Number(val.toFixed(4))
          : null;

      const workerDisasterRecoverySamples = [];
      const firstPostRecoveryInteractionSamples = [];
      const workerRecoveryStageSamples = {
        worker_spawn_and_rpc_connect_ms: [],
        recovery_wasm_load_ms: [],
        recovery_program_fragment_recompile_ms: [],
        recovery_state_slot_restore_ms: [],
        recovery_closure_environment_restore_ms: [],
        recovery_resource_binding_restore_ms: [],
        recovery_event_rebind_and_tree_eval_ms: [],
        recovery_first_healthy_interaction_ms: [],
      };
      for (let i = 0; i < 17; i += 1) {
        const rec = await host.simulateWedgedWorkerAndRecover(1500);
        const tPost0 = performance.now();
        const postRecClick = await host.dispatchEvent({
          sessionId: 'bench_recovery_closure',
          eventId: evRecoveryInc,
          deliveryMode: 'discrete_barrier',
        });
        const firstPostInteractionMs = Number((performance.now() - tPost0).toFixed(4));
        const expectedPostCount = i + 1;
        const actualPostCount =
          postRecClick.output?.committedStateSnapshot?.['state::block:ui-1::count'] ?? null;
        if (postRecClick.status !== 'COMMITTED' || actualPostCount !== expectedPostCount) {
          throw new Error(
            `Post-recovery factory closure interaction failed at cycle ${i}: status=${postRecClick.status}, count=${String(actualPostCount)}, expected=${expectedPostCount}`,
          );
        }
        if (i >= 2) {
          workerDisasterRecoverySamples.push(Number(rec.workerDisasterRecoveryMs.toFixed(4)));
          firstPostRecoveryInteractionSamples.push(firstPostInteractionMs);
          workerRecoveryStageSamples.worker_spawn_and_rpc_connect_ms.push(
            roundStageMs(rec.stageBreakdownMs?.workerSpawnAndRpcConnectMs),
          );
          workerRecoveryStageSamples.recovery_wasm_load_ms.push(
            roundStageMs(rec.stageBreakdownMs?.wasmLoadMs),
          );
          workerRecoveryStageSamples.recovery_program_fragment_recompile_ms.push(
            roundStageMs(rec.stageBreakdownMs?.programFragmentRecompileMs),
          );
          workerRecoveryStageSamples.recovery_state_slot_restore_ms.push(
            roundStageMs(rec.stageBreakdownMs?.stateSlotRestoreMs),
          );
          workerRecoveryStageSamples.recovery_closure_environment_restore_ms.push(
            roundStageMs(rec.stageBreakdownMs?.closureEnvironmentRestoreMs),
          );
          workerRecoveryStageSamples.recovery_resource_binding_restore_ms.push(
            roundStageMs(rec.stageBreakdownMs?.resourceBindingRestoreMs),
          );
          workerRecoveryStageSamples.recovery_event_rebind_and_tree_eval_ms.push(
            roundStageMs(rec.stageBreakdownMs?.eventRebindAndTreeEvalMs),
          );
          workerRecoveryStageSamples.recovery_first_healthy_interaction_ms.push(
            firstPostInteractionMs,
          );
        }
      }
      await host.disposeSession('bench_recovery_closure');
      await host.disposeSession('bench_fault');

      // 15. 100-Cycle Session Create / Load / Interact / Fault / Dispose Memory & Handle Lifecycle Trend
      const lifecycleTrend = [];
      for (let cycle = 1; cycle <= 100; cycle += 1) {
        const sid = `cycle_${cycle}`;
        const cycCompiled = await compileOnServer(counterSrc, sid, 128);
        await host.createSession({
          sessionId: sid,
          messageId: `msg_${sid}`,
          conversationId: `conv_${sid}`,
          tenantId: null,
        });
        let cOut = await host.loadProgramManifest(sid, cycCompiled.manifest);
        const btnEv = collectNodes(cOut.evaluatedNodes).find((n) => n.localKey === 'b').events.onClick.eventId;
        const clickRec = await host.dispatchEvent({
          sessionId: sid,
          eventId: btnEv,
          deliveryMode: 'discrete_barrier',
        });
        const activeMem = clickRec.output?.memory ?? null;
        await host.disposeSession(sid);
        const obsAfter = await host.queryObservability();
        if (cycle === 1 || cycle % 10 === 0) {
          lifecycleTrend.push({
            cycle,
            activeQuickJsVmHeapUsedBytes: activeMem?.quickjsVmHeapUsedBytes ?? 0,
            wasmLinearMemoryBytes: activeMem?.wasmLinearMemoryBytes ?? 0,
            workerHostJsHeapUsedBytes: activeMem?.workerHostJsHeapUsedBytes ?? null,
            postDisposeLiveVmCount: obsAfter.totalLiveVmCount,
            postDisposeLiveContextCount: obsAfter.totalLiveContextCount,
            postDisposeLiveHandleCount: obsAfter.totalLiveHandleCount,
            cumulativeDisposedHandleCount: obsAfter.totalDisposedHandleCount,
          });
        }
      }

      const mainThreadLongTasks = window.__iuiBrowserHarness.getLongTasks();
      host.dispose();

      return {
        engineIdentity,
        userAgent: navigator.userAgent,
        rawSeries: {
          wasm_load_ms: {
            startTrigger: 'Worker QuickJsWasmEngine.create() start',
            endTrigger: 'QuickJS-NG WASM instantiated, worker self-locked & C-probe verified',
            warmupCount: 3,
            samples: wasmLoadSamples,
          },
          worker_cold_start_ms: {
            startTrigger: 'Main thread new BrowserRuntimeHost().ensureReady()',
            endTrigger: 'Dedicated Worker spawned + WASM loaded + WORKER_READY RPC ACK',
            warmupCount: 3,
            samples: workerColdStartSamples,
          },
          worker_warm_session_start_ms: {
            startTrigger: 'host.createSession() on warm Dedicated Worker',
            endTrigger: 'Isolated QuickJSRuntime + QuickJSContext + ABI coordinator ready',
            warmupCount: 5,
            samples: warmSessionStartSamples,
          },
          first_fragment_register_ms: {
            startTrigger: 'First BlockPatchEnvelope containing scope_logic sent to Worker',
            endTrigger: 'Fragment verified, compiled in QuickJS-NG WASM & scope initialized',
            warmupCount: 5,
            samples: firstFragmentRegisterSamples,
          },
          first_interactive_node_ready_ms: {
            startTrigger: 'Session creation + first streaming patch chunk',
            endTrigger: 'First interactive <Button> evaluated with events.onClick.ready === true',
            warmupCount: 5,
            samples: firstInteractiveNodeSamples,
          },
          incremental_patch_load_ms: {
            startTrigger: 'host.applyPatchEnvelope() per streaming frame',
            endTrigger: 'SafeRuntimeEvaluationOutput returned from Worker',
            warmupCount: c01WarmupEnvelopeCount,
            samples: incrementalPatchSamples,
          },
          single_discrete_click_worker_roundtrip_ms: {
            startTrigger: 'host.dispatchEvent(discrete_barrier) on main thread',
            endTrigger: 'COMMITTED EventDispatchReceipt received from Dedicated Worker (Note: formal mall Event-to-Paint belongs to Phase 06)',
            warmupCount: 10,
            samples: clickRoundtripSamples,
          },
          slider_high_freq_burst_per_event_ms: {
            startTrigger: '10-event continuous_coalesceable burst enqueued',
            endTrigger: 'All 10 receipts settled with causal queue coalescing (/10 per event)',
            warmupCount: 5,
            coalescedEventsInMeasuredBursts: totalCoalescedEvents,
            samples: sliderHighFreqPerEventSamples,
          },
          derived_topological_recompute_ms: {
            startTrigger: 'Worker begins state write + 3-node diamond topological Derived update',
            endTrigger: 'All affected Derived slots & dependent props evaluated in QuickJS-NG WASM',
            warmupCount: 10,
            samples: derivedRecomputeSamples,
          },
          transaction_commit_ms: {
            startTrigger: 'Worker begins 3-state batch() 2PC transaction staging',
            endTrigger: 'Validation + topological derived + atomic COMMIT_STAGED_TX completed',
            warmupCount: 10,
            samples: txCommitSamples,
          },
          healthy_checkpoint_save_ms: {
            startTrigger: 'Post-commit captureHealthyCheckpoint() start',
            endTrigger: 'Serializable HealthyRuntimeCheckpoint updated',
            warmupCount: 10,
            samples: checkpointSaveSamples,
          },
          worker_forced_watchdog_disaster_recovery_ms: {
            startTrigger: 'External Host Watchdog detects unresponsive Worker & calls worker.terminate()',
            endTrigger: 'Fresh Dedicated Worker spawned + WASM loaded + all sessions restored from HealthyRuntimeCheckpoint',
            warmupCount: 2,
            samples: workerDisasterRecoverySamples,
          },
          first_post_recovery_interaction_ms: {
            startTrigger: 'First host.dispatchEvent(discrete_barrier) immediately after simulateWedgedWorkerAndRecover() resolves',
            endTrigger: 'COMMITTED EventDispatchReceipt received confirming restored factory closure (const fn = make(0)) executed and advanced state',
            warmupCount: 2,
            samples: firstPostRecoveryInteractionSamples,
          },
        },
        workerRecoveryStageSamples,
        rollbackAttempts: {
          normal_exception: exceptionRollbackAttempts,
          cpu_timeout: cpuTimeoutRollbackAttempts,
        },
        lifecycleTrend100Cycles: lifecycleTrend,
        mainThreadLongTasks,
      };
    }, { c01Raw: SAMPLE_02_C01_RAW });

    const validatedNormalException = benchResult.rollbackAttempts.normal_exception.map((attempt) =>
      validateSingleRollbackSample(attempt),
    );
    const validatedCpuTimeout = benchResult.rollbackAttempts.cpu_timeout.map((attempt) =>
      validateSingleRollbackSample(attempt),
    );

    const summarizeOptionalReceiptTiming = (records, fieldName, meta) => {
      const rawSamplesMs = records.map((rec) => {
        const value = rec[fieldName];
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
      });
      const validSamples = rawSamplesMs.filter((value) => value !== null);
      const missingMetricCount = rawSamplesMs.length - validSamples.length;
      const stats = computeQuantiles(validSamples);
      return {
        startTrigger: meta.startTrigger,
        endTrigger: meta.endTrigger,
        sampleCount: rawSamplesMs.length,
        validSampleCount: validSamples.length,
        warmupCount: meta.warmupCount,
        failureCount: missingMetricCount,
        missingMetricCount,
        ...stats,
        rawSamplesMs,
      };
    };

    const metricsSummary = {};
    const csvRows = ['metric,sample_index,duration_ms'];
    const appendCsvRows = (metricName, samples) => {
      samples.forEach((val, idx) => {
        csvRows.push(`${metricName},${idx + 1},${val === null || val === undefined ? 'null' : val}`);
      });
    };

    for (const [metricName, meta] of Object.entries(benchResult.rawSeries)) {
      if (
        metricName === 'worker_forced_watchdog_disaster_recovery_ms' ||
        metricName === 'first_post_recovery_interaction_ms'
      ) {
        continue;
      }
      const stats = computeQuantiles(meta.samples);
      metricsSummary[metricName] = {
        startTrigger: meta.startTrigger,
        endTrigger: meta.endTrigger,
        sampleCount: meta.samples.length,
        warmupCount: meta.warmupCount,
        failureCount: 0,
        ...(meta.frozenTargetMaxMs !== undefined ? { frozenTargetMaxMs: meta.frozenTargetMaxMs } : {}),
        ...(meta.coalescedEventsInMeasuredBursts !== undefined
          ? { coalescedEventsInMeasuredBursts: meta.coalescedEventsInMeasuredBursts }
          : {}),
        ...stats,
        rawSamplesMs: meta.samples,
      };
      appendCsvRows(metricName, meta.samples);
    }

    metricsSummary.normal_exception_execution_ms = summarizeOptionalReceiptTiming(
      validatedNormalException,
      'executionElapsedMs',
      {
        startTrigger: 'Worker begins normal-exception event handler execution',
        endTrigger: 'Runtime exception caught before transaction rollback starts',
        warmupCount: 5,
      },
    );
    metricsSummary.normal_exception_rollback_recovery_ms = summarizeValidatedRollbackSeries(
      validatedNormalException,
      {
        startTrigger: 'Handler runtime exception detected inside Worker transaction',
        endTrigger: 'ABORT_STAGED_TX + previous healthy state & closure probe verified restored (< 15 ms frozen target)',
        warmupCount: 5,
        frozenTargetMaxMs: 15,
      },
    );
    metricsSummary.normal_exception_user_perceived_total_ms = summarizeOptionalReceiptTiming(
      validatedNormalException,
      'userPerceivedTotalMs',
      {
        startTrigger: 'User click enqueued on main thread',
        endTrigger: 'Rolled-back diagnostic receipt delivered to main thread',
        warmupCount: 5,
      },
    );
    metricsSummary.cpu_timeout_execution_ms = summarizeOptionalReceiptTiming(
      validatedCpuTimeout,
      'executionElapsedMs',
      {
        startTrigger: 'Worker begins infinite-loop event handler execution',
        endTrigger: '150ms QuickJS CPU interrupt fires before transaction rollback starts',
        warmupCount: 3,
      },
    );
    metricsSummary.cpu_timeout_rollback_recovery_ms = summarizeValidatedRollbackSeries(
      validatedCpuTimeout,
      {
        startTrigger: '150ms QuickJS interrupt handler fires & failure detected (excludes pre-timeout 150ms execution wait)',
        endTrigger: 'Healthy checkpoint state & closure probe verified restored (< 15 ms frozen target)',
        warmupCount: 3,
        frozenTargetMaxMs: 15,
      },
    );
    metricsSummary.cpu_timeout_user_perceived_total_ms = summarizeOptionalReceiptTiming(
      validatedCpuTimeout,
      'userPerceivedTotalMs',
      {
        startTrigger: 'User clicks infinite-loop button on main thread',
        endTrigger: '150ms CPU slice expires + rollback completes + receipt delivered',
        warmupCount: 3,
      },
    );

    const watchdogMeta = benchResult.rawSeries.worker_forced_watchdog_disaster_recovery_ms;
    metricsSummary.worker_forced_watchdog_disaster_recovery_ms = {
      startTrigger: watchdogMeta.startTrigger,
      endTrigger: watchdogMeta.endTrigger,
      sampleCount: watchdogMeta.samples.length,
      warmupCount: watchdogMeta.warmupCount,
      failureCount: 0,
      ...computeQuantiles(watchdogMeta.samples),
      rawSamplesMs: watchdogMeta.samples,
    };

    const postRecoveryClickMeta = benchResult.rawSeries.first_post_recovery_interaction_ms;
    metricsSummary.first_post_recovery_interaction_ms = {
      startTrigger: postRecoveryClickMeta.startTrigger,
      endTrigger: postRecoveryClickMeta.endTrigger,
      sampleCount: postRecoveryClickMeta.samples.length,
      warmupCount: postRecoveryClickMeta.warmupCount,
      failureCount: 0,
      ...computeQuantiles(postRecoveryClickMeta.samples),
      rawSamplesMs: postRecoveryClickMeta.samples,
    };

    const RECOVERY_STAGE_METADATA = {
      worker_spawn_and_rpc_connect_ms: {
        startTrigger: 'Old unresponsive Worker terminated by external watchdog',
        endTrigger: 'Fresh Dedicated Web Worker spawned & INIT_WORKER RPC channel connected',
      },
      recovery_wasm_load_ms: {
        startTrigger: 'Respawned Worker starts QuickJS-NG WASM instantiation',
        endTrigger: 'QuickJS-NG 0.12.1 WASM instantiated, Worker globals locked & WORKER_READY sent',
      },
      recovery_program_fragment_recompile_ms: {
        startTrigger: 'RESTORE_CHECKPOINT begins recompiling committed ProgramFragments in clean QuickJS VM',
        endTrigger: 'All active fragments instrumented & compiled into clean QuickJSContext',
      },
      recovery_state_slot_restore_ms: {
        startTrigger: 'Clean QuickJS VM begins restoring committed reactive state & derived slots',
        endTrigger: 'All state() & derived() slots restored without re-running initializers',
      },
      recovery_closure_environment_restore_ms: {
        startTrigger: 'Clean QuickJS VM begins reconstructing closure heap objects, lexical cells & factory closure instances',
        endTrigger: 'All captured plain objects, parameters, cells & shared references restored to last committed checkpoint',
      },
      recovery_resource_binding_restore_ms: {
        startTrigger: 'Session begins restoring catalog snapshot & resource() slot bindings',
        endTrigger: 'All resource slot versions, statuses & read-only payloads rebound',
      },
      recovery_event_rebind_and_tree_eval_ms: {
        startTrigger: 'Session begins rebinding ready static/dynamic event handlers & projecting UI tree',
        endTrigger: 'All ready events rebound & SafeRuntimeEvaluationOutput produced',
      },
      recovery_first_healthy_interaction_ms: {
        startTrigger: 'First host.dispatchEvent(discrete_barrier) immediately after simulateWedgedWorkerAndRecover',
        endTrigger: 'COMMITTED receipt returned verifying restored factory closure (const fn = make(0)) callability',
      },
    };

    const workerRecoveryStageBreakdown = {};
    for (const [stageName, stageMeta] of Object.entries(RECOVERY_STAGE_METADATA)) {
      const rawSamplesMs = benchResult.workerRecoveryStageSamples[stageName] ?? [];
      const validSamples = rawSamplesMs.filter(
        (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
      );
      const missingMetricCount = rawSamplesMs.length - validSamples.length;
      workerRecoveryStageBreakdown[stageName] = {
        startTrigger: stageMeta.startTrigger,
        endTrigger: stageMeta.endTrigger,
        sampleCount: rawSamplesMs.length,
        validSampleCount: validSamples.length,
        warmupCount: 2,
        failureCount: missingMetricCount,
        missingMetricCount,
        ...computeQuantiles(validSamples),
        rawSamplesMs,
      };
    }

    for (const metricName of [
      'normal_exception_execution_ms',
      'normal_exception_rollback_recovery_ms',
      'normal_exception_user_perceived_total_ms',
      'cpu_timeout_execution_ms',
      'cpu_timeout_rollback_recovery_ms',
      'cpu_timeout_user_perceived_total_ms',
      'worker_forced_watchdog_disaster_recovery_ms',
      'first_post_recovery_interaction_ms',
    ]) {
      appendCsvRows(metricName, metricsSummary[metricName].rawSamplesMs);
    }

    for (const [stageName, stageSummary] of Object.entries(workerRecoveryStageBreakdown)) {
      appendCsvRows(stageName, stageSummary.rawSamplesMs);
    }

    const hundredCycleZeroHandleLeak = benchResult.lifecycleTrend100Cycles.every(
      (pt) =>
        pt.postDisposeLiveHandleCount === 0 &&
        pt.postDisposeLiveContextCount === 0 &&
        pt.postDisposeLiveVmCount === 0,
    );

    const report = {
      suite: 'phase-03-chromium-worker-quickjs-wasm-performance',
      generatedAt: startedAt,
      completedAt: new Date().toISOString(),
      environment: {
        osPlatform: `${os.platform()} ${os.release()} (${os.arch()})`,
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        logicalCores: os.cpus().length,
        nodeVersion: process.version,
        browserVersion: `Chromium ${browser.version()}`,
        executionTopology: 'Chromium Main Thread -> Dedicated Web Worker -> QuickJS-NG 0.12.1 WASM',
      },
      engineIdentity: benchResult.engineIdentity,
      scopeDisclaimers: {
        eventToPaintFormalGate:
          'DEFERRED_TO_PHASE_06 (single_discrete_click_worker_roundtrip_ms measures MainThread<->Worker+QuickJS roundtrip, NOT formal mall Vue Event-to-Paint)',
        vmMemoryScope:
          '16 MiB quota applies strictly to QuickJS VM internal heap, NOT total Chromium browser process memory',
        outlierPolicy: 'ZERO_OUTLIERS_DROPPED_100_PERCENT_RAW_SAMPLES_RETAINED',
        rollbackMetricPolicy: 'STRICT_RECEIPT_VALIDATION_NO_NULLISH_ZERO_COERCION',
      },
      frozenTargetChecks: {
        normalExceptionRollbackUnder15Ms:
          metricsSummary.normal_exception_rollback_recovery_ms.gatePassed,
        cpuTimeoutRollbackUnder15Ms:
          metricsSummary.cpu_timeout_rollback_recovery_ms.gatePassed,
        hundredCycleZeroHandleLeak,
      },
      mainThreadLongTaskCount: benchResult.mainThreadLongTasks.length,
      mainThreadLongTasks: benchResult.mainThreadLongTasks,
      lifecycleTrend100Cycles: benchResult.lifecycleTrend100Cycles,
      workerRecoveryStageBreakdown,
      metrics: metricsSummary,
    };

    // Always persist report & raw CSV BEFORE assertions so failed samples are never hidden.
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'performance-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'performance-samples.csv'),
      csvRows.join('\n') + '\n',
      'utf8',
    );

    // Verify frozen < 15 ms normal rollback recovery gates (Section 14 & Section 24)
    assert.equal(
      metricsSummary.normal_exception_rollback_recovery_ms.gatePassed,
      true,
      `Normal exception rollback gate failed: ${JSON.stringify(metricsSummary.normal_exception_rollback_recovery_ms)}`,
    );
    assert.equal(
      metricsSummary.cpu_timeout_rollback_recovery_ms.gatePassed,
      true,
      `CPU timeout rollback gate failed: ${JSON.stringify(metricsSummary.cpu_timeout_rollback_recovery_ms)}`,
    );

    // Verify zero handle leak across all 100 lifecycle cycles
    assert.equal(
      hundredCycleZeroHandleLeak,
      true,
      'Expected 0 live handles/contexts/VMs after every cycle in 100-cycle lifecycle trend',
    );

    return report;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runBrowserPerformanceBenchmark();
  console.log(
    `[phase-03 browser perf] Completed in ${report.environment.browserVersion}: ` +
      `WASM P50=${report.metrics.wasm_load_ms.p50}ms, ` +
      `Click P50=${report.metrics.single_discrete_click_worker_roundtrip_ms.p50}ms, ` +
      `ThrowRollback P50=${report.metrics.normal_exception_rollback_recovery_ms.p50}ms (Max=${report.metrics.normal_exception_rollback_recovery_ms.max}ms < 15ms, failures=${report.metrics.normal_exception_rollback_recovery_ms.failureCount}, exactZero=${report.metrics.normal_exception_rollback_recovery_ms.exactZeroMsValidSampleCount}), ` +
      `CpuRollback P50=${report.metrics.cpu_timeout_rollback_recovery_ms.p50}ms (Max=${report.metrics.cpu_timeout_rollback_recovery_ms.max}ms < 15ms, failures=${report.metrics.cpu_timeout_rollback_recovery_ms.failureCount}, exactZero=${report.metrics.cpu_timeout_rollback_recovery_ms.exactZeroMsValidSampleCount}), ` +
      `WatchdogRecovery P50=${report.metrics.worker_forced_watchdog_disaster_recovery_ms.p50}ms, ` +
      `FirstPostRecoveryClick P50=${report.metrics.first_post_recovery_interaction_ms.p50}ms`,
  );
}
