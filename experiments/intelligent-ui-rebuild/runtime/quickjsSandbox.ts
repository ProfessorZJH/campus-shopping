import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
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
  type VNode,
} from '../shared/protocol.ts';
import {
  validateEventDispatch,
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
  var __warnings = [];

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
    if (!Object.prototype.hasOwnProperty.call(__state, key)) {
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

  function __evt(nodeId, eventName, handler) {
    if (typeof handler !== "function") return "";
    var eventId = "v" + __activeVersion + ":" + nodeId + ":" + eventName;
    __handlers[eventId] = handler;
    __activeEventIds.push(eventId);
    return eventId;
  }

  function __flattenChildren(rawChildren, out, parentId) {
    if (!rawChildren) return;
    for (var i = 0; i < rawChildren.length; i++) {
      var c = rawChildren[i];
      if (c === null || c === undefined || c === false || c === true) continue;
      if (Array.isArray(c)) {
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

  function __h(component, id, props, children, events) {
    var safeProps = {};
    if (props && typeof props === "object") {
      var keys = Object.keys(props);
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
      var eKeys = Object.keys(events);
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

  var __nativeInvokeCapability = globalThis.__hostInvokeCapability;
  delete globalThis.__hostInvokeCapability;

  function invokeCapability(name, args) {
    var raw = __nativeInvokeCapability(String(name), JSON.stringify(args === undefined ? null : args));
    var parsed = JSON.parse(raw);
    if (!parsed.allowed) {
      __warnings.push("Capability denied: " + name + " (" + (parsed.reason || "unregistered") + ")");
    }
    return parsed;
  }

  function getResource(resourceId) {
    return __resources[String(resourceId)] || { status: "loading", data: null };
  }

  var __rt = Object.freeze({
    __useState: __useState,
    __h: __h,
    __evt: __evt,
    __key: __key,
    __txt: __txt,
    invokeCapability: invokeCapability,
    getResource: getResource
  });

  function __renderSnapshot() {
    __handlers = Object.create(null);
    __activeEventIds = [];
    __warnings = [];
    if (typeof __currentProgram !== "function") {
      throw new Error("No program loaded");
    }
    var tree = __currentProgram(__rt);
    return __jsonStringify({
      tree: tree,
      activeEventIds: __activeEventIds,
      stateKeys: __objectKeys(__state),
      warnings: __warnings
    });
  }

  Object.defineProperty(globalThis, "__IUI_HOST__", {
    value: Object.freeze({
      loadProgram: function (version, programFn) {
        __activeVersion = version;
        __currentProgram = programFn;
        return __renderSnapshot();
      },
      dispatchEvent: function (version, eventId, payloadJson) {
        if (version !== __activeVersion) {
          throw new Error("REVOKED_EVENT_VERSION: stale version " + version);
        }
        if (!__hasOwn.call(__handlers, eventId)) {
          throw new Error("UNKNOWN_EVENT_ID: " + eventId);
        }
        var payload = payloadJson === undefined ? undefined : __jsonParse(payloadJson);
        var fn = __handlers[eventId];
        fn(payload);
        return __renderSnapshot();
      },
      patchResource: function (patchJson) {
        var patch = __jsonParse(patchJson);
        __resources[String(patch.resourceId)] = patch;
        if (typeof __currentProgram !== "function") {
          return null;
        }
        return __renderSnapshot();
      },
      getStateJson: function () {
        return __jsonStringify(__state);
      }
    }),
    writable: false,
    configurable: false,
    enumerable: false
  });

  // Harden intrinsic prototypes inside this isolated QuickJS realm
  Object.freeze(Object.prototype);
  Object.freeze(Array.prototype);
})();
`;

interface RawSandboxSnapshot {
  tree: unknown;
  activeEventIds: string[];
  stateKeys: string[];
  warnings: string[];
}

interface MessageIsolate {
  messageId: string;
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  limits: Required<RuntimeLimits>;
  deadlineMs: number;
  activeVersion: number;
  activeEventIds: Set<string>;
  lastTree: VNode | null;
  disposed: boolean;
}

function classifyQuickJsError(rawMessage: string): SecurityErrorCode {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('interrupted')) return 'EXECUTION_TIMEOUT';
  if (lower.includes('out of memory') || lower.includes('stack overflow') || lower.includes('maximum call stack')) {
    return 'MEMORY_LIMIT_EXCEEDED';
  }
  if (rawMessage.includes('REVOKED_EVENT_VERSION')) return 'REVOKED_EVENT_VERSION';
  if (rawMessage.includes('UNKNOWN_EVENT_ID')) return 'UNKNOWN_EVENT_ID';
  return 'RUNTIME_ERROR';
}

/**
 * Multi-message isolated QuickJS-NG WASM sandbox manager.
 * Each messageId owns a dedicated QuickJSRuntime (separate WASM heap, memory limit, stack limit,
 * CPU interrupt handler, state store, and version-scoped event handler table).
 */
export class QuickJsSandboxHost {
  private readonly mod: QuickJSWASMModule;
  private readonly isolates = new Map<string, MessageIsolate>();
  private readonly capabilities = new Map<string, CapabilityHandler>();
  private readonly defaultLimits: Required<RuntimeLimits>;

  constructor(mod: QuickJSWASMModule, defaultLimits?: RuntimeLimits) {
    this.mod = mod;
    this.defaultLimits = {
      memoryLimitBytes: defaultLimits?.memoryLimitBytes ?? LIMITS.defaultMemoryLimitBytes,
      stackSizeBytes: defaultLimits?.stackSizeBytes ?? LIMITS.defaultStackSizeBytes,
      cpuBudgetMs: defaultLimits?.cpuBudgetMs ?? LIMITS.defaultCpuBudgetMs,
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

  private getOrCreateIsolate(messageId: string, overrides?: RuntimeLimits): MessageIsolate {
    const existing = this.isolates.get(messageId);
    if (existing && !existing.disposed) {
      return existing;
    }

    const limits: Required<RuntimeLimits> = {
      memoryLimitBytes: overrides?.memoryLimitBytes ?? this.defaultLimits.memoryLimitBytes,
      stackSizeBytes: overrides?.stackSizeBytes ?? this.defaultLimits.stackSizeBytes,
      cpuBudgetMs: overrides?.cpuBudgetMs ?? this.defaultLimits.cpuBudgetMs,
    };

    const runtime = this.mod.newRuntime();
    runtime.setMemoryLimit(limits.memoryLimitBytes);
    runtime.setMaxStackSize(limits.stackSizeBytes);

    const isolate: MessageIsolate = {
      messageId,
      runtime,
      vm: runtime.newContext(),
      limits,
      deadlineMs: Number.POSITIVE_INFINITY,
      activeVersion: 0,
      activeEventIds: new Set<string>(),
      lastTree: null,
      disposed: false,
    };

    runtime.setInterruptHandler(() => Date.now() > isolate.deadlineMs);

    // Expose ONLY the default-deny capability broker bridge
    const capFn = isolate.vm.newFunction('__hostInvokeCapability', (nameHandle, argsHandle) => {
      const capName = isolate.vm.getString(nameHandle);
      const rawArgs = isolate.vm.getString(argsHandle);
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
      return isolate.vm.newString(JSON.stringify(decision));
    });
    isolate.vm.setProp(isolate.vm.global, '__hostInvokeCapability', capFn);
    capFn.dispose();

    // Run sealed bootstrap inside isolate
    isolate.deadlineMs = Date.now() + 500;
    const bootRes = isolate.vm.evalCode(SANDBOX_BOOTSTRAP_JS, 'iui-bootstrap.js');
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    if (bootRes.error) {
      const dumped = isolate.vm.dump(bootRes.error);
      bootRes.error.dispose();
      isolate.vm.dispose();
      isolate.runtime.dispose();
      throw new Error(`Sandbox bootstrap failed: ${String(dumped)}`);
    }
    bootRes.value.dispose();

    this.isolates.set(messageId, isolate);
    return isolate;
  }

  private parseAndCommitSnapshot(
    isolate: MessageIsolate,
    rawJson: string,
    programVersion: number,
    executionMs: number,
  ): SandboxResult<RenderInstruction> {
    const sizeCheck = validateWireMessageSize(rawJson);
    if (!sizeCheck.ok) {
      return {
        ok: false,
        error: {
          code: sizeCheck.code,
          message: sizeCheck.reason,
          messageId: isolate.messageId,
          programVersion,
        },
      };
    }

    let parsed: RawSandboxSnapshot;
    try {
      parsed = JSON.parse(rawJson) as RawSandboxSnapshot;
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'RUNTIME_ERROR',
          message: `Invalid JSON snapshot from sandbox: ${err instanceof Error ? err.message : String(err)}`,
          messageId: isolate.messageId,
          programVersion,
        },
      };
    }

    const treeValidation = validateRenderTree(parsed.tree);
    if (!treeValidation.ok) {
      return {
        ok: false,
        error: {
          code: treeValidation.code,
          message: treeValidation.reason,
          messageId: isolate.messageId,
          programVersion,
        },
      };
    }

    const validTree = treeValidation.value;
    const { patches, stats } = diffTrees(isolate.lastTree, validTree);
    isolate.lastTree = validTree;
    isolate.activeVersion = programVersion;
    isolate.activeEventIds = new Set(Array.isArray(parsed.activeEventIds) ? parsed.activeEventIds : []);

    return {
      ok: true,
      value: {
        protocolVersion: PROTOCOL_VERSION,
        messageId: isolate.messageId,
        programVersion,
        tree: validTree,
        activeEventIds: Array.from(isolate.activeEventIds),
        patches,
        reconcileStats: stats,
        executionMs: Number(executionMs.toFixed(3)),
        stateKeys: Array.isArray(parsed.stateKeys) ? parsed.stateKeys : [],
        warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
      },
    };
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
    if (code === 'EXECUTION_TIMEOUT' || code === 'MEMORY_LIMIT_EXCEEDED') {
      // Terminate & dispose poisoned isolate so resources are reclaimed and other messages stay healthy
      this.disposeMessage(isolate.messageId);
    }
    return {
      ok: false,
      error: {
        code,
        message,
        messageId: isolate.messageId,
        programVersion,
      },
    };
  }

  /**
   * Loads a compiled ProgramUpdate into the message's isolated QuickJS-NG runtime,
   * preserving existing user state across program versions.
   */
  loadProgram(update: ProgramUpdate, limitsOverride?: RuntimeLimits): SandboxResult<RenderInstruction> {
    const sizeCheck = validateWireMessageSize(update.code);
    if (!sizeCheck.ok) {
      return {
        ok: false,
        error: {
          code: sizeCheck.code,
          message: sizeCheck.reason,
          messageId: update.messageId,
          programVersion: update.programVersion,
        },
      };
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
    const hostHandle = isolate.vm.getProp(isolate.vm.global, '__IUI_HOST__');
    const loadFnHandle = isolate.vm.getProp(hostHandle, 'loadProgram');
    const verHandle = isolate.vm.newNumber(update.programVersion);

    const callRes = isolate.vm.callFunction(loadFnHandle, hostHandle, verHandle, progFnHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    verHandle.dispose();
    progFnHandle.dispose();
    loadFnHandle.dispose();
    hostHandle.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, update.programVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;

    return this.parseAndCommitSnapshot(isolate, rawJson, update.programVersion, elapsed);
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
   * Rejects unknown event IDs and revoked/stale program versions before touching WASM.
   */
  dispatchEvent(dispatch: EventDispatch): SandboxResult<RenderInstruction> {
    const isolate = this.isolates.get(dispatch.messageId);
    if (!isolate || isolate.disposed) {
      return {
        ok: false,
        error: {
          code: 'UNKNOWN_EVENT_ID',
          message: `Message isolate "${dispatch.messageId}" is not active`,
          messageId: dispatch.messageId,
          programVersion: dispatch.programVersion,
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
        },
      };
    }

    const t0 = performance.now();
    const hostHandle = isolate.vm.getProp(isolate.vm.global, '__IUI_HOST__');
    const dispatchFn = isolate.vm.getProp(hostHandle, 'dispatchEvent');
    const verHandle = isolate.vm.newNumber(dispatch.programVersion);
    const evtHandle = isolate.vm.newString(dispatch.eventId);
    const payloadHandle =
      dispatch.payload === undefined
        ? isolate.vm.undefined
        : isolate.vm.newString(JSON.stringify(dispatch.payload));

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(
      dispatchFn,
      hostHandle,
      verHandle,
      evtHandle,
      payloadHandle,
    );
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    if (dispatch.payload !== undefined) payloadHandle.dispose();
    evtHandle.dispose();
    verHandle.dispose();
    dispatchFn.dispose();
    hostHandle.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, isolate.activeVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;

    return this.parseAndCommitSnapshot(isolate, rawJson, isolate.activeVersion, elapsed);
  }

  /**
   * Patches an asynchronously resolved resource into the message isolate without resetting state.
   */
  patchAsyncResource(patch: AsyncResourcePatch): SandboxResult<RenderInstruction | null> {
    const isolate = this.isolates.get(patch.messageId);
    if (!isolate || isolate.disposed) {
      return { ok: true, value: null };
    }
    const t0 = performance.now();
    const hostHandle = isolate.vm.getProp(isolate.vm.global, '__IUI_HOST__');
    const fn = isolate.vm.getProp(hostHandle, 'patchResource');
    const patchHandle = isolate.vm.newString(JSON.stringify(patch));

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(fn, hostHandle, patchHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    patchHandle.dispose();
    fn.dispose();
    hostHandle.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, isolate.activeVersion);
    }
    if (isolate.vm.typeof(callRes.value) !== 'string') {
      callRes.value.dispose();
      return { ok: true, value: null };
    }
    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const elapsed = performance.now() - t0;
    return this.parseAndCommitSnapshot(isolate, rawJson, isolate.activeVersion, elapsed);
  }

  /**
   * Inspects serialized state snapshot for testing/debugging.
   */
  getMessageState(messageId: string): Record<string, unknown> | null {
    const isolate = this.isolates.get(messageId);
    if (!isolate || isolate.disposed) return null;
    const hostHandle = isolate.vm.getProp(isolate.vm.global, '__IUI_HOST__');
    const fn = isolate.vm.getProp(hostHandle, 'getStateJson');
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(fn, hostHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    fn.dispose();
    hostHandle.dispose();
    if (callRes.error) {
      callRes.error.dispose();
      return null;
    }
    const raw = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    return JSON.parse(raw) as Record<string, unknown>;
  }

  disposeMessage(messageId: string): boolean {
    const isolate = this.isolates.get(messageId);
    if (!isolate) return false;
    this.isolates.delete(messageId);
    if (!isolate.disposed) {
      isolate.disposed = true;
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
