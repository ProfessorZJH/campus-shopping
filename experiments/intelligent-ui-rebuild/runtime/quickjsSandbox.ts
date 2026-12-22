import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import {
  LIMITS,
  PROTOCOL_VERSION,
  type AsyncResourcePatch,
  type CapabilityResult,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeLimits,
  type SafePropValue,
  type SandboxError,
  type SecurityErrorCode,
  type VersionGapPolicy,
  type VNode,
} from '../shared/protocol.ts';
import {
  computeContentHash,
  validateAsyncResourcePatchEnvelope,
  validateEventDispatch,
  validateMessageId,
  validateProgramUpdateEnvelope,
  validateRenderTree,
  validateWireMessageSize,
} from '../shared/validator.ts';
import { diffTrees } from '../shared/reconciler.ts';

export type CapabilityHandler = (args: SafePropValue) => SafePropValue;

export type SandboxResult<T> = { ok: true; value: T } | { ok: false; error: SandboxError };

let cachedModulePromise: Promise<QuickJSWASMModule> | null = null;

export async function getQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!cachedModulePromise) {
    cachedModulePromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return cachedModulePromise;
}

const SANDBOX_BOOTSTRAP_JS = `
(function () {
  "use strict";

  var __jsonStringify = JSON.stringify;
  var __jsonParse = JSON.parse;
  var __objectKeys = Object.keys;
  var __isArray = Array.isArray;
  var __hasOwn = Object.prototype.hasOwnProperty;

  var __state = Object.create(null);
  var __resources = Object.create(null);
  var __handlers = Object.create(null);
  var __activeEventIds = [];
  var __activeVersion = 0;
  var __currentProgram = null;
  var __staged = null;

  function __txt(v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
    return String(v);
  }

  function __key(blockId, comp, explicitKey, fallbackPath) {
    var k = explicitKey === undefined || explicitKey === null ? fallbackPath : String(explicitKey);
    return blockId + ":" + comp + ":" + k;
  }

  function __useState(key, initThunk) {
    if (!__hasOwn.call(__state, key)) {
      __state[key] = typeof initThunk === "function" ? initThunk() : initThunk;
    }
    var setter = function (nextVal) {
      if (typeof nextVal === "function") {
        __state[key] = nextVal(__state[key]);
      } else {
        __state[key] = nextVal;
      }
    };
    return [__state[key], setter];
  }

  function __flattenChildren(rawChildren, out, parentId) {
    if (!rawChildren) return;
    for (var i = 0; i < rawChildren.length; i++) {
      var c = rawChildren[i];
      if (c === null || c === undefined || c === false || c === true) continue;
      if (__isArray(c)) {
        __flattenChildren(c, out, parentId);
      } else if (typeof c === "string" || typeof c === "number") {
        out.push({
          id: parentId + ":txt:" + out.length,
          component: "Text",
          props: { text: String(c) }
        });
      } else if (typeof c === "object" && typeof c.component === "string") {
        out.push(c);
      }
    }
  }

  var __nativeInvokeCapability = globalThis.__hostInvokeCapability;
  delete globalThis.__hostInvokeCapability;

  function __makeRuntimeForPass(targetVersion, targetHandlers, targetEventIds, targetWarnings) {
    function __evt(nodeId, eventName, handler) {
      if (typeof handler !== "function") return "";
      var eventId = "v" + targetVersion + ":" + nodeId + ":" + eventName;
      targetHandlers[eventId] = handler;
      targetEventIds.push(eventId);
      return eventId;
    }

    function __h(component, id, props, children, events) {
      var safeProps = {};
      if (props && typeof props === "object") {
        var keys = __objectKeys(props);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (props[k] !== undefined) {
            safeProps[k] = props[k];
          }
        }
      }
      if (component === "AsyncResource" && typeof safeProps.resourceId === "string") {
        var res = __resources[safeProps.resourceId];
        if (res) {
          safeProps.status = res.status;
          if (res.data !== undefined) safeProps.data = res.data;
        } else if (!safeProps.status) {
          safeProps.status = "loading";
        }
      }
      var node = {
        id: String(id),
        component: String(component),
        props: safeProps
      };
      if (events && typeof events === "object") {
        var evts = {};
        var hasEvt = false;
        var eKeys = __objectKeys(events);
        for (var j = 0; j < eKeys.length; j++) {
          var ek = eKeys[j];
          if (typeof events[ek] === "string" && events[ek].length > 0) {
            evts[ek] = events[ek];
            hasEvt = true;
          }
        }
        if (hasEvt) node.events = evts;
      }
      var flat = [];
      __flattenChildren(children, flat, node.id);
      if (flat.length > 0) node.children = flat;
      return node;
    }

    function invokeCapability(name, args) {
      var raw = __nativeInvokeCapability(String(name), __jsonStringify(args === undefined ? null : args));
      var parsed = __jsonParse(raw);
      if (!parsed.allowed) {
        targetWarnings.push("Capability denied: " + name + " (" + (parsed.reason || "unregistered") + ")");
      }
      return parsed;
    }

    function getResource(resourceId) {
      return __resources[String(resourceId)] || { status: "loading", data: null };
    }

    return Object.freeze({
      __useState: __useState,
      __h: __h,
      __evt: __evt,
      __key: __key,
      __txt: __txt,
      invokeCapability: invokeCapability,
      getResource: getResource
    });
  }

  function __restoreStateFromJson(jsonStr) {
    var parsed = __jsonParse(jsonStr);
    var fresh = Object.create(null);
    var keys = __objectKeys(parsed);
    for (var i = 0; i < keys.length; i++) {
      fresh[keys[i]] = parsed[keys[i]];
    }
    __state = fresh;
  }

  function __restoreResourcesFromJson(jsonStr) {
    var parsed = __jsonParse(jsonStr);
    var fresh = Object.create(null);
    var keys = __objectKeys(parsed);
    for (var i = 0; i < keys.length; i++) {
      fresh[keys[i]] = parsed[keys[i]];
    }
    __resources = fresh;
  }

  function __stageRender(targetVersion, programFn, savedStateJson, savedResourcesJson) {
    var nextHandlers = Object.create(null);
    var nextEventIds = [];
    var nextWarnings = [];
    var rt = __makeRuntimeForPass(targetVersion, nextHandlers, nextEventIds, nextWarnings);
    try {
      var tree = programFn(rt);
      var snapshot = __jsonStringify({
        tree: tree,
        activeEventIds: nextEventIds,
        stateKeys: __objectKeys(__state),
        warnings: nextWarnings
      });
      __staged = {
        version: targetVersion,
        programFn: programFn,
        handlers: nextHandlers,
        eventIds: nextEventIds,
        savedStateJson: savedStateJson,
        savedResourcesJson: savedResourcesJson
      };
      return snapshot;
    } catch (err) {
      __restoreStateFromJson(savedStateJson);
      if (savedResourcesJson !== null) {
        __restoreResourcesFromJson(savedResourcesJson);
      }
      __staged = null;
      throw err;
    }
  }

  // Harden intrinsic prototypes inside this isolated QuickJS realm
  Object.freeze(Object.prototype);
  Object.freeze(Array.prototype);

  // Return private host lifecycle bridge directly as a QuickJSHandle — NEVER attach to globalThis!
  return Object.freeze({
    stageProgram: function (version, programFn) {
      if (typeof version !== "number" || version <= __activeVersion) {
        throw new Error("VERSION_REGRESSION: cannot stage version " + version + " over active " + __activeVersion);
      }
      if (typeof programFn !== "function") {
        throw new Error("RUNTIME_ERROR: compiled program did not evaluate to a function");
      }
      var savedStateJson = __jsonStringify(__state);
      return __stageRender(version, programFn, savedStateJson, null);
    },
    stageEvent: function (version, eventId, payloadJson) {
      if (version !== __activeVersion) {
        throw new Error("REVOKED_EVENT_VERSION: stale version " + version);
      }
      if (!__hasOwn.call(__handlers, eventId)) {
        throw new Error("UNKNOWN_EVENT_ID: " + eventId);
      }
      if (typeof __currentProgram !== "function") {
        throw new Error("RUNTIME_ERROR: no active program");
      }
      var savedStateJson = __jsonStringify(__state);
      var payload = payloadJson === undefined ? undefined : __jsonParse(payloadJson);
      try {
        var fn = __handlers[eventId];
        fn(payload);
      } catch (err) {
        __restoreStateFromJson(savedStateJson);
        throw err;
      }
      return __stageRender(__activeVersion, __currentProgram, savedStateJson, null);
    },
    stageResourcePatch: function (patchJson) {
      var patch = __jsonParse(patchJson);
      var savedStateJson = __jsonStringify(__state);
      var savedResourcesJson = __jsonStringify(__resources);
      __resources[String(patch.resourceId)] = patch;
      if (typeof __currentProgram !== "function") {
        __staged = {
          version: __activeVersion,
          programFn: null,
          handlers: __handlers,
          eventIds: __activeEventIds,
          savedStateJson: savedStateJson,
          savedResourcesJson: savedResourcesJson
        };
        return null;
      }
      return __stageRender(__activeVersion, __currentProgram, savedStateJson, savedResourcesJson);
    },
    commitStaged: function () {
      if (!__staged) return false;
      if (__staged.programFn !== null) {
        __activeVersion = __staged.version;
        __currentProgram = __staged.programFn;
        __handlers = __staged.handlers;
        __activeEventIds = __staged.eventIds;
      }
      __staged = null;
      return true;
    },
    abortStaged: function () {
      if (!__staged) return false;
      __restoreStateFromJson(__staged.savedStateJson);
      if (__staged.savedResourcesJson !== null) {
        __restoreResourcesFromJson(__staged.savedResourcesJson);
      }
      __staged = null;
      return true;
    },
    getStateJson: function () {
      return __jsonStringify(__state);
    }
  });
})();
`;

interface RawSandboxSnapshot {
  tree: unknown;
  activeEventIds: string[];
  stateKeys: string[];
  warnings: string[];
}

interface AppliedResourceRecord {
  version: number;
  payloadHash: string;
}

const MAX_SKIPPED_VERSIONS_LIST = 64;

function buildBoundedSkippedVersions(fromExclusive: number, toExclusive: number): { list: number[]; totalSkipped: number } {
  const totalSkipped = Math.max(0, toExclusive - fromExclusive - 1);
  const capped = Math.min(totalSkipped, MAX_SKIPPED_VERSIONS_LIST);
  const list: number[] = [];
  for (let i = 1; i <= capped; i++) {
    list.push(fromExclusive + i);
  }
  return { list, totalSkipped };
}

interface MessageIsolate {
  messageId: string;
  instanceId: string;
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  hostBridge: QuickJSHandle;
  limits: Required<RuntimeLimits>;
  deadlineMs: number;
  activeVersion: number;
  activeCodeHash: string | null;
  activeEventIds: Set<string>;
  lastTree: VNode | null;
  lastCommittedInstruction: RenderInstruction | null;
  resourceVersions: Map<string, AppliedResourceRecord>;
  disposed: boolean;
}

function classifyQuickJsError(rawMessage: string): SecurityErrorCode {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('interrupted')) return 'EXECUTION_TIMEOUT';
  if (lower.includes('out of memory') || lower.includes('stack overflow') || lower.includes('maximum call stack')) {
    return 'MEMORY_LIMIT_EXCEEDED';
  }
  if (rawMessage.includes('VERSION_REGRESSION')) return 'VERSION_REGRESSION';
  if (rawMessage.includes('REVOKED_EVENT_VERSION')) return 'REVOKED_EVENT_VERSION';
  if (rawMessage.includes('UNKNOWN_EVENT_ID')) return 'UNKNOWN_EVENT_ID';
  return 'RUNTIME_ERROR';
}

/**
 * Multi-message isolated QuickJS-NG WASM sandbox manager with strict monotonic program versioning,
 * atomic stage/commit/rollback semantics, tombstone lifecycle enforcement, and versioned async resources.
 */
export class QuickJsSandboxHost {
  private readonly mod: QuickJSWASMModule;
  private readonly isolates = new Map<string, MessageIsolate>();
  private readonly disposedMessages = new Set<string>();
  private readonly capabilities = new Map<string, CapabilityHandler>();
  private readonly defaultLimits: Required<RuntimeLimits>;
  private instanceSeq = 0;

  constructor(mod: QuickJSWASMModule, defaultLimits?: RuntimeLimits) {
    this.mod = mod;
    this.defaultLimits = {
      memoryLimitBytes: defaultLimits?.memoryLimitBytes ?? LIMITS.defaultMemoryLimitBytes,
      stackSizeBytes: defaultLimits?.stackSizeBytes ?? LIMITS.defaultStackSizeBytes,
      cpuBudgetMs: defaultLimits?.cpuBudgetMs ?? LIMITS.defaultCpuBudgetMs,
      versionGapPolicy: defaultLimits?.versionGapPolicy ?? 'allow_monotonic_with_warning',
    };
  }

  static async create(defaultLimits?: RuntimeLimits): Promise<QuickJsSandboxHost> {
    const mod = await getQuickJsModule();
    return new QuickJsSandboxHost(mod, defaultLimits);
  }

  registerCapability(name: string, handler: CapabilityHandler): void {
    this.capabilities.set(name, handler);
  }

  unregisterCapability(name: string): void {
    this.capabilities.delete(name);
  }

  listActiveMessages(): string[] {
    return Array.from(this.isolates.keys());
  }

  isMessageDisposed(messageId: string): boolean {
    return this.disposedMessages.has(messageId);
  }

  private getOrCreateIsolate(messageId: string, overrides?: RuntimeLimits): MessageIsolate {
    const existing = this.isolates.get(messageId);
    if (existing && !existing.disposed) {
      return existing;
    }

    const limits: Required<RuntimeLimits> = {
      memoryLimitBytes: overrides?.memoryLimitBytes ?? this.defaultLimits.memoryLimitBytes,
      stackSizeBytes: overrides?.stackSizeBytes ?? this.defaultLimits.stackSizeBytes,
      cpuBudgetMs: overrides?.cpuBudgetMs ?? this.defaultLimits.cpuBudgetMs,
      versionGapPolicy: overrides?.versionGapPolicy ?? this.defaultLimits.versionGapPolicy,
    };

    const runtime = this.mod.newRuntime();
    runtime.setMemoryLimit(limits.memoryLimitBytes);
    runtime.setMaxStackSize(limits.stackSizeBytes);

    const vm = runtime.newContext();
    let deadlineMs = Number.POSITIVE_INFINITY;
    runtime.setInterruptHandler(() => Date.now() > deadlineMs);

    const capFn = vm.newFunction('__hostInvokeCapability', (nameHandle, argsHandle) => {
      const capName = vm.getString(nameHandle);
      const rawArgs = vm.getString(argsHandle);
      const handler = this.capabilities.get(capName);
      let decision: CapabilityResult;
      if (!handler) {
        decision = {
          allowed: false,
          name: capName,
          errorCode: 'CAPABILITY_DENIED',
          reason: `Capability "${capName}" is not registered in host allowlist`,
        };
      } else {
        try {
          const parsedArgs = JSON.parse(rawArgs) as SafePropValue;
          const res = handler(parsedArgs);
          decision = { allowed: true, name: capName, result: res };
        } catch (err) {
          decision = {
            allowed: false,
            name: capName,
            errorCode: 'CAPABILITY_DENIED',
            reason: err instanceof Error ? err.message : String(err),
          };
        }
      }
      return vm.newString(JSON.stringify(decision));
    });
    vm.setProp(vm.global, '__hostInvokeCapability', capFn);
    capFn.dispose();

    deadlineMs = Date.now() + 500;
    const bootRes = vm.evalCode(SANDBOX_BOOTSTRAP_JS, 'iui-bootstrap.js');
    deadlineMs = Number.POSITIVE_INFINITY;
    if (bootRes.error) {
      const dumped = vm.dump(bootRes.error);
      bootRes.error.dispose();
      vm.dispose();
      runtime.dispose();
      throw new Error(`Sandbox bootstrap failed: ${String(dumped)}`);
    }

    const isolate: MessageIsolate = {
      messageId,
      instanceId: `inst-${++this.instanceSeq}`,
      runtime,
      vm,
      hostBridge: bootRes.value,
      limits,
      deadlineMs: Number.POSITIVE_INFINITY,
      activeVersion: 0,
      activeCodeHash: null,
      activeEventIds: new Set<string>(),
      lastTree: null,
      lastCommittedInstruction: null,
      resourceVersions: new Map<string, AppliedResourceRecord>(),
      disposed: false,
    };

    runtime.setInterruptHandler(() => Date.now() > isolate.deadlineMs);

    this.isolates.set(messageId, isolate);
    return isolate;
  }

  private callHostLifecycleMethod(isolate: MessageIsolate, methodName: 'commitStaged' | 'abortStaged'): void {
    if (isolate.disposed) return;
    const fn = isolate.vm.getProp(isolate.hostBridge, methodName);
    isolate.deadlineMs = Date.now() + 100;
    const res = isolate.vm.callFunction(fn, isolate.hostBridge);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    fn.dispose();
    if (res.error) {
      res.error.dispose();
    } else {
      res.value.dispose();
    }
  }

  private validateAndCommitStagedSnapshot(
    isolate: MessageIsolate,
    rawJson: string,
    programVersion: number,
    executionMs: number,
    codeHash: string | null,
    extraWarnings: string[] = [],
    skippedVersions?: number[],
  ): SandboxResult<RenderInstruction> {
    const sizeCheck = validateWireMessageSize(rawJson);
    if (!sizeCheck.ok) {
      this.callHostLifecycleMethod(isolate, 'abortStaged');
      return {
        ok: false,
        error: {
          code: sizeCheck.code,
          message: sizeCheck.reason,
          messageId: isolate.messageId,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        },
      };
    }

    let parsed: RawSandboxSnapshot;
    try {
      parsed = JSON.parse(rawJson) as RawSandboxSnapshot;
    } catch (err) {
      this.callHostLifecycleMethod(isolate, 'abortStaged');
      return {
        ok: false,
        error: {
          code: 'RUNTIME_ERROR',
          message: `Invalid JSON snapshot from sandbox: ${err instanceof Error ? err.message : String(err)}`,
          messageId: isolate.messageId,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        },
      };
    }

    const treeValidation = validateRenderTree(parsed.tree);
    if (!treeValidation.ok) {
      this.callHostLifecycleMethod(isolate, 'abortStaged');
      return {
        ok: false,
        error: {
          code: treeValidation.code,
          message: treeValidation.reason,
          messageId: isolate.messageId,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        },
      };
    }

    // Both QuickJS execution AND host validation passed -> atomic commit!
    this.callHostLifecycleMethod(isolate, 'commitStaged');

    const validTree = treeValidation.value;
    const { patches, stats } = diffTrees(isolate.lastTree, validTree);
    isolate.lastTree = validTree;
    isolate.activeVersion = programVersion;
    if (codeHash !== null) {
      isolate.activeCodeHash = codeHash;
    }
    isolate.activeEventIds = new Set(Array.isArray(parsed.activeEventIds) ? parsed.activeEventIds : []);

    const instruction: RenderInstruction = {
      protocolVersion: PROTOCOL_VERSION,
      messageId: isolate.messageId,
      instanceId: isolate.instanceId,
      programVersion,
      idempotentReplay: false,
      ...(skippedVersions && skippedVersions.length > 0 ? { skippedVersions } : {}),
      tree: validTree,
      activeEventIds: Array.from(isolate.activeEventIds),
      patches,
      reconcileStats: stats,
      executionMs: Number(executionMs.toFixed(3)),
      stateKeys: Array.isArray(parsed.stateKeys) ? parsed.stateKeys : [],
      warnings: [...(Array.isArray(parsed.warnings) ? parsed.warnings : []), ...extraWarnings],
    };
    isolate.lastCommittedInstruction = instruction;

    return { ok: true, value: instruction };
  }

  private handleIsolateError(
    isolate: MessageIsolate,
    errHandle: ReturnType<QuickJSContext['newError']>,
    programVersion: number,
  ): SandboxResult<never> {
    let message = 'Unknown sandbox execution error';
    try {
      const dumped = isolate.vm.dump(errHandle);
      if (dumped && typeof dumped === 'object' && 'message' in dumped) {
        message = String((dumped as { message: unknown }).message);
      } else {
        message = String(dumped);
      }
    } catch {
      message = 'Sandbox execution aborted (OOM or interrupt)';
    } finally {
      errHandle.dispose();
    }

    const code = classifyQuickJsError(message);
    const activeBefore = isolate.activeVersion;
    let preservedLastValid = activeBefore > 0;
    if (code === 'EXECUTION_TIMEOUT' || code === 'MEMORY_LIMIT_EXCEEDED') {
      // Unrecoverable isolate poison: terminate & tombstone immediately so resources are freed
      this.disposeMessage(isolate.messageId);
      preservedLastValid = false;
    }
    return {
      ok: false,
      error: {
        code,
        message,
        messageId: isolate.messageId,
        programVersion,
        activeProgramVersion: activeBefore,
        preservedLastValid,
      },
    };
  }

  /**
   * Loads a compiled ProgramUpdate with strict monotonic version enforcement, content-hash
   * idempotency/conflict detection, tombstone rejection, and atomic stage/commit/rollback.
   */
  loadProgram(update: ProgramUpdate, limitsOverride?: RuntimeLimits): SandboxResult<RenderInstruction> {
    // 1. Strict envelope validation BEFORE touching WASM
    const envCheck = validateProgramUpdateEnvelope(update);
    if (!envCheck.ok) {
      return {
        ok: false,
        error: {
          code: envCheck.code,
          message: envCheck.reason,
          messageId: String((update as Partial<ProgramUpdate>)?.messageId ?? 'unknown'),
          programVersion: (update as Partial<ProgramUpdate>)?.programVersion,
          preservedLastValid: false,
        },
      };
    }

    // 2. Wire size check BEFORE touching WASM
    const sizeCheck = validateWireMessageSize(update.code);
    if (!sizeCheck.ok) {
      const existing = this.isolates.get(update.messageId);
      return {
        ok: false,
        error: {
          code: sizeCheck.code,
          message: sizeCheck.reason,
          messageId: update.messageId,
          programVersion: update.programVersion,
          activeProgramVersion: existing?.activeVersion ?? 0,
          preservedLastValid: Boolean(existing && existing.activeVersion > 0),
        },
      };
    }

    // 3. Tombstone check: late updates for a disposed message MUST NOT resurrect it
    if (this.disposedMessages.has(update.messageId)) {
      return {
        ok: false,
        error: {
          code: 'MESSAGE_DISPOSED',
          message: `Message "${update.messageId}" was disposed and cannot accept late program v${update.programVersion}`,
          messageId: update.messageId,
          programVersion: update.programVersion,
          preservedLastValid: false,
        },
      };
    }

    const codeHash = computeContentHash(update.code);
    const existing = this.isolates.get(update.messageId);
    const gapPolicy: VersionGapPolicy =
      limitsOverride?.versionGapPolicy ?? existing?.limits.versionGapPolicy ?? this.defaultLimits.versionGapPolicy;

    let skippedVersions: number[] | undefined;
    const extraWarnings: string[] = [];

    // 4. Monotonic version & content-hash checks BEFORE executing ANY code!
    if (existing && !existing.disposed && existing.activeVersion > 0) {
      if (update.programVersion < existing.activeVersion) {
        return {
          ok: false,
          error: {
            code: 'VERSION_REGRESSION',
            message: `Rejected program version regression: incoming v${update.programVersion} < active v${existing.activeVersion}`,
            messageId: update.messageId,
            programVersion: update.programVersion,
            activeProgramVersion: existing.activeVersion,
            preservedLastValid: true,
          },
        };
      }
      if (update.programVersion === existing.activeVersion) {
        if (codeHash === existing.activeCodeHash && existing.lastCommittedInstruction) {
          // Explicit idempotent replay: same version + same content -> no-op returning last committed snapshot
          return {
            ok: true,
            value: {
              ...existing.lastCommittedInstruction,
              idempotentReplay: true,
              patches: [],
              executionMs: 0,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: 'VERSION_CONTENT_CONFLICT',
            message: `Rejected conflicting program payload for already-committed v${update.programVersion}`,
            messageId: update.messageId,
            programVersion: update.programVersion,
            activeProgramVersion: existing.activeVersion,
            preservedLastValid: true,
          },
        };
      }
      if (update.programVersion > existing.activeVersion + 1) {
        const { list: skipped, totalSkipped } = buildBoundedSkippedVersions(existing.activeVersion, update.programVersion);
        if (gapPolicy === 'strict_sequential') {
          return {
            ok: false,
            error: {
              code: 'VERSION_GAP_REJECTED',
              message: `Version gap rejected under strict_sequential policy: active v${existing.activeVersion}, incoming v${update.programVersion} (missing ${totalSkipped} version(s))`,
              messageId: update.messageId,
              programVersion: update.programVersion,
              activeProgramVersion: existing.activeVersion,
              preservedLastValid: true,
            },
          };
        }
        skippedVersions = skipped;
        extraWarnings.push(
          `VERSION_GAP_SKIPPED: jumped from v${existing.activeVersion} to v${update.programVersion} (skipped ${totalSkipped} version(s))`,
        );
      }
    } else if (update.programVersion > 1) {
      const { list: skipped, totalSkipped } = buildBoundedSkippedVersions(0, update.programVersion);
      if (gapPolicy === 'strict_sequential') {
        return {
          ok: false,
          error: {
            code: 'VERSION_GAP_REJECTED',
            message: `Initial program version must be v1 under strict_sequential policy; got v${update.programVersion}`,
            messageId: update.messageId,
            programVersion: update.programVersion,
            activeProgramVersion: 0,
            preservedLastValid: false,
          },
        };
      }
      skippedVersions = skipped;
      extraWarnings.push(
        `VERSION_GAP_SKIPPED: initial load started at v${update.programVersion} (skipped ${totalSkipped} version(s))`,
      );
    }

    const t0 = performance.now();
    const isolate = this.getOrCreateIsolate(update.messageId, limitsOverride);

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const evalProg = isolate.vm.evalCode(update.code, `msg-${update.messageId}-v${update.programVersion}.js`);
    if (evalProg.error) {
      isolate.deadlineMs = Number.POSITIVE_INFINITY;
      return this.handleIsolateError(isolate, evalProg.error, update.programVersion);
    }

    const progFnHandle = evalProg.value;
    const stageFnHandle = isolate.vm.getProp(isolate.hostBridge, 'stageProgram');
    const verHandle = isolate.vm.newNumber(update.programVersion);

    const callRes = isolate.vm.callFunction(stageFnHandle, isolate.hostBridge, verHandle, progFnHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    verHandle.dispose();
    progFnHandle.dispose();
    stageFnHandle.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, update.programVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;

    return this.validateAndCommitStagedSnapshot(
      isolate,
      rawJson,
      update.programVersion,
      elapsed,
      codeHash,
      extraWarnings,
      skippedVersions,
    );
  }

  /**
   * Executes a raw untrusted JS snippet directly inside the message isolate (for security tests
   * verifying the QuickJS-NG sandbox boundary directly, independent of the compiler).
   */
  evalRawForSecurityTest(
    messageId: string,
    rawCode: string,
    limitsOverride?: RuntimeLimits,
  ): SandboxResult<unknown> {
    const idCheck = validateMessageId(messageId);
    if (!idCheck.ok) {
      return { ok: false, error: { code: idCheck.code, message: idCheck.reason, messageId } };
    }
    if (this.disposedMessages.has(messageId)) {
      return {
        ok: false,
        error: {
          code: 'MESSAGE_DISPOSED',
          message: `Message "${messageId}" was disposed`,
          messageId,
        },
      };
    }
    const isolate = this.getOrCreateIsolate(messageId, limitsOverride);
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const res = isolate.vm.evalCode(rawCode, `security-probe-${messageId}.js`);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    if (res.error) {
      return this.handleIsolateError(isolate, res.error, isolate.activeVersion);
    }
    const val = isolate.vm.dump(res.value);
    res.value.dispose();
    return { ok: true, value: val };
  }

  /**
   * Dispatches a user interaction event to the active program version inside the isolate.
   * Rejects disposed messages, unknown event IDs, and revoked/stale program versions before touching WASM.
   */
  dispatchEvent(dispatch: EventDispatch): SandboxResult<RenderInstruction> {
    if (this.disposedMessages.has(dispatch?.messageId)) {
      return {
        ok: false,
        error: {
          code: 'MESSAGE_DISPOSED',
          message: `Message "${dispatch.messageId}" was disposed and cannot accept events`,
          messageId: dispatch.messageId,
          programVersion: dispatch.programVersion,
          preservedLastValid: false,
        },
      };
    }

    const isolate = this.isolates.get(dispatch?.messageId);
    if (!isolate || isolate.disposed || isolate.activeVersion < 1) {
      return {
        ok: false,
        error: {
          code: 'UNKNOWN_EVENT_ID',
          message: `Message isolate "${String(dispatch?.messageId)}" is not active`,
          messageId: String(dispatch?.messageId ?? 'unknown'),
          programVersion: dispatch?.programVersion,
          preservedLastValid: false,
        },
      };
    }

    const check = validateEventDispatch(dispatch, isolate.activeVersion, isolate.activeEventIds);
    if (!check.ok) {
      return {
        ok: false,
        error: {
          code: check.code,
          message: check.reason,
          messageId: dispatch.messageId,
          programVersion: dispatch.programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: true,
        },
      };
    }

    const t0 = performance.now();
    const stageFn = isolate.vm.getProp(isolate.hostBridge, 'stageEvent');
    const verHandle = isolate.vm.newNumber(dispatch.programVersion);
    const evtHandle = isolate.vm.newString(dispatch.eventId);
    const payloadHandle =
      dispatch.payload === undefined
        ? isolate.vm.undefined
        : isolate.vm.newString(JSON.stringify(dispatch.payload));

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(
      stageFn,
      isolate.hostBridge,
      verHandle,
      evtHandle,
      payloadHandle,
    );
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    if (dispatch.payload !== undefined) payloadHandle.dispose();
    evtHandle.dispose();
    verHandle.dispose();
    stageFn.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, isolate.activeVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;

    return this.validateAndCommitStagedSnapshot(
      isolate,
      rawJson,
      isolate.activeVersion,
      elapsed,
      null,
    );
  }

  /**
   * Patches an asynchronously resolved resource with strict message lifecycle, resourceId,
   * resourceVersion monotonicity, and minProgramVersion checks.
   */
  patchAsyncResource(patch: AsyncResourcePatch): SandboxResult<RenderInstruction | null> {
    const envCheck = validateAsyncResourcePatchEnvelope(patch);
    if (!envCheck.ok) {
      return {
        ok: false,
        error: {
          code: envCheck.code,
          message: envCheck.reason,
          messageId: String((patch as Partial<AsyncResourcePatch>)?.messageId ?? 'unknown'),
          preservedLastValid: false,
        },
      };
    }
    const validPatch = envCheck.value;

    if (this.disposedMessages.has(validPatch.messageId)) {
      return {
        ok: false,
        error: {
          code: 'MESSAGE_DISPOSED',
          message: `Message "${validPatch.messageId}" was disposed; late async resource "${validPatch.resourceId}" rejected`,
          messageId: validPatch.messageId,
          preservedLastValid: false,
        },
      };
    }

    const isolate = this.isolates.get(validPatch.messageId);
    if (!isolate || isolate.disposed) {
      return {
        ok: false,
        error: {
          code: 'STALE_ASYNC_RESOURCE',
          message: `Message isolate "${validPatch.messageId}" does not exist for async resource "${validPatch.resourceId}"`,
          messageId: validPatch.messageId,
          preservedLastValid: false,
        },
      };
    }

    if (validPatch.minProgramVersion !== undefined && isolate.activeVersion < validPatch.minProgramVersion) {
      return {
        ok: false,
        error: {
          code: 'STALE_ASYNC_RESOURCE',
          message: `Async resource "${validPatch.resourceId}" requires minProgramVersion v${validPatch.minProgramVersion}, active is v${isolate.activeVersion}`,
          messageId: validPatch.messageId,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        },
      };
    }

    const serializedPatch = JSON.stringify(validPatch);
    const payloadHash = computeContentHash(serializedPatch);
    const prevRec = isolate.resourceVersions.get(validPatch.resourceId);
    if (prevRec) {
      if (validPatch.resourceVersion < prevRec.version) {
        return {
          ok: false,
          error: {
            code: 'STALE_ASYNC_RESOURCE',
            message: `Stale async resource "${validPatch.resourceId}" v${validPatch.resourceVersion} < applied v${prevRec.version}`,
            messageId: validPatch.messageId,
            activeProgramVersion: isolate.activeVersion,
            preservedLastValid: isolate.activeVersion > 0,
          },
        };
      }
      if (validPatch.resourceVersion === prevRec.version) {
        if (payloadHash === prevRec.payloadHash) {
          return {
            ok: true,
            value: isolate.lastCommittedInstruction
              ? { ...isolate.lastCommittedInstruction, idempotentReplay: true, patches: [], executionMs: 0 }
              : null,
          };
        }
        return {
          ok: false,
          error: {
            code: 'STALE_ASYNC_RESOURCE',
            message: `Conflicting payload for async resource "${validPatch.resourceId}" v${validPatch.resourceVersion}`,
            messageId: validPatch.messageId,
            activeProgramVersion: isolate.activeVersion,
            preservedLastValid: isolate.activeVersion > 0,
          },
        };
      }
    }

    const t0 = performance.now();
    const fn = isolate.vm.getProp(isolate.hostBridge, 'stageResourcePatch');
    const patchHandle = isolate.vm.newString(serializedPatch);

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(fn, isolate.hostBridge, patchHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    patchHandle.dispose();
    fn.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, isolate.activeVersion);
    }
    if (isolate.vm.typeof(callRes.value) !== 'string') {
      callRes.value.dispose();
      this.callHostLifecycleMethod(isolate, 'commitStaged');
      isolate.resourceVersions.set(validPatch.resourceId, {
        version: validPatch.resourceVersion,
        payloadHash,
      });
      return { ok: true, value: null };
    }
    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;
    const committed = this.validateAndCommitStagedSnapshot(
      isolate,
      rawJson,
      isolate.activeVersion,
      elapsed,
      null,
    );
    if (committed.ok) {
      isolate.resourceVersions.set(validPatch.resourceId, {
        version: validPatch.resourceVersion,
        payloadHash,
      });
    }
    return committed;
  }

  getMessageState(messageId: string): Record<string, unknown> | null {
    const isolate = this.isolates.get(messageId);
    if (!isolate || isolate.disposed) return null;
    const fn = isolate.vm.getProp(isolate.hostBridge, 'getStateJson');
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(fn, isolate.hostBridge);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    fn.dispose();
    if (callRes.error) {
      callRes.error.dispose();
      return null;
    }
    const raw = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    return JSON.parse(raw) as Record<string, unknown>;
  }

  getActiveVersion(messageId: string): number {
    const isolate = this.isolates.get(messageId);
    if (!isolate || isolate.disposed) return 0;
    return isolate.activeVersion;
  }

  disposeMessage(messageId: string): boolean {
    this.disposedMessages.add(messageId);
    const isolate = this.isolates.get(messageId);
    if (!isolate) return false;
    this.isolates.delete(messageId);
    if (!isolate.disposed) {
      isolate.disposed = true;
      try {
        isolate.hostBridge.dispose();
      } catch {
        // ignore double-dispose after OOM
      }
      try {
        isolate.vm.dispose();
      } catch {
        // ignore double-dispose after OOM
      }
      try {
        isolate.runtime.dispose();
      } catch {
        // ignore double-dispose after OOM
      }
    }
    return true;
  }

  disposeAll(): void {
    for (const id of Array.from(this.isolates.keys())) {
      this.disposeMessage(id);
    }
  }
}
