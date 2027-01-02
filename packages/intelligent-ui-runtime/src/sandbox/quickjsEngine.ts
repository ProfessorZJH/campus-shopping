/**
 * Phase 03 Verifiable QuickJS-NG WASM Engine & Isolated Session VM (`quickjsEngine.ts`).
 *
 * Wraps `@jitl/quickjs-ng-wasmfile-release-sync@0.32.0` (`quickjs-ng v0.12.1`) and
 * `quickjs-emscripten-core@0.32.0` with:
 * - Verifiable WASM binary identity (`\0asm` magic header, byte length, local delivery mode)
 * - Post-boot Worker global network/storage self-lock
 * - Real VM-level quotas (`runtime.setMemoryLimit`, `runtime.setMaxStackSize`, `runtime.setInterruptHandler`,
 *   `runtime.removeModuleLoader`)
 * - Strict `HandleScope` (`try / finally`) deterministic handle disposal on every normal and error path
 * - Explicit 4-tier memory reporting (`quickjsVmHeapUsedBytes` vs `wasmLinearMemoryBytes` vs `workerHostJsHeapUsedBytes`)
 */

import RELEASE_SYNC_IMPORT from '@jitl/quickjs-ng-wasmfile-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSSyncVariant,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';

import { instrumentFragmentForTransactionalClosures } from '../abi/closureCellInstrumenter.js';
import { QUICKJS_ABI_BOOTSTRAP_JS } from '../abi/quickjsAbiBootstrap.js';
import type { RuntimeErrorCategory, RuntimeErrorCode } from '../diagnostics/runtimeDiagnostics.js';
import {
  DEFAULT_BOUNDARY_LIMITS,
  DEFAULT_RUNTIME_QUOTAS,
  SAFE_WASM_SHADOW_STACK_BYTES,
  normalizeBoundaryLimits,
  normalizeRuntimeQuotas,
  type RuntimeBoundaryLimits,
  type RuntimeQuotaConfig,
} from '../limits/quotasAndLimits.js';
import type {
  QuickJsEngineIdentity,
  RuntimeMemoryBreakdown,
} from '../protocol/runtimeProtocol.js';
import { QuickJsLifecycleRegistry, withHandleScope } from './handleTracker.js';
import { lockDownWorkerGlobals, type WorkerLockdownReport } from './workerSelfLock.js';

export interface SandboxMutationFlags {
  readonly disableCpuInterrupt?: boolean;
  readonly skipHandleDisposal?: boolean;
  readonly allowDerivedWrite?: boolean;
  readonly partialRollback?: boolean;
  readonly reinitOnEveryPatch?: boolean;
  readonly respondFirstClickOnly?: boolean;
  readonly counterAlwaysInitial?: boolean;
  readonly shareStateAcrossMessages?: boolean;
  readonly permanentTombstoneOnTimeout?: boolean;
  readonly staleResourceOverwritesNew?: boolean;
  readonly allowRevokedEventExecution?: boolean;
  readonly skipDynamicPropValidation?: boolean;
  readonly bypassAbiCompatibilityCheck?: boolean;
  readonly executeBeforeDependenciesReady?: boolean;
  readonly rebuildRuntimeOnEof?: boolean;
  // Phase 03 R1 Independent Review Closure Anti-Cheat Mutants (R1-MUT-01 .. R1-MUT-10)
  readonly r1RollbackStateOnlyKeepPlainClosure?: boolean;
  readonly r1RollbackTopLevelPlainObjectOnly?: boolean;
  readonly r1IgnoreNestedArrayClosureRollback?: boolean;
  readonly r1ReuseContaminatedLexicalCellAfterThrow?: boolean;
  readonly r1KeepContaminatedClosureOnCpuTimeout?: boolean;
  readonly r1WorkerClearDisposedOnRestart?: boolean;
  readonly r1HostSkipDisposedSessionCheck?: boolean;
  readonly r1AcceptResourceAfterDispose?: boolean;
  readonly r1IgnoreTenantIdOnRestore?: boolean;
  readonly r1IgnoreInstanceIdOnRestore?: boolean;
  // Phase 03 R2 Independent Review Closure Anti-Cheat Mutants (R2-MUT-01 .. R2-MUT-15)
  readonly r2IgnoreCapturedNumericParam?: boolean;
  readonly r2IgnoreCapturedObjectParam?: boolean;
  readonly r2HandleLetOnlySkipParam?: boolean;
  readonly r2KeepFactoryClosureIncrementOnRollback?: boolean;
  readonly r2RestoreClosureFnAsUndefined?: boolean;
  readonly r2RestoreClosureFnAsNoop?: boolean;
  readonly r2RestoreClosureFnResetCapturedData?: boolean;
  readonly r2SkipEventRebindOnRestore?: boolean;
  readonly r2MergeDistinctFactoryInstancesOnRestore?: boolean;
  readonly r2SplitSharedClosureObjectOnRestore?: boolean;
  readonly r2ReplayLastCommittedEventOnRestore?: boolean;
  readonly r2LeakDraftIntentsOnRollback?: boolean;
  readonly r2PrematureReadyBeforeDependenciesOnRestore?: boolean;
  readonly r2ReexecInitClearsClosureState?: boolean;
}

export interface LoadQuickJsEngineOptions {
  readonly wasmBinary?: ArrayBuffer;
  readonly wasmUrl?: string;
  readonly applyWorkerGlobalLockdown?: boolean;
  readonly mutationFlags?: SandboxMutationFlags;
}

export interface ClassifiedVmFailure {
  readonly errorCode: RuntimeErrorCode;
  readonly category: RuntimeErrorCategory;
  readonly message: string;
  readonly requiresVmRebuild: boolean;
  readonly wasCpuInterrupt: boolean;
  readonly wasMemoryLimit: boolean;
  readonly wasStackOverflow: boolean;
}

function verifyWasmMagicBytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 8) return false;
  const u8 = new Uint8Array(buf, 0, 4);
  return u8[0] === 0x00 && u8[1] === 0x61 && u8[2] === 0x73 && u8[3] === 0x6d;
}

function rejectUntrustedWasmUrl(wasmUrl: string): void {
  const trimmed = wasmUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    // Allow ONLY local loopback or same-origin URLs in browser Worker; forbid third-party CDNs!
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid WASM URL: "${trimmed}"`);
    }
    const loc = (globalThis as { location?: { origin?: string; hostname?: string } }).location;
    const isSameOrigin = Boolean(loc?.origin && parsed.origin === loc.origin);
    const isLoopback =
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]';
    if (!isSameOrigin && !isLoopback) {
      throw new Error(
        `Untrusted remote WASM URL rejected ("${parsed.origin}"): WASM must be bundled locally or delivered from trusted same-origin`,
      );
    }
  }
}

export function classifyQuickJsFailure(
  rawMessage: string,
  interruptedFlag: boolean,
  memoryLimitFlag = false,
): ClassifiedVmFailure {
  const msg = rawMessage || 'QuickJS execution failed';
  if (memoryLimitFlag || /out of memory|memory limit/i.test(msg)) {
    return {
      errorCode: 'IUI-RT-MEM-009',
      category: 'MEMORY_LIMIT_EXCEEDED',
      message: `QuickJS VM heap limit exceeded: ${msg}`,
      requiresVmRebuild: true,
      wasCpuInterrupt: false,
      wasMemoryLimit: true,
      wasStackOverflow: false,
    };
  }
  if (interruptedFlag || /\binterrupted\b/i.test(msg)) {
    return {
      errorCode: 'IUI-RT-CPU-008',
      category: 'CPU_TIMEOUT',
      message: `CPU execution slice exceeded: ${msg}`,
      requiresVmRebuild: false,
      wasCpuInterrupt: true,
      wasMemoryLimit: false,
      wasStackOverflow: false,
    };
  }
  if (/stack overflow|maximum call stack/i.test(msg)) {
    return {
      errorCode: 'IUI-RT-STACK-010',
      category: 'STACK_LIMIT_EXCEEDED',
      message: `QuickJS call stack quota exceeded: ${msg}`,
      requiresVmRebuild: false,
      wasCpuInterrupt: false,
      wasMemoryLimit: false,
      wasStackOverflow: true,
    };
  }

  const tagMatch = /\[(IUI-RT-[A-Z]+-\d{3})\]/.exec(msg);
  if (tagMatch) {
    const code = tagMatch[1] as RuntimeErrorCode;
    const categoryMap: Record<RuntimeErrorCode, RuntimeErrorCategory> = {
      'IUI-RT-ABI-001': 'ABI_INCOMPATIBLE',
      'IUI-RT-FRAG-002': 'FRAGMENT_CONFLICT',
      'IUI-RT-DEP-003': 'DEPENDENCY_NOT_READY',
      'IUI-RT-EXEC-004': 'PROGRAM_EXECUTION_ERROR',
      'IUI-RT-VAL-005': 'DYNAMIC_PROP_INVALID',
      'IUI-RT-BARRIER-006': 'READONLY_BARRIER_VIOLATION',
      'IUI-RT-TX-007': 'EVENT_TRANSACTION_FAILURE',
      'IUI-RT-CPU-008': 'CPU_TIMEOUT',
      'IUI-RT-MEM-009': 'MEMORY_LIMIT_EXCEEDED',
      'IUI-RT-STACK-010': 'STACK_LIMIT_EXCEEDED',
      'IUI-RT-RES-011': 'RESOURCE_INVALID',
      'IUI-RT-WORKER-012': 'WORKER_LIFECYCLE_ERROR',
      'IUI-RT-BOUNDARY-013': 'BOUNDARY_VALIDATION_ERROR',
    };
    return {
      errorCode: code,
      category: categoryMap[code] ?? 'PROGRAM_EXECUTION_ERROR',
      message: msg,
      requiresVmRebuild: false,
      wasCpuInterrupt: false,
      wasMemoryLimit: false,
      wasStackOverflow: false,
    };
  }

  return {
    errorCode: 'IUI-RT-EXEC-004',
    category: 'PROGRAM_EXECUTION_ERROR',
    message: msg,
    requiresVmRebuild: false,
    wasCpuInterrupt: false,
    wasMemoryLimit: false,
    wasStackOverflow: false,
  };
}

const WASM_PAGE_BYTES = 65536;
const INITIAL_WASM_LINEAR_MEMORY_BYTES = 16 * 1024 * 1024; // 256 pages (16 MiB)
const HARD_MAX_WASM_LINEAR_MEMORY_BYTES = 48 * 1024 * 1024; // 768 pages (48 MiB Worker cap)
const EMSCRIPTEN_STATIC_AND_STACK_HEADROOM_BYTES = 4 * 1024 * 1024; // 4 MiB static data + shadow stack

export class QuickJsWasmEngine {
  readonly wasmModule: QuickJSWASMModule;
  readonly wasmMemory: WebAssembly.Memory;
  readonly engineIdentity: QuickJsEngineIdentity;
  readonly wasmLoadMs: number;
  readonly lockdownReport: WorkerLockdownReport;
  readonly handleRegistry: QuickJsLifecycleRegistry;
  readonly mutationFlags: SandboxMutationFlags;

  private activeLinearMemoryCeilingBytes = HARD_MAX_WASM_LINEAR_MEMORY_BYTES;

  private constructor(params: {
    wasmModule: QuickJSWASMModule;
    wasmMemory: WebAssembly.Memory;
    engineIdentity: QuickJsEngineIdentity;
    wasmLoadMs: number;
    lockdownReport: WorkerLockdownReport;
    handleRegistry: QuickJsLifecycleRegistry;
    mutationFlags: SandboxMutationFlags;
  }) {
    this.wasmModule = params.wasmModule;
    this.wasmMemory = params.wasmMemory;
    this.engineIdentity = params.engineIdentity;
    this.wasmLoadMs = params.wasmLoadMs;
    this.lockdownReport = params.lockdownReport;
    this.handleRegistry = params.handleRegistry;
    this.mutationFlags = params.mutationFlags;
  }

  static async create(options: LoadQuickJsEngineOptions = {}): Promise<QuickJsWasmEngine> {
    const t0 = performance.now();
    const mutationFlags = options.mutationFlags ?? {};
    let wasmBytes: ArrayBuffer | null = options.wasmBinary ?? null;
    let deliveryMode: QuickJsEngineIdentity['wasmDeliveryMode'] = 'local_preloaded_arraybuffer';

    if (!wasmBytes && options.wasmUrl) {
      rejectUntrustedWasmUrl(options.wasmUrl);
      deliveryMode = 'local_same_origin_url';
      const fetchFn = (globalThis as { fetch?: typeof fetch }).fetch;
      if (typeof fetchFn === 'function') {
        const resp = await fetchFn(options.wasmUrl);
        if (!resp.ok) {
          throw new Error(`Failed to load local QuickJS-NG WASM from "${options.wasmUrl}": HTTP ${resp.status}`);
        }
        wasmBytes = await resp.arrayBuffer();
      }
    }

    if (!wasmBytes) {
      // Node.js local filesystem resolution from pinned `@jitl/quickjs-ng-wasmfile-release-sync` package
      const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
      if (proc?.versions?.node) {
        const [{ createRequire }, fsMod] = await Promise.all([
          import('node:module'),
          import('node:fs'),
        ]);
        const req = createRequire(import.meta.url);
        const wasmFilePath = req.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm');
        const buf = fsMod.readFileSync(wasmFilePath);
        wasmBytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        deliveryMode = 'local_preloaded_arraybuffer';
      }
    }

    if (!wasmBytes) {
      throw new Error(
        'QuickJS-NG WASM binary missing: provide local wasmBinary or trusted local same-origin wasmUrl',
      );
    }

    const magicOk = verifyWasmMagicBytes(wasmBytes);
    if (!magicOk) {
      throw new Error('QuickJS-NG WASM integrity check failed: invalid \\0asm magic bytes');
    }

    const wasmMemory = new WebAssembly.Memory({
      initial: INITIAL_WASM_LINEAR_MEMORY_BYTES / WASM_PAGE_BYTES,
      maximum: HARD_MAX_WASM_LINEAR_MEMORY_BYTES / WASM_PAGE_BYTES,
    });
    let engineRef: QuickJsWasmEngine | null = null;
    const rawGrow = wasmMemory.grow.bind(wasmMemory);
    wasmMemory.grow = (deltaPages: number): number => {
      const ceiling = engineRef
        ? engineRef.activeLinearMemoryCeilingBytes
        : HARD_MAX_WASM_LINEAR_MEMORY_BYTES;
      const nextBytes = wasmMemory.buffer.byteLength + deltaPages * WASM_PAGE_BYTES;
      if (nextBytes > ceiling) {
        throw new RangeError('QuickJS-NG WASM linear memory quota ceiling reached');
      }
      return rawGrow(deltaPages);
    };

    const baseSyncVariant: QuickJSSyncVariant =
      typeof (RELEASE_SYNC_IMPORT as unknown as { default?: QuickJSSyncVariant }).default ===
      'object'
        ? (RELEASE_SYNC_IMPORT as unknown as { default: QuickJSSyncVariant }).default
        : (RELEASE_SYNC_IMPORT as unknown as QuickJSSyncVariant);
    const customizedVariant = newVariant(baseSyncVariant, {
      wasmBinary: wasmBytes,
      wasmMemory,
    });
    const wasmModule = await newQuickJSWASMModuleFromVariant(customizedVariant);
    const wasmLoadMs = Number((performance.now() - t0).toFixed(4));

    // Phase 2: Immediately self-lock Worker global network & storage APIs BEFORE any session runs!
    const lockdownReport =
      options.applyWorkerGlobalLockdown !== false
        ? lockDownWorkerGlobals()
        : Object.freeze({
            applied: false,
            networkLocked: false,
            storageLocked: false,
            lockedProperties: Object.freeze([]),
          });

    const handleRegistry = new QuickJsLifecycleRegistry({
      skipHandleDisposalForMutationTest: Boolean(mutationFlags.skipHandleDisposal),
    });

    // Run a one-time isolated QuickJS-NG WASM verification probe and dispose its VM immediately
    let probeToken = '';
    let cEngineBanner = '';
    const probeRt = wasmModule.newRuntime();
    handleRegistry.recordVmCreated();
    probeRt.setMemoryLimit(DEFAULT_RUNTIME_QUOTAS.vmMemoryLimitBytes);
    probeRt.setMaxStackSize(DEFAULT_RUNTIME_QUOTAS.vmMaxStackSizeBytes);
    probeRt.removeModuleLoader();
    cEngineBanner = probeRt.dumpMemoryUsage().split(/\r?\n/)[0]?.trim() ?? '';
    const probeCtx = probeRt.newContext();
    handleRegistry.recordContextCreated();
    try {
      withHandleScope(handleRegistry, (scope) => {
        const bootRes = probeCtx.evalCode(QUICKJS_ABI_BOOTSTRAP_JS, 'iui-probe-bootstrap.js');
        if (bootRes.error) {
          scope.manage(bootRes.error);
          throw new Error(`QuickJS bootstrap failed: ${String(probeCtx.dump(bootRes.error))}`);
        }
        const factoryFn = scope.manage(bootRes.value);
        const cfgHandle = scope.manage(probeCtx.newString(JSON.stringify(DEFAULT_BOUNDARY_LIMITS)));
        const coordRes = probeCtx.callFunction(factoryFn, probeCtx.undefined, cfgHandle);
        if (coordRes.error) {
          scope.manage(coordRes.error);
          throw new Error(`QuickJS coordinator init failed: ${String(probeCtx.dump(coordRes.error))}`);
        }
        const coordFn = scope.manage(coordRes.value);
        const actHandle = scope.manage(probeCtx.newString('PROBE_IDENTITY'));
        const emptyMeta = scope.manage(probeCtx.newString('{}'));
        const callRes = probeCtx.callFunction(coordFn, probeCtx.undefined, actHandle, emptyMeta);
        if (callRes.error) {
          scope.manage(callRes.error);
          throw new Error(`QuickJS probe failed: ${String(probeCtx.dump(callRes.error))}`);
        }
        const jsonHandle = scope.manage(callRes.value);
        const parsed = JSON.parse(probeCtx.getString(jsonHandle)) as {
          ok: boolean;
          probeToken: string;
          evalBlocked: boolean;
          fnCtorBlocked: boolean;
          objectProtoFrozen: boolean;
          windowUndefined: boolean;
          fetchUndefined: boolean;
        };
        if (
          !parsed.ok ||
          !parsed.evalBlocked ||
          !parsed.fnCtorBlocked ||
          !parsed.objectProtoFrozen ||
          !parsed.windowUndefined ||
          !parsed.fetchUndefined
        ) {
          throw new Error(`QuickJS security self-probe failed: ${JSON.stringify(parsed)}`);
        }
        probeToken = parsed.probeToken;
      });
    } finally {
      handleRegistry.disposeContext(probeCtx);
      handleRegistry.disposeRuntime(probeRt);
    }

    const engineIdentity: QuickJsEngineIdentity = Object.freeze({
      engineFamily: 'quickjs-ng',
      engineVersion: '0.12.1',
      cEngineBanner,
      bindingPackage: '@jitl/quickjs-ng-wasmfile-release-sync',
      bindingVersion: '0.32.0',
      corePackage: 'quickjs-emscripten-core',
      coreVersion: '0.32.0',
      wasmLoaded: true,
      wasmByteLength: wasmBytes.byteLength,
      wasmMagicVerified: magicOk,
      wasmDeliveryMode: deliveryMode,
      workerGlobalNetworkLocked: lockdownReport.applied ? lockdownReport.networkLocked : false,
      workerGlobalStorageLocked: lockdownReport.applied ? lockdownReport.storageLocked : false,
      hostRealmModelCodeExecutions: 0,
      probeProofToken: probeToken,
    });

    const created = new QuickJsWasmEngine({
      wasmModule,
      wasmMemory,
      engineIdentity,
      wasmLoadMs,
      lockdownReport,
      handleRegistry,
      mutationFlags,
    });
    engineRef = created;
    return created;
  }

  setActiveSliceMemoryQuotaBytes(vmMemoryLimitBytes: number): void {
    const extraSiblingHeadroom =
      Math.max(0, this.handleRegistry.snapshot().liveVmCount - 1) * (2 * 1024 * 1024);
    this.activeLinearMemoryCeilingBytes = Math.min(
      HARD_MAX_WASM_LINEAR_MEMORY_BYTES,
      EMSCRIPTEN_STATIC_AND_STACK_HEADROOM_BYTES + vmMemoryLimitBytes + extraSiblingHeadroom,
    );
  }

  clearActiveSliceMemoryQuota(): void {
    this.activeLinearMemoryCeilingBytes = HARD_MAX_WASM_LINEAR_MEMORY_BYTES;
  }

  getWasmLinearMemoryBytes(): number {
    return this.wasmMemory.buffer.byteLength;
  }

  createSessionVm(
    quotas: Partial<RuntimeQuotaConfig> = {},
    limits: Partial<RuntimeBoundaryLimits> = {},
  ): QuickJsSessionVm {
    return new QuickJsSessionVm(
      this,
      normalizeRuntimeQuotas(quotas),
      normalizeBoundaryLimits(limits),
    );
  }
}

export type CoordinatorCallOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: ClassifiedVmFailure };

export class QuickJsSessionVm {
  readonly quotas: RuntimeQuotaConfig;
  readonly limits: RuntimeBoundaryLimits;

  private readonly engine: QuickJsWasmEngine;
  private runtime: QuickJSRuntime | null = null;
  private context: QuickJSContext | null = null;
  private coordinatorHandle: QuickJSHandle | null = null;
  private disposed = false;

  private activeDeadlineMs = Number.POSITIVE_INFINITY;
  private activeInterruptPolls = 0;
  private interruptedInCurrentSlice = false;
  private memoryLimitExceededInCurrentSlice = false;

  constructor(
    engine: QuickJsWasmEngine,
    quotas: RuntimeQuotaConfig = DEFAULT_RUNTIME_QUOTAS,
    limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
  ) {
    this.engine = engine;
    this.quotas = quotas;
    this.limits = limits;
    this.initializeFreshVm();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private initializeFreshVm(): void {
    const reg = this.engine.handleRegistry;
    const rt = this.engine.wasmModule.newRuntime();
    reg.recordVmCreated();

    // Actual VM-level hardware/engine quota configuration (Section 13)
    rt.setMemoryLimit(this.quotas.vmMemoryLimitBytes);
    rt.setMaxStackSize(Math.min(this.quotas.vmMaxStackSizeBytes, SAFE_WASM_SHADOW_STACK_BYTES));
    rt.removeModuleLoader();

    const ctx = rt.newContext();
    reg.recordContextCreated();

    if (!this.engine.mutationFlags.disableCpuInterrupt) {
      rt.setInterruptHandler(() => {
        this.activeInterruptPolls += 1;
        // Pure-C heap usage check (zero QuickJSHandle / systemContext allocation!) for cumulative allocations
        if ((this.activeInterruptPolls & 63) === 0) {
          const parsedMem = parseQuickJsMemoryDump(rt.dumpMemoryUsage());
          if (parsedMem.memoryUsedBytes > this.quotas.vmMemoryLimitBytes) {
            this.memoryLimitExceededInCurrentSlice = true;
            return true;
          }
        }
        if (
          this.quotas.maxInterruptPollsPerEval > 0 &&
          this.activeInterruptPolls > this.quotas.maxInterruptPollsPerEval
        ) {
          this.interruptedInCurrentSlice = true;
          return true;
        }
        if (performance.now() > this.activeDeadlineMs) {
          this.interruptedInCurrentSlice = true;
          return true;
        }
        return false;
      });
    }

    try {
      this.beginSlice(Math.max(this.quotas.cpuTimeSliceMs, 150));
      const coord = withHandleScope(reg, (scope) => {
        const bootRes = ctx.evalCode(QUICKJS_ABI_BOOTSTRAP_JS, 'iui-abi-bootstrap.js');
        if (bootRes.error) {
          const errH = scope.manage(bootRes.error);
          throw new Error(this.extractErrorMessage(ctx, errH));
        }
        const factoryFn = scope.manage(bootRes.value);
        const bootCfg = {
          ...this.limits,
          allowDerivedWriteForMutationTest: Boolean(this.engine.mutationFlags.allowDerivedWrite),
          partialRollbackForMutationTest: Boolean(this.engine.mutationFlags.partialRollback),
          reinitOnEveryPatchForMutationTest: Boolean(this.engine.mutationFlags.reinitOnEveryPatch),
          respondFirstClickOnlyForMutationTest: Boolean(
            this.engine.mutationFlags.respondFirstClickOnly,
          ),
          counterAlwaysInitialForMutationTest: Boolean(
            this.engine.mutationFlags.counterAlwaysInitial,
          ),
          allowRevokedEventForMutationTest: Boolean(
            this.engine.mutationFlags.allowRevokedEventExecution,
          ),
          r1RollbackStateOnlyKeepPlainClosure: Boolean(
            this.engine.mutationFlags.r1RollbackStateOnlyKeepPlainClosure,
          ),
          r1RollbackTopLevelPlainObjectOnly: Boolean(
            this.engine.mutationFlags.r1RollbackTopLevelPlainObjectOnly,
          ),
          r1IgnoreNestedArrayClosureRollback: Boolean(
            this.engine.mutationFlags.r1IgnoreNestedArrayClosureRollback,
          ),
          r1ReuseContaminatedLexicalCellAfterThrow: Boolean(
            this.engine.mutationFlags.r1ReuseContaminatedLexicalCellAfterThrow,
          ),
          r1KeepContaminatedClosureOnCpuTimeout: Boolean(
            this.engine.mutationFlags.r1KeepContaminatedClosureOnCpuTimeout,
          ),
          r2IgnoreCapturedNumericParam: Boolean(
            this.engine.mutationFlags.r2IgnoreCapturedNumericParam,
          ),
          r2IgnoreCapturedObjectParam: Boolean(
            this.engine.mutationFlags.r2IgnoreCapturedObjectParam,
          ),
          r2HandleLetOnlySkipParam: Boolean(
            this.engine.mutationFlags.r2HandleLetOnlySkipParam,
          ),
          r2KeepFactoryClosureIncrementOnRollback: Boolean(
            this.engine.mutationFlags.r2KeepFactoryClosureIncrementOnRollback,
          ),
          r2RestoreClosureFnAsUndefined: Boolean(
            this.engine.mutationFlags.r2RestoreClosureFnAsUndefined,
          ),
          r2RestoreClosureFnAsNoop: Boolean(
            this.engine.mutationFlags.r2RestoreClosureFnAsNoop,
          ),
          r2RestoreClosureFnResetCapturedData: Boolean(
            this.engine.mutationFlags.r2RestoreClosureFnResetCapturedData,
          ),
          r2MergeDistinctFactoryInstancesOnRestore: Boolean(
            this.engine.mutationFlags.r2MergeDistinctFactoryInstancesOnRestore,
          ),
          r2SplitSharedClosureObjectOnRestore: Boolean(
            this.engine.mutationFlags.r2SplitSharedClosureObjectOnRestore,
          ),
          r2ReexecInitClearsClosureState: Boolean(
            this.engine.mutationFlags.r2ReexecInitClearsClosureState,
          ),
        };
        const cfgStr = scope.manage(ctx.newString(JSON.stringify(bootCfg)));
        const initRes = ctx.callFunction(factoryFn, ctx.undefined, cfgStr);
        if (initRes.error) {
          const errH = scope.manage(initRes.error);
          throw new Error(this.extractErrorMessage(ctx, errH));
        }
        // Register the single persistent coordinator handle owned by this QuickJsSessionVm
        return reg.registerHandle(initRes.value);
      });
      this.runtime = rt;
      this.context = ctx;
      this.coordinatorHandle = coord;
    } catch (err) {
      reg.disposeContext(ctx);
      reg.disposeRuntime(rt);
      throw err;
    } finally {
      this.endSlice();
    }
  }

  private beginSlice(budgetMs: number = this.quotas.cpuTimeSliceMs): void {
    this.interruptedInCurrentSlice = false;
    this.memoryLimitExceededInCurrentSlice = false;
    this.activeInterruptPolls = 0;
    this.activeDeadlineMs = performance.now() + budgetMs;
    this.engine.setActiveSliceMemoryQuotaBytes(this.quotas.vmMemoryLimitBytes);
  }

  private endSlice(): void {
    this.activeDeadlineMs = Number.POSITIVE_INFINITY;
    this.activeInterruptPolls = 0;
    this.engine.clearActiveSliceMemoryQuota();
  }

  private extractErrorMessage(ctx: QuickJSContext, errHandle: QuickJSHandle): string {
    try {
      const dumped = ctx.dump(errHandle) as unknown;
      if (typeof dumped === 'string') return dumped;
      if (dumped && typeof dumped === 'object') {
        const rec = dumped as { name?: unknown; message?: unknown; stack?: unknown };
        const name = typeof rec.name === 'string' ? rec.name : 'Error';
        const msg = typeof rec.message === 'string' ? rec.message : JSON.stringify(dumped);
        return `${name}: ${msg}`;
      }
      return String(dumped);
    } catch {
      return 'QuickJS VM exception (unable to dump error object under memory pressure)';
    }
  }

  /**
   * Compiles a verified ES2022 `ProgramFragment.code` inside QuickJS-NG WASM (ZERO host eval!)
   * and registers the 3-parameter closure inside the sandbox coordinator.
   */
  compileAndRegisterFragment(meta: {
    readonly fragmentId: string;
    readonly kind: string;
    readonly scopeId: string;
    readonly code: string;
  }): CoordinatorCallOutcome<{ readonly ok: true }> {
    if (this.disposed || !this.context || !this.coordinatorHandle) {
      return {
        ok: false,
        failure: {
          errorCode: 'IUI-RT-WORKER-012',
          category: 'WORKER_LIFECYCLE_ERROR',
          message: 'Session QuickJS VM is disposed',
          requiresVmRebuild: false,
          wasCpuInterrupt: false,
          wasMemoryLimit: false,
          wasStackOverflow: false,
        },
      };
    }

    const ctx = this.context;
    const coord = this.coordinatorHandle;
    const reg = this.engine.handleRegistry;
    const instrumentedCode = instrumentFragmentForTransactionalClosures(meta.code, meta);
    this.beginSlice();
    try {
      return withHandleScope(reg, (scope) => {
        const evalRes = ctx.evalCode(instrumentedCode, meta.fragmentId);
        if (evalRes.error) {
          const errH = scope.manage(evalRes.error);
          const msg = this.extractErrorMessage(ctx, errH);
          return {
            ok: false,
            failure: classifyQuickJsFailure(
              msg,
              this.interruptedInCurrentSlice,
              this.memoryLimitExceededInCurrentSlice,
            ),
          };
        }
        const fnHandle = scope.manage(evalRes.value);
        const actionH = scope.manage(ctx.newString('REGISTER_FRAGMENT'));
        const metaH = scope.manage(
          ctx.newString(
            JSON.stringify({
              fragmentId: meta.fragmentId,
              kind: meta.kind,
              scopeId: meta.scopeId,
            }),
          ),
        );
        const callRes = ctx.callFunction(coord, ctx.undefined, actionH, metaH, fnHandle);
        if (callRes.error) {
          const errH = scope.manage(callRes.error);
          const msg = this.extractErrorMessage(ctx, errH);
          return {
            ok: false,
            failure: classifyQuickJsFailure(
              msg,
              this.interruptedInCurrentSlice,
              this.memoryLimitExceededInCurrentSlice,
            ),
          };
        }
        const outH = scope.manage(callRes.value);
        const parsed = JSON.parse(ctx.getString(outH)) as
          | { ok: true }
          | { ok: false; errorCode: string; message: string };
        if (!parsed.ok) {
          return {
            ok: false,
            failure: classifyQuickJsFailure(
              `[${parsed.errorCode}] ${parsed.message}`,
              this.interruptedInCurrentSlice,
              this.memoryLimitExceededInCurrentSlice,
            ),
          };
        }
        return { ok: true, data: parsed };
      });
    } catch (hostFfiErr) {
      const msg = hostFfiErr instanceof Error ? hostFfiErr.message : String(hostFfiErr);
      return {
        ok: false,
        failure: classifyQuickJsFailure(msg, this.interruptedInCurrentSlice),
      };
    } finally {
      this.endSlice();
    }
  }

  /**
   * Invokes a synchronous action on the in-QuickJS ABI coordinator within an independent CPU deadline
   * and deterministic `HandleScope` disposal.
   */
  invokeCoordinator<T extends { readonly ok: boolean }>(
    action: string,
    payload: Record<string, unknown> = {},
    customSliceMs?: number,
  ): CoordinatorCallOutcome<T> {
    if (this.disposed || !this.context || !this.coordinatorHandle) {
      return {
        ok: false,
        failure: {
          errorCode: 'IUI-RT-WORKER-012',
          category: 'WORKER_LIFECYCLE_ERROR',
          message: 'Session QuickJS VM is disposed',
          requiresVmRebuild: false,
          wasCpuInterrupt: false,
          wasMemoryLimit: false,
          wasStackOverflow: false,
        },
      };
    }

    const ctx = this.context;
    const coord = this.coordinatorHandle;
    const reg = this.engine.handleRegistry;
    this.beginSlice(customSliceMs ?? this.quotas.cpuTimeSliceMs);
    try {
      return withHandleScope(reg, (scope) => {
        const actionH = scope.manage(ctx.newString(action));
        const metaH = scope.manage(ctx.newString(JSON.stringify(payload)));
        const callRes = ctx.callFunction(coord, ctx.undefined, actionH, metaH);
        if (callRes.error) {
          const errH = scope.manage(callRes.error);
          const msg = this.extractErrorMessage(ctx, errH);
          return {
            ok: false,
            failure: classifyQuickJsFailure(
              msg,
              this.interruptedInCurrentSlice,
              this.memoryLimitExceededInCurrentSlice,
            ),
          };
        }
        const outH = scope.manage(callRes.value);
        const rawJson = ctx.getString(outH);
        const parsed = JSON.parse(rawJson) as T & {
          errorCode?: string;
          message?: string;
          rejectedKind?: string;
        };
        if (!parsed.ok) {
          return {
            ok: false,
            failure: classifyQuickJsFailure(
              `[${parsed.errorCode ?? 'IUI-RT-EXEC-004'}] ${parsed.message ?? 'Sandbox action failed'}`,
              this.interruptedInCurrentSlice,
              this.memoryLimitExceededInCurrentSlice,
            ),
          };
        }
        return { ok: true, data: parsed };
      });
    } catch (hostFfiErr) {
      const msg = hostFfiErr instanceof Error ? hostFfiErr.message : String(hostFfiErr);
      return {
        ok: false,
        failure: classifyQuickJsFailure(msg, this.interruptedInCurrentSlice),
      };
    } finally {
      this.endSlice();
    }
  }

  /**
   * Verifies that the VM is healthy and responsive after a CPU interrupt or stack overflow;
   * returns false if internal heap pressure or corruption requires a clean VM rebuild from checkpoint.
   */
  isHealthyForReuse(): boolean {
    if (this.disposed || !this.context || !this.runtime || !this.coordinatorHandle) {
      return false;
    }
    const probe = this.invokeCoordinator<{ ok: boolean }>('PING_HEALTH', {}, 25);
    return probe.ok;
  }

  /**
   * Destroys the current contaminated QuickJS context/runtime (releasing 100% of C-heap allocations)
   * and instantiates a brand-new QuickJS VM ready for fast checkpoint restoration.
   */
  rebuildCleanVm(): void {
    if (this.disposed) {
      throw new Error('Cannot rebuild a permanently disposed QuickJsSessionVm');
    }
    this.releaseCurrentVmHandles();
    this.initializeFreshVm();
  }

  /**
   * Measures 4-tier memory usage without conflating QuickJS VM heap (<= 16 MiB) with WASM linear memory
   * or Worker V8 heap or browser process total memory (Section 13).
   * Uses pure-C `rt.dumpMemoryUsage()` so zero cross-context `systemContext` handles are ever allocated.
   */
  measureMemoryBreakdown(): RuntimeMemoryBreakdown {
    let vmUsed = 0;
    let mallocCount = 0;
    let objCount = 0;
    let atomCount = 0;
    let strCount = 0;

    if (!this.disposed && this.runtime) {
      try {
        const parsed = parseQuickJsMemoryDump(this.runtime.dumpMemoryUsage());
        vmUsed = parsed.memoryUsedBytes;
        mallocCount = parsed.mallocCount;
        objCount = parsed.objectCount;
        atomCount = parsed.atomCount;
        strCount = parsed.stringCount;
      } catch {
        vmUsed = this.quotas.vmMemoryLimitBytes;
      }
    }

    let workerHostJsHeapUsedBytes: number | null = null;
    const proc = (globalThis as { process?: { memoryUsage?: () => { heapUsed: number } } }).process;
    const perfMem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
    if (typeof proc?.memoryUsage === 'function') {
      workerHostJsHeapUsedBytes = proc.memoryUsage().heapUsed;
    } else if (typeof perfMem?.usedJSHeapSize === 'number') {
      workerHostJsHeapUsedBytes = perfMem.usedJSHeapSize;
    }

    return Object.freeze({
      quickjsVmHeapUsedBytes: vmUsed,
      quickjsVmHeapLimitBytes: this.quotas.vmMemoryLimitBytes,
      quickjsVmMallocCount: mallocCount,
      quickjsVmObjectCount: objCount,
      quickjsVmAtomCount: atomCount,
      quickjsVmStringCount: strCount,
      wasmLinearMemoryBytes: this.engine.getWasmLinearMemoryBytes(),
      workerHostJsHeapUsedBytes,
      browserProcessScopeNote:
        'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS',
    });
  }

  private releaseCurrentVmHandles(): void {
    const reg = this.engine.handleRegistry;
    this.engine.clearActiveSliceMemoryQuota();
    if (this.runtime) {
      try {
        this.runtime.setMemoryLimit(-1);
      } catch {
        // Ignore if runtime is already closing
      }
    }
    if (
      this.context &&
      this.context.alive &&
      this.coordinatorHandle &&
      this.coordinatorHandle.alive &&
      !this.engine.mutationFlags.skipHandleDisposal
    ) {
      try {
        const ctx = this.context;
        const coord = this.coordinatorHandle;
        withHandleScope(reg, (scope) => {
          const actH = scope.manage(ctx.newString('DISPOSE_REALM'));
          const metaH = scope.manage(ctx.newString('{}'));
          const res = ctx.callFunction(coord, ctx.undefined, actH, metaH);
          if (res.error) {
            scope.manage(res.error);
          } else {
            scope.manage(res.value);
          }
        });
      } catch {
        // Best-effort realm table cleanup before context disposal
      }
    }
    if (this.coordinatorHandle) {
      reg.disposeHandle(this.coordinatorHandle);
      this.coordinatorHandle = null;
    }
    if (this.runtime) {
      try {
        this.runtime.removeInterruptHandler();
      } catch {
        // Ignore if already cleared
      }
    }
    if (this.context) {
      reg.disposeContext(this.context);
      this.context = null;
    }
    if (this.runtime) {
      reg.disposeRuntime(this.runtime);
      this.runtime = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.endSlice();
    this.releaseCurrentVmHandles();
  }
}

function parseQuickJsMemoryDump(dumpText: string): {
  readonly memoryUsedBytes: number;
  readonly mallocCount: number;
  readonly objectCount: number;
  readonly atomCount: number;
  readonly stringCount: number;
} {
  const allocMatch = /^\s*memory allocated\s+(\d+)\s+(\d+)/m.exec(dumpText);
  const usedMatch = /^\s*memory used\s+(?:(-?\d+)\s+)?(\d+)/m.exec(dumpText);
  const atomMatch = /^\s*atoms\s+(\d+)\s+(\d+)/m.exec(dumpText);
  const strMatch = /^\s*strings\s+(\d+)\s+(\d+)/m.exec(dumpText);
  const objMatch = /^\s*objects\s+(\d+)\s+(\d+)/m.exec(dumpText);

  const usedBytes = usedMatch ? Number(usedMatch[2]) : 0;
  const allocBytes = allocMatch ? Number(allocMatch[2]) : 0;
  const mallocCount = allocMatch
    ? Number(allocMatch[1])
    : usedMatch && usedMatch[1]
      ? Math.max(0, Number(usedMatch[1]))
      : 0;

  return {
    memoryUsedBytes: Math.max(usedBytes, allocBytes),
    mallocCount,
    objectCount: objMatch ? Number(objMatch[1]) : 0,
    atomCount: atomMatch ? Number(atomMatch[1]) : 0,
    stringCount: strMatch ? Number(strMatch[1]) : 0,
  };
}
