/**
 * In-Sandbox ES2022 QuickJS-NG Coordinator & Authoritative `iui-runtime-abi/1.0` Implementation.
 *
 * Evaluated ONCE per `QuickJSContext` at bootstrap before any model `ProgramFragment` is loaded.
 * Returns a single coordinator dispatch closure `(action: string, metaJson: string, fnArg?: Function) => string`
 * so zero internal bridge globals remain on `globalThis` inside the QuickJS realm.
 *
 * Enforces inside QuickJS-NG WASM:
 * 1. Global realm hardening: disables `eval`, `Function` / `AsyncFunction` / `GeneratorFunction` constructors,
 *    locks forbidden browser/network/storage globals to non-configurable `undefined`, freezes `Object.prototype`,
 *    `Array.prototype`, and `Function.prototype`.
 * 2. Exact 15-entry `iui-runtime-abi/1.0` contract (`ensureStateSlot`, `defineDerivedSlot`, `bindResourceSlot`,
 *    `withReadOnlyBarrier`, `createEventTransaction`, `createElement`, `createFragment`, `batch`, `catalog`,
 *    `catalog.get`, `catalog.list`, `catalog.items`, `doc_scope.symbols`, `block_scope.symbols`,
 *    `block_scope.exportSymbols`) with strict arity, argument-type, and `EvaluationContext` checks.
 * 3. Positional 3-argument fragment invocation `(runtime_bridge, doc_scope, block_scope)` supporting
 *    compiler symbol hygiene (`__rt$iui0`, `__docScope$iui0`, `__scope$iui0`, `__blockScope$iui0`).
 * 4. `INIT_ONCE_PRESERVE_USER_STATE`: existing or checkpoint-seeded slots return existing `StateHandle`
 *    without ever re-invoking `initThunk`.
 * 5. Recursive Subgraph Proxy Read-Only Write Barrier (`PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP`)
 *    trapping direct `.value =`, handle aliases, helper mutations, nested object property writes,
 *    array mutator methods (`push`/`pop`/`splice`/`sort`/`reverse`/`fill`/`copyWithin`), and illegal
 *    `batch()` / transaction launches from pure contexts at arbitrary nesting depth.
 * 6. Two-Phase Transactional Staging (`STAGE_EVENT` -> `EVAL_PROP`/`EVAL_RENDER` -> `COMMIT_TX` or `ABORT_TX`)
 *    with path-level Copy-on-Write so exceptions, timeouts, or prop validation failures roll back 100%
 *    of writes in O(1) with zero partial array/object residue.
 */

export const QUICKJS_ABI_BOOTSTRAP_JS = `
(function __iuiBootstrapQuickJsRealm(configJson) {
  "use strict";

  const ObjectFreeze = Object.freeze;
  const ObjectKeys = Object.keys;
  const ObjectCreate = Object.create;
  const ObjectDefineProperty = Object.defineProperty;
  const ObjectGetPrototypeOf = Object.getPrototypeOf;
  const ObjectGetOwnPropertySymbols = Object.getOwnPropertySymbols;
  const ArrayIsArray = Array.isArray;
  const JSONParse = JSON.parse;
  const JSONStringify = JSON.stringify;
  const NumberIsFinite = Number.isFinite;
  const MathMax = Math.max;

  const cfg = JSONParse(configJson);
  const MAX_UI_DEPTH = cfg.maxUiDepth || 18;
  const MAX_DYNAMIC_NODES = cfg.maxDynamicSubtreeNodes || 512;
  const MAX_OBJ_DEPTH = cfg.maxInputObjectDepth || 16;
  const MAX_ARRAY_LEN = cfg.maxArrayLength || 256;
  const MAX_STRING_LEN = cfg.maxStringLength || 16384;
  const MAX_OBJECT_KEYS = cfg.maxObjectKeys || 128;
  const ALLOW_DERIVED_WRITE_MUTANT = Boolean(cfg.allowDerivedWriteForMutationTest);
  const PARTIAL_ROLLBACK_MUTANT = Boolean(cfg.partialRollbackForMutationTest);
  const REINIT_ON_PATCH_MUTANT = Boolean(cfg.reinitOnEveryPatchForMutationTest);
  const FIRST_CLICK_ONLY_MUTANT = Boolean(cfg.respondFirstClickOnlyForMutationTest);
  const COUNTER_ALWAYS_INIT_MUTANT = Boolean(cfg.counterAlwaysInitialForMutationTest);
  const ALLOW_REVOKED_EVENT_MUTANT = Boolean(cfg.allowRevokedEventForMutationTest);

  // ---------------------------------------------------------------------------
  // 1. Harden QuickJS Global Realm (disable eval / Function ctor / host globals)
  // ---------------------------------------------------------------------------
  const forbiddenCodeGen = function forbiddenDynamicCodeGen() {
    throw new TypeError("[IUI-RT-ABI-001] Dynamic code generation (eval / Function) is forbidden in QuickJS sandbox");
  };
  ObjectFreeze(forbiddenCodeGen);

  const ctorTargets = [
    Function.prototype,
    ObjectGetPrototypeOf(async function () {}),
    ObjectGetPrototypeOf(function* () {}),
    ObjectGetPrototypeOf(async function* () {}),
  ];
  for (let i = 0; i < ctorTargets.length; i += 1) {
    const proto = ctorTargets[i];
    if (proto) {
      try {
        ObjectDefineProperty(proto, "constructor", {
          value: forbiddenCodeGen,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      } catch (_) {}
    }
  }

  try {
    ObjectDefineProperty(globalThis, "eval", {
      value: forbiddenCodeGen,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch (_) {}

  try {
    ObjectDefineProperty(globalThis, "Function", {
      value: forbiddenCodeGen,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch (_) {}

  const FORBIDDEN_HOST_GLOBALS = [
    "window",
    "document",
    "self",
    "top",
    "parent",
    "frames",
    "navigator",
    "location",
    "history",
    "localStorage",
    "sessionStorage",
    "indexedDB",
    "caches",
    "cookieStore",
    "Cookie",
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "BroadcastChannel",
    "Worker",
    "SharedWorker",
    "MessageChannel",
    "postMessage",
    "importScripts",
    "process",
    "require",
    "Deno",
    "Bun",
  ];
  for (let i = 0; i < FORBIDDEN_HOST_GLOBALS.length; i += 1) {
    const gName = FORBIDDEN_HOST_GLOBALS[i];
    try {
      ObjectDefineProperty(globalThis, gName, {
        value: undefined,
        writable: false,
        enumerable: false,
        configurable: false,
      });
    } catch (_) {}
  }

  ObjectFreeze(Object.prototype);
  ObjectFreeze(Array.prototype);
  ObjectFreeze(Function.prototype);

  // ---------------------------------------------------------------------------
  // 2. Internal Sandbox State, Scopes, WeakMap Brands & Barrier/Tx Stacks
  // ---------------------------------------------------------------------------
  const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const ALLOWED_RESOURCE_KINDS = new Set([
    "catalog.sku",
    "catalog.snapshot",
    "media.product_image",
    "merchant.hours",
  ]);
  const ALLOWED_BARRIER_CONTEXTS = new Set(["PURE_DERIVED", "PURE_RENDER", "PURE_PROP"]);
  const ALLOWED_DELIVERY_MODES = new Set(["continuous_coalesceable", "discrete_barrier"]);
  const ARRAY_MUTATOR_METHODS = new Set([
    "push",
    "pop",
    "shift",
    "unshift",
    "splice",
    "sort",
    "reverse",
    "fill",
    "copyWithin",
  ]);

  const proxyToRawTarget = new WeakMap();
  const stateHandleBrand = new WeakMap();     // StateHandle -> stateDeclarationId
  const derivedHandleBrand = new WeakMap();   // DerivedHandle -> derivedDeclarationId
  const resourceHandleBrand = new WeakMap();  // ResourceHandle -> resourceId
  const eventDispatcherBrand = new WeakMap(); // Dispatcher -> { deliveryMode, handlerFn }
  const deepReadOnlyCache = new WeakMap();

  // Persistent tables across patches within this session VM
  const compiledFragments = new Map(); // fragmentId -> { kind, scopeId, fn }
  const retiredFragments = new Set();

  const committedStateValues = new Map();      // stateDeclarationId -> plain JSON value
  const initialStateValues = new Map();        // stateDeclarationId -> initial plain JSON value
  const stateHandles = new Map();              // stateDeclarationId -> StateHandle
  const stateInitCallCounts = new Map();       // stateDeclarationId -> number

  const derivedSlots = new Map();              // derivedId -> { depSet, dependencyIds, thunk, handle }
  const committedDerivedValues = new Map();    // derivedId -> plain JSON value
  const derivedErrors = new Map();             // derivedId -> { code, message }

  const resourceSlots = new Map();             // resourceId -> { kind, params, status, version, authoritative, data, errorCode, handle }
  const scopes = new Map();                    // scopeId -> { rawSymbols: Object(null), frozenView: Proxy, proxyObj: Object }

  const staticEventDispatchers = new Map();    // eventId -> { fragmentId, scopeId, deliveryMode, handlerFn }
  const dynamicEventsByOwnerFrag = new Map();  // renderFragmentId -> Map<eventId, { deliveryMode, handlerFn }>
  const revokedEventIds = new Set();

  let catalogListFrozen = ObjectFreeze([]);
  const catalogById = new Map();

  // Active execution context & transaction state
  let currentExecContext = "IDLE"; // "IDLE" | "INITIALIZATION" | "PURE_DERIVED" | "PURE_RENDER" | "PURE_PROP" | "EVENT_HANDLER"
  const readOnlyBarrierStack = [];
  let activeScopeLogicStaging = null;
  let activeDerivedEvalMeta = null; // { derivedId, allowedDeps: Set }
  let activeTx = null; // { stagedState: Map, dirtyStateIds: Set, stagedDerived: Map, batchDepth: number, firstDirtyOrder: string[], prevDynamicEventsBackup: Map | null }
  let activeRenderCapture = null; // { ownerFragmentId, eventsMap: Map, nodeCount: number }
  let totalCommittedClickCount = 0;

  function makeTaggedError(code, message) {
    const err = new Error("[" + code + "] " + message);
    err.iuiCode = code;
    return err;
  }

  function unwrapProxy(val) {
    let cur = val;
    while (cur !== null && typeof cur === "object" && proxyToRawTarget.has(cur)) {
      cur = proxyToRawTarget.get(cur);
    }
    return cur;
  }

  function cloneAndValidateSerializable(input, depth, seen, label) {
    const raw = unwrapProxy(input);
    if (raw === null || typeof raw === "boolean") {
      return raw;
    }
    if (typeof raw === "number") {
      if (!NumberIsFinite(raw)) {
        throw makeTaggedError("IUI-RT-VAL-005", "Non-finite number (" + String(raw) + ") in " + label);
      }
      return raw;
    }
    if (typeof raw === "string") {
      if (raw.length > MAX_STRING_LEN) {
        throw makeTaggedError("IUI-RT-BOUNDARY-013", "String exceeds maxStringLength (" + MAX_STRING_LEN + ") in " + label);
      }
      return raw;
    }
    if (typeof raw !== "object") {
      throw makeTaggedError("IUI-RT-EXEC-004", "Non-serializable value of type '" + (typeof raw) + "' in " + label);
    }
    if (
      stateHandleBrand.has(raw) ||
      derivedHandleBrand.has(raw) ||
      resourceHandleBrand.has(raw) ||
      eventDispatcherBrand.has(raw)
    ) {
      throw makeTaggedError("IUI-RT-EXEC-004", "Reactive handle or event dispatcher cannot be stored inside state in " + label);
    }
    if (depth > MAX_OBJ_DEPTH) {
      throw makeTaggedError("IUI-RT-BOUNDARY-013", "Object depth exceeds limit (" + MAX_OBJ_DEPTH + ") in " + label);
    }
    if (seen.has(raw)) {
      throw makeTaggedError("IUI-RT-BOUNDARY-013", "Circular reference rejected in " + label);
    }
    if (ArrayIsArray(raw)) {
      if (raw.length > MAX_ARRAY_LEN) {
        throw makeTaggedError("IUI-RT-BOUNDARY-013", "Array length (" + raw.length + ") exceeds limit (" + MAX_ARRAY_LEN + ") in " + label);
      }
      seen.add(raw);
      const arr = new Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        arr[i] = item === undefined ? null : cloneAndValidateSerializable(item, depth + 1, seen, label + "[" + i + "]");
      }
      seen.delete(raw);
      return arr;
    }
    const proto = ObjectGetPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
      throw makeTaggedError("IUI-RT-EXEC-004", "Non-plain object instance cannot be stored as serializable value in " + label);
    }
    if (ObjectGetOwnPropertySymbols(raw).length > 0) {
      throw makeTaggedError("IUI-RT-EXEC-004", "Symbol-keyed properties forbidden in " + label);
    }
    const keys = ObjectKeys(raw);
    if (keys.length > MAX_OBJECT_KEYS) {
      throw makeTaggedError("IUI-RT-BOUNDARY-013", "Object key count (" + keys.length + ") exceeds limit (" + MAX_OBJECT_KEYS + ") in " + label);
    }
    seen.add(raw);
    const out = {};
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (FORBIDDEN_PROTO_KEYS.has(k)) {
        seen.delete(raw);
        throw makeTaggedError("IUI-RT-BOUNDARY-013", "Forbidden prototype key '" + k + "' in " + label);
      }
      const v = raw[k];
      if (v !== undefined) {
        out[k] = cloneAndValidateSerializable(v, depth + 1, seen, label + "." + k);
      }
    }
    seen.delete(raw);
    return out;
  }

  function wrapDeepReadOnly(val, ownerLabel) {
    if (val === null || typeof val !== "object") {
      return val;
    }
    const raw = unwrapProxy(val);
    if (deepReadOnlyCache.has(raw)) {
      return deepReadOnlyCache.get(raw);
    }
    const rejectWrite = function () {
      throw makeTaggedError(
        readOnlyBarrierStack.length > 0 ? "IUI-RT-BARRIER-006" : "IUI-RT-ABI-001",
        "Cannot mutate read-only value '" + ownerLabel + "'",
      );
    };
    const proxy = new Proxy(raw, {
      get(target, prop) {
        if (ArrayIsArray(target) && typeof prop === "string" && ARRAY_MUTATOR_METHODS.has(prop)) {
          return rejectWrite;
        }
        const v = target[prop];
        if (v !== null && typeof v === "object") {
          return wrapDeepReadOnly(v, ownerLabel + "." + String(prop));
        }
        return v;
      },
      set: rejectWrite,
      deleteProperty: rejectWrite,
      defineProperty: rejectWrite,
      setPrototypeOf: rejectWrite,
    });
    proxyToRawTarget.set(proxy, raw);
    deepReadOnlyCache.set(raw, proxy);
    return proxy;
  }

  // ---------------------------------------------------------------------------
  // 3. Reactive State Slot Subgraph Proxy (Read-Only Barrier + CoW Transaction)
  // ---------------------------------------------------------------------------
  function readRawStateSlot(slotId) {
    if (COUNTER_ALWAYS_INIT_MUTANT && initialStateValues.has(slotId)) {
      return initialStateValues.get(slotId);
    }
    if (activeTx && activeTx.stagedState.has(slotId)) {
      return activeTx.stagedState.get(slotId);
    }
    return committedStateValues.get(slotId);
  }

  function resolvePathOnPlain(rootVal, path) {
    let cur = rootVal;
    for (let i = 0; i < path.length; i += 1) {
      if (cur === null || typeof cur !== "object") return undefined;
      cur = cur[path[i]];
    }
    return cur;
  }

  function ensureCowContainerInActiveTx(slotId, path) {
    if (readOnlyBarrierStack.length > 0 && !ALLOW_DERIVED_WRITE_MUTANT) {
      const topBarrier = readOnlyBarrierStack[readOnlyBarrierStack.length - 1];
      throw makeTaggedError(
        "IUI-RT-BARRIER-006",
        "Read-only write barrier violation in " + topBarrier + ": illegal nested mutation on state '" + slotId + "'",
      );
    }
    if (!activeTx && !(readOnlyBarrierStack.length > 0 && ALLOW_DERIVED_WRITE_MUTANT)) {
      throw makeTaggedError(
        "IUI-RT-TX-007",
        "State '" + slotId + "' cannot be mutated outside an active event transaction",
      );
    }
    if (!activeTx) {
      // Only reachable when ALLOW_DERIVED_WRITE_MUTANT === true in mutation tests
      const directRoot = cloneAndValidateSerializable(committedStateValues.get(slotId), 0, new Set(), slotId);
      committedStateValues.set(slotId, directRoot);
      return resolvePathOnPlain(directRoot, path);
    }

    let rootCopy;
    if (activeTx.stagedState.has(slotId)) {
      rootCopy = activeTx.stagedState.get(slotId);
    } else {
      rootCopy = cloneAndValidateSerializable(committedStateValues.get(slotId), 0, new Set(), slotId);
      activeTx.stagedState.set(slotId, rootCopy);
    }
    if (!activeTx.dirtyStateIds.has(slotId)) {
      activeTx.dirtyStateIds.add(slotId);
      activeTx.firstDirtyOrder.push(slotId);
    }

    let cur = rootCopy;
    for (let i = 0; i < path.length; i += 1) {
      const seg = path[i];
      const next = cur[seg];
      const clonedChild = ArrayIsArray(next) ? next.slice() : Object.assign({}, next);
      cur[seg] = clonedChild;
      cur = clonedChild;
    }
    return cur;
  }

  function wrapStateSubgraph(slotId, path, currentObj) {
    if (currentObj === null || typeof currentObj !== "object") {
      return currentObj;
    }
    const raw = unwrapProxy(currentObj);
    const proxy = new Proxy(raw, {
      get(target, prop) {
        const liveTarget = resolvePathOnPlain(readRawStateSlot(slotId), path) ?? target;
        if (ArrayIsArray(liveTarget) && typeof prop === "string" && ARRAY_MUTATOR_METHODS.has(prop)) {
          return function transactionalArrayMutator() {
            const mutableArr = ensureCowContainerInActiveTx(slotId, path);
            const cleanArgs = new Array(arguments.length);
            for (let i = 0; i < arguments.length; i += 1) {
              const a = arguments[i];
              if (prop === "sort" && typeof a === "function") {
                cleanArgs[i] = a;
              } else {
                cleanArgs[i] = a === undefined ? undefined : cloneAndValidateSerializable(a, path.length + 1, new Set(), slotId);
              }
            }
            const res = Array.prototype[prop].apply(mutableArr, cleanArgs);
            // Re-validate full array size/depth after mutator
            cloneAndValidateSerializable(readRawStateSlot(slotId), 0, new Set(), slotId);
            return wrapStateSubgraph(slotId, path, res);
          };
        }
        const val = liveTarget[prop];
        if (val !== null && typeof val === "object" && typeof prop !== "symbol") {
          return wrapStateSubgraph(slotId, path.concat([String(prop)]), val);
        }
        return val;
      },
      set(_target, prop, newVal) {
        if (typeof prop === "symbol" || FORBIDDEN_PROTO_KEYS.has(String(prop))) {
          throw makeTaggedError("IUI-RT-BOUNDARY-013", "Forbidden property write '" + String(prop) + "' on state '" + slotId + "'");
        }
        const mutableContainer = ensureCowContainerInActiveTx(slotId, path);
        const cleanVal = newVal === undefined
          ? null
          : cloneAndValidateSerializable(newVal, path.length + 1, new Set(), slotId + "." + String(prop));
        mutableContainer[prop] = cleanVal;
        cloneAndValidateSerializable(readRawStateSlot(slotId), 0, new Set(), slotId);
        return true;
      },
      deleteProperty(_target, prop) {
        const mutableContainer = ensureCowContainerInActiveTx(slotId, path);
        delete mutableContainer[prop];
        return true;
      },
      defineProperty() {
        throw makeTaggedError("IUI-RT-ABI-001", "Object.defineProperty on reactive state is forbidden");
      },
      setPrototypeOf() {
        throw makeTaggedError("IUI-RT-ABI-001", "Object.setPrototypeOf on reactive state is forbidden");
      },
    });
    proxyToRawTarget.set(proxy, raw);
    return proxy;
  }

  function recordReactiveRead(depId) {
    if (activeDerivedEvalMeta && !activeDerivedEvalMeta.allowedDeps.has(depId)) {
      throw makeTaggedError(
        "IUI-RT-DEP-003",
        "Undeclared runtime reactive dependency '" + depId + "' read while evaluating derived '" + activeDerivedEvalMeta.derivedId + "'",
      );
    }
  }

  function createOrGetStateHandle(slotId) {
    if (stateHandles.has(slotId)) {
      return stateHandles.get(slotId);
    }
    const handle = ObjectCreate(null);
    ObjectDefineProperty(handle, "value", {
      enumerable: true,
      configurable: false,
      get() {
        recordReactiveRead(slotId);
        const cur = readRawStateSlot(slotId);
        return wrapStateSubgraph(slotId, [], cur);
      },
      set(nextVal) {
        if (readOnlyBarrierStack.length > 0 && !ALLOW_DERIVED_WRITE_MUTANT) {
          const topBarrier = readOnlyBarrierStack[readOnlyBarrierStack.length - 1];
          throw makeTaggedError(
            "IUI-RT-BARRIER-006",
            "Read-only write barrier violation in " + topBarrier + ": cannot assign state '" + slotId + ".value'",
          );
        }
        if (!activeTx) {
          if (readOnlyBarrierStack.length > 0 && ALLOW_DERIVED_WRITE_MUTANT) {
            const clonedDirect = cloneAndValidateSerializable(nextVal, 0, new Set(), slotId);
            committedStateValues.set(slotId, clonedDirect);
            return;
          }
          throw makeTaggedError(
            "IUI-RT-TX-007",
            "Cannot assign state '" + slotId + ".value' outside an active event transaction (context=" + currentExecContext + ")",
          );
        }
        const cloned = cloneAndValidateSerializable(nextVal, 0, new Set(), slotId);
        activeTx.stagedState.set(slotId, cloned);
        if (!activeTx.dirtyStateIds.has(slotId)) {
          activeTx.dirtyStateIds.add(slotId);
          activeTx.firstDirtyOrder.push(slotId);
        }
      },
    });
    ObjectFreeze(handle);
    stateHandleBrand.set(handle, slotId);
    stateHandles.set(slotId, handle);
    return handle;
  }

  function createDerivedHandle(derivedId) {
    const handle = ObjectCreate(null);
    ObjectDefineProperty(handle, "value", {
      enumerable: true,
      configurable: false,
      get() {
        recordReactiveRead(derivedId);
        if (derivedErrors.has(derivedId) && !(activeTx && activeTx.stagedDerived.has(derivedId))) {
          if (!committedDerivedValues.has(derivedId)) {
            const errInfo = derivedErrors.get(derivedId);
            throw makeTaggedError(errInfo.code, errInfo.message);
          }
        }
        const cur = activeTx && activeTx.stagedDerived.has(derivedId)
          ? activeTx.stagedDerived.get(derivedId)
          : committedDerivedValues.get(derivedId);
        return wrapDeepReadOnly(cur, derivedId);
      },
      set() {
        throw makeTaggedError(
          readOnlyBarrierStack.length > 0 ? "IUI-RT-BARRIER-006" : "IUI-RT-ABI-001",
          "Derived slot '" + derivedId + ".value' is strictly read-only",
        );
      },
    });
    ObjectFreeze(handle);
    derivedHandleBrand.set(handle, derivedId);
    return handle;
  }

  function createResourceHandle(resourceId) {
    const handle = ObjectCreate(null);
    const defineRo = (propName, getter) => {
      ObjectDefineProperty(handle, propName, {
        enumerable: true,
        configurable: false,
        get: getter,
        set() {
          throw makeTaggedError("IUI-RT-ABI-001", "Resource handle '" + resourceId + "." + propName + "' is strictly read-only");
        },
      });
    };
    defineRo("resourceId", () => resourceId);
    defineRo("kind", () => {
      const rec = resourceSlots.get(resourceId);
      return rec ? rec.kind : "catalog.sku";
    });
    defineRo("status", () => {
      const rec = resourceSlots.get(resourceId);
      return rec ? rec.status : "pending";
    });
    defineRo("version", () => {
      const rec = resourceSlots.get(resourceId);
      return rec ? rec.version : 0;
    });
    defineRo("data", () => {
      const rec = resourceSlots.get(resourceId);
      return rec ? wrapDeepReadOnly(rec.data, resourceId + ".data") : null;
    });
    defineRo("error", () => {
      const rec = resourceSlots.get(resourceId);
      return rec && rec.errorCode ? rec.errorCode : null;
    });
    ObjectFreeze(handle);
    resourceHandleBrand.set(handle, resourceId);
    return handle;
  }

  function serializeResourceView(resourceId) {
    const rec = resourceSlots.get(resourceId);
    if (!rec) {
      return {
        __iuiResourceRef: true,
        resourceId,
        kind: "catalog.sku",
        status: "unbound",
        resourceVersion: 0,
        authoritative: true,
        readOnly: true,
        params: {},
        data: null,
      };
    }
    const view = {
      __iuiResourceRef: true,
      resourceId,
      kind: rec.kind,
      status: rec.status,
      resourceVersion: rec.version,
      authoritative: rec.authoritative,
      readOnly: true,
      params: rec.params,
      data: rec.data,
    };
    if (rec.errorCode) {
      view.errorCode = rec.errorCode;
    }
    return view;
  }

  // ---------------------------------------------------------------------------
  // 4. Scope Containers (doc_scope & block_scope)
  // ---------------------------------------------------------------------------
  function getOrCreateScopeRecord(scopeId, allowExport) {
    let rec = scopes.get(scopeId);
    if (!rec) {
      const rawSymbols = ObjectCreate(null);
      const rejectSymbolMutation = function () {
        throw makeTaggedError("IUI-RT-ABI-001", "Scope symbols dictionary '" + scopeId + ".symbols' is read-only");
      };
      const symbolsProxy = new Proxy(rawSymbols, {
        get(target, prop) {
          return target[prop];
        },
        set: rejectSymbolMutation,
        deleteProperty: rejectSymbolMutation,
        defineProperty: rejectSymbolMutation,
        setPrototypeOf: rejectSymbolMutation,
      });

      const docObj = ObjectCreate(null);
      ObjectDefineProperty(docObj, "symbols", {
        enumerable: true,
        configurable: false,
        get() {
          return symbolsProxy;
        },
      });
      ObjectFreeze(docObj);

      const blockObj = ObjectCreate(null);
      ObjectDefineProperty(blockObj, "symbols", {
        enumerable: true,
        configurable: false,
        get() {
          return symbolsProxy;
        },
      });
      ObjectDefineProperty(blockObj, "exportSymbols", {
        enumerable: true,
        configurable: false,
        writable: false,
        value: function exportSymbols(exportedRecord) {
          if (arguments.length !== 1) {
            throw makeTaggedError("IUI-RT-ABI-001", "block_scope.exportSymbols requires exactly 1 argument");
          }
          if (currentExecContext !== "INITIALIZATION" || !activeScopeLogicStaging) {
            throw makeTaggedError("IUI-RT-ABI-001", "block_scope.exportSymbols is only allowed during INITIALIZATION");
          }
          if (!exportedRecord || typeof exportedRecord !== "object" || ArrayIsArray(exportedRecord)) {
            throw makeTaggedError("IUI-RT-ABI-001", "block_scope.exportSymbols requires a plain object record");
          }
          const keys = ObjectKeys(exportedRecord);
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];
            if (FORBIDDEN_PROTO_KEYS.has(k)) {
              throw makeTaggedError("IUI-RT-ABI-001", "Forbidden symbol export name '" + k + "'");
            }
            const symVal = exportedRecord[k];
            // Plain constants / arrays exported from scope_logic are wrapped read-only if not functions/handles
            if (
              symVal !== null &&
              typeof symVal === "object" &&
              !stateHandleBrand.has(symVal) &&
              !derivedHandleBrand.has(symVal) &&
              !resourceHandleBrand.has(symVal) &&
              !eventDispatcherBrand.has(symVal)
            ) {
              activeScopeLogicStaging.exports[k] = wrapDeepReadOnly(
                cloneAndValidateSerializable(symVal, 0, new Set(), "exportSymbols." + k),
                scopeId + "." + k,
              );
            } else {
              activeScopeLogicStaging.exports[k] = symVal;
            }
          }
        },
      });
      ObjectFreeze(blockObj);

      rec = { rawSymbols, symbolsProxy, docObj, blockObj };
      scopes.set(scopeId, rec);
    }
    return allowExport ? rec.blockObj : rec.docObj;
  }

  // ---------------------------------------------------------------------------
  // 5. Authoritative runtime_bridge (iui-runtime-abi/1.0)
  // ---------------------------------------------------------------------------
  const catalogNamespace = ObjectCreate(null);
  ObjectDefineProperty(catalogNamespace, "get", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function get(skuId) {
      if (arguments.length !== 1 || typeof skuId !== "string") {
        throw makeTaggedError("IUI-RT-ABI-001", "catalog.get(skuId) requires exactly 1 string argument");
      }
      const item = catalogById.get(skuId);
      return item ? wrapDeepReadOnly(item, "catalog." + skuId) : null;
    },
  });
  ObjectDefineProperty(catalogNamespace, "list", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function list() {
      if (arguments.length !== 0) {
        throw makeTaggedError("IUI-RT-ABI-001", "catalog.list() accepts 0 arguments");
      }
      return catalogListFrozen;
    },
  });
  ObjectDefineProperty(catalogNamespace, "items", {
    enumerable: true,
    configurable: false,
    get() {
      return catalogListFrozen;
    },
  });
  ObjectFreeze(catalogNamespace);

  function evaluateDerivedSlotInternal(derivedId, targetMap) {
    const slot = derivedSlots.get(derivedId);
    if (!slot) return;
    const prevContext = currentExecContext;
    const prevDerivedMeta = activeDerivedEvalMeta;
    currentExecContext = "PURE_DERIVED";
    activeDerivedEvalMeta = { derivedId, allowedDeps: slot.depSet };
    try {
      const rawVal = slot.thunk();
      const cleanVal = rawVal === undefined
        ? null
        : cloneAndValidateSerializable(rawVal, 0, new Set(), derivedId);
      targetMap.set(derivedId, cleanVal);
      derivedErrors.delete(derivedId);
    } catch (err) {
      const code = err && err.iuiCode ? err.iuiCode : "IUI-RT-EXEC-004";
      const message = err && err.message ? String(err.message) : String(err);
      derivedErrors.set(derivedId, { code, message });
      throw makeTaggedError(code, message);
    } finally {
      activeDerivedEvalMeta = prevDerivedMeta;
      currentExecContext = prevContext;
    }
  }

  function normalizeDynamicChildren(childrenInput, depth, outList) {
    if (!ArrayIsArray(childrenInput)) return;
    for (let i = 0; i < childrenInput.length; i += 1) {
      const ch = childrenInput[i];
      if (ch === null || ch === undefined || typeof ch === "boolean") {
        continue;
      }
      if (ArrayIsArray(ch)) {
        normalizeDynamicChildren(ch, depth, outList);
        continue;
      }
      if (typeof ch === "string") {
        if (ch.length > MAX_STRING_LEN) {
          throw makeTaggedError("IUI-RT-VAL-005", "Dynamic text child exceeds maxStringLength (" + MAX_STRING_LEN + ")");
        }
        outList.push({ __iuiVNode: "text", textContent: ch });
        continue;
      }
      if (typeof ch === "number") {
        if (!NumberIsFinite(ch)) {
          throw makeTaggedError("IUI-RT-VAL-005", "Non-finite number (" + String(ch) + ") in JSX child output");
        }
        outList.push({ __iuiVNode: "text", textContent: String(ch) });
        continue;
      }
      if (typeof ch === "object" && (ch.__iuiVNode === "element" || ch.__iuiVNode === "fragment")) {
        if (depth > MAX_UI_DEPTH) {
          throw makeTaggedError("IUI-RT-VAL-005", "Dynamic UI subtree exceeds maxUiDepth (" + MAX_UI_DEPTH + ")");
        }
        outList.push(ch);
        continue;
      }
      throw makeTaggedError("IUI-RT-VAL-005", "Invalid dynamic JSX child value of type '" + (typeof ch) + "'");
    }
  }

  function measureVNodeMaxDepth(vnode) {
    if (!vnode || typeof vnode !== "object") return 0;
    if (vnode.__iuiVNode === "text") return 1;
    let maxChild = 0;
    const chs = vnode.children || [];
    for (let i = 0; i < chs.length; i += 1) {
      const d = measureVNodeMaxDepth(chs[i]);
      if (d > maxChild) maxChild = d;
    }
    return (vnode.__iuiVNode === "fragment" ? 0 : 1) + maxChild;
  }

  const runtimeBridge = ObjectCreate(null);

  ObjectDefineProperty(runtimeBridge, "ensureStateSlot", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function ensureStateSlot(stateDeclarationId, initThunk, options) {
      if (arguments.length !== 3) {
        throw makeTaggedError("IUI-RT-ABI-001", "ensureStateSlot requires exactly 3 arguments");
      }
      if (currentExecContext !== "INITIALIZATION" || !activeScopeLogicStaging) {
        throw makeTaggedError("IUI-RT-ABI-001", "ensureStateSlot is only permitted in INITIALIZATION context");
      }
      if (
        typeof stateDeclarationId !== "string" ||
        stateDeclarationId.length === 0 ||
        typeof initThunk !== "function" ||
        !options ||
        typeof options !== "object" ||
        options.initOnce !== true
      ) {
        throw makeTaggedError("IUI-RT-ABI-001", "ensureStateSlot invalid argument contract");
      }

      if (committedStateValues.has(stateDeclarationId) && !REINIT_ON_PATCH_MUTANT) {
        // INIT_ONCE_PRESERVE_USER_STATE: return existing handle without invoking initThunk!
        return createOrGetStateHandle(stateDeclarationId);
      }

      const prevCount = stateInitCallCounts.get(stateDeclarationId) || 0;
      stateInitCallCounts.set(stateDeclarationId, prevCount + 1);

      // Disallow side-effect writes to other states inside initThunk
      readOnlyBarrierStack.push("INITIALIZATION_THUNK");
      let rawInit;
      try {
        rawInit = initThunk();
      } finally {
        readOnlyBarrierStack.pop();
      }
      const cleanInit = cloneAndValidateSerializable(rawInit, 0, new Set(), stateDeclarationId);
      if (!committedStateValues.has(stateDeclarationId)) {
        activeScopeLogicStaging.newStateIds.push(stateDeclarationId);
      }
      if (!initialStateValues.has(stateDeclarationId)) {
        initialStateValues.set(stateDeclarationId, cloneAndValidateSerializable(cleanInit, 0, new Set(), stateDeclarationId));
      }
      committedStateValues.set(stateDeclarationId, cleanInit);
      return createOrGetStateHandle(stateDeclarationId);
    },
  });

  ObjectDefineProperty(runtimeBridge, "defineDerivedSlot", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function defineDerivedSlot(derivedDeclarationId, dependencyIds, computeWithBarrierThunk) {
      if (arguments.length !== 3) {
        throw makeTaggedError("IUI-RT-ABI-001", "defineDerivedSlot requires exactly 3 arguments");
      }
      if (currentExecContext !== "INITIALIZATION" || !activeScopeLogicStaging) {
        throw makeTaggedError("IUI-RT-ABI-001", "defineDerivedSlot is only permitted in INITIALIZATION context");
      }
      if (
        typeof derivedDeclarationId !== "string" ||
        derivedDeclarationId.length === 0 ||
        !ArrayIsArray(dependencyIds) ||
        typeof computeWithBarrierThunk !== "function"
      ) {
        throw makeTaggedError("IUI-RT-ABI-001", "defineDerivedSlot invalid argument contract");
      }

      const depList = [];
      const depSet = new Set();
      for (let i = 0; i < dependencyIds.length; i += 1) {
        const d = dependencyIds[i];
        if (typeof d !== "string") {
          throw makeTaggedError("IUI-RT-ABI-001", "defineDerivedSlot dependencyIds must be strings");
        }
        if (d === derivedDeclarationId) {
          throw makeTaggedError("IUI-RT-DEP-003", "Self-referential derived cycle on '" + derivedDeclarationId + "'");
        }
        depList.push(d);
        depSet.add(d);
      }

      // Detect transitive derived cycles at registration time
      const visited = new Set([derivedDeclarationId]);
      const stack = depList.slice();
      while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === derivedDeclarationId) {
          throw makeTaggedError("IUI-RT-DEP-003", "Cyclic derived dependency detected involving '" + derivedDeclarationId + "'");
        }
        if (!visited.has(cur)) {
          visited.add(cur);
          const up = derivedSlots.get(cur);
          if (up) {
            for (let i = 0; i < up.dependencyIds.length; i += 1) {
              stack.push(up.dependencyIds[i]);
            }
          }
        }
      }

      const existing = derivedSlots.get(derivedDeclarationId);
      const handle = existing ? existing.handle : createDerivedHandle(derivedDeclarationId);
      if (!existing) {
        activeScopeLogicStaging.newDerivedIds.push(derivedDeclarationId);
      }
      derivedSlots.set(derivedDeclarationId, {
        dependencyIds: depList,
        depSet,
        thunk: computeWithBarrierThunk,
        handle,
      });

      try {
        evaluateDerivedSlotInternal(derivedDeclarationId, committedDerivedValues);
      } catch (err) {
        // Record diagnostic in staging without crashing if isolated, UNLESS it's a cycle/ABI violation
        activeScopeLogicStaging.derivedInitDiagnostics.push({
          derivedDeclarationId,
          code: err && err.iuiCode ? err.iuiCode : "IUI-RT-EXEC-004",
          message: err && err.message ? String(err.message) : String(err),
        });
      }
      return handle;
    },
  });

  ObjectDefineProperty(runtimeBridge, "bindResourceSlot", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function bindResourceSlot(resourceId, resourceKind, normalizedParameters) {
      if (arguments.length !== 3) {
        throw makeTaggedError("IUI-RT-ABI-001", "bindResourceSlot requires exactly 3 arguments");
      }
      if (currentExecContext !== "INITIALIZATION" || !activeScopeLogicStaging) {
        throw makeTaggedError("IUI-RT-ABI-001", "bindResourceSlot is only permitted in INITIALIZATION context");
      }
      if (
        typeof resourceId !== "string" ||
        resourceId.length === 0 ||
        typeof resourceKind !== "string" ||
        !ALLOWED_RESOURCE_KINDS.has(resourceKind) ||
        !normalizedParameters ||
        typeof normalizedParameters !== "object" ||
        ArrayIsArray(normalizedParameters)
      ) {
        throw makeTaggedError("IUI-RT-ABI-001", "bindResourceSlot invalid argument contract");
      }
      const cleanParams = cloneAndValidateSerializable(normalizedParameters, 0, new Set(), resourceId + ".params");
      const existing = resourceSlots.get(resourceId);
      if (existing) {
        // Preserve already-arrived host resource data if prefetch resolved before scope_logic!
        existing.kind = resourceKind;
        existing.params = cleanParams;
        existing.authoritative = resourceKind !== "media.product_image";
        return existing.handle;
      }
      const handle = createResourceHandle(resourceId);
      resourceSlots.set(resourceId, {
        kind: resourceKind,
        params: cleanParams,
        status: "pending",
        version: 0,
        authoritative: resourceKind !== "media.product_image",
        data: null,
        errorCode: null,
        handle,
      });
      activeScopeLogicStaging.newResourceIds.push(resourceId);
      return handle;
    },
  });

  ObjectDefineProperty(runtimeBridge, "withReadOnlyBarrier", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function withReadOnlyBarrier(context, computeThunk) {
      if (arguments.length !== 2) {
        throw makeTaggedError("IUI-RT-ABI-001", "withReadOnlyBarrier requires exactly 2 arguments");
      }
      if (typeof context !== "string" || !ALLOWED_BARRIER_CONTEXTS.has(context) || typeof computeThunk !== "function") {
        throw makeTaggedError("IUI-RT-ABI-001", "withReadOnlyBarrier invalid argument contract");
      }
      if (currentExecContext === "EVENT_HANDLER") {
        throw makeTaggedError("IUI-RT-ABI-001", "withReadOnlyBarrier is not permitted directly inside EVENT_HANDLER context");
      }
      readOnlyBarrierStack.push(context);
      try {
        return computeThunk();
      } finally {
        readOnlyBarrierStack.pop();
      }
    },
  });

  ObjectDefineProperty(runtimeBridge, "createEventTransaction", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function createEventTransaction(deliveryMode, handlerFn) {
      if (arguments.length !== 2) {
        throw makeTaggedError("IUI-RT-ABI-001", "createEventTransaction requires exactly 2 arguments");
      }
      if (typeof deliveryMode !== "string" || !ALLOWED_DELIVERY_MODES.has(deliveryMode) || typeof handlerFn !== "function") {
        throw makeTaggedError("IUI-RT-ABI-001", "createEventTransaction invalid argument contract");
      }
      // Return a non-callable branded frozen object so model code inside pure contexts cannot directly invoke it to open a transaction
      const dispatcher = ObjectCreate(null);
      ObjectDefineProperty(dispatcher, "deliveryMode", {
        value: deliveryMode,
        enumerable: true,
        writable: false,
        configurable: false,
      });
      ObjectFreeze(dispatcher);
      eventDispatcherBrand.set(dispatcher, { deliveryMode, handlerFn });
      return dispatcher;
    },
  });

  ObjectDefineProperty(runtimeBridge, "batch", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function batch(mutatorFn) {
      if (arguments.length !== 1 || typeof mutatorFn !== "function") {
        throw makeTaggedError("IUI-RT-ABI-001", "batch(mutatorFn) requires exactly 1 function argument");
      }
      if (readOnlyBarrierStack.length > 0) {
        const topBarrier = readOnlyBarrierStack[readOnlyBarrierStack.length - 1];
        throw makeTaggedError(
          "IUI-RT-BARRIER-006",
          "Read-only write barrier violation: cannot start batch() write transaction from " + topBarrier,
        );
      }
      if (!activeTx || currentExecContext !== "EVENT_HANDLER") {
        throw makeTaggedError("IUI-RT-TX-007", "batch() can only be invoked during an active EVENT_HANDLER transaction");
      }
      activeTx.batchDepth += 1;
      try {
        mutatorFn();
      } finally {
        activeTx.batchDepth -= 1;
      }
    },
  });

  ObjectDefineProperty(runtimeBridge, "createElement", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function createElement(componentType, descriptor, children) {
      if (arguments.length !== 3) {
        throw makeTaggedError("IUI-RT-ABI-001", "createElement requires exactly 3 arguments");
      }
      if (typeof componentType !== "string" || componentType.length === 0 || !descriptor || typeof descriptor !== "object") {
        throw makeTaggedError("IUI-RT-ABI-001", "createElement invalid argument contract");
      }
      if (activeRenderCapture) {
        activeRenderCapture.nodeCount += 1;
        if (activeRenderCapture.nodeCount > MAX_DYNAMIC_NODES) {
          throw makeTaggedError(
            "IUI-RT-VAL-005",
            "Dynamic JSX subtree node count (" + activeRenderCapture.nodeCount + ") exceeds limit (" + MAX_DYNAMIC_NODES + ")",
          );
        }
      }

      const parentScopePath = typeof descriptor.parentScopePath === "string" ? descriptor.parentScopePath : "dyn";
      const rawKey = descriptor.key;
      let localKey = null;
      if (rawKey !== null && rawKey !== undefined) {
        if (typeof rawKey !== "string" && typeof rawKey !== "number") {
          throw makeTaggedError("IUI-RT-VAL-005", "JSX key must be string, number, or null");
        }
        if (typeof rawKey === "number" && !NumberIsFinite(rawKey)) {
          throw makeTaggedError("IUI-RT-VAL-005", "JSX numeric key must be finite");
        }
        localKey = String(rawKey);
      }

      const provisionalSeq = activeRenderCapture ? activeRenderCapture.nodeCount : 0;
      const nodeId = parentScopePath + "/" + componentType + ":#prov:" + String(provisionalSeq);

      const cleanProps = {};
      const cleanEvents = {};
      const rawProps = descriptor.props && typeof descriptor.props === "object" ? descriptor.props : {};
      const propKeys = ObjectKeys(rawProps);

      for (let i = 0; i < propKeys.length; i += 1) {
        const pk = propKeys[i];
        if (FORBIDDEN_PROTO_KEYS.has(pk)) {
          throw makeTaggedError("IUI-RT-BOUNDARY-013", "Forbidden prop key '" + pk + "'");
        }
        const pv = rawProps[pk];
        if (pv === undefined) continue;
        const unwrappedPv = unwrapProxy(pv);
        if (pk === "bind" && unwrappedPv && typeof unwrappedPv === "object" && stateHandleBrand.has(unwrappedPv)) {
          const boundStateId = stateHandleBrand.get(unwrappedPv);
          const curVal = cloneAndValidateSerializable(readRawStateSlot(boundStateId), 0, new Set(), nodeId + ".bind");
          if (componentType === "Checkbox" || componentType === "Switch") {
            if (cleanProps.checked === undefined) cleanProps.checked = Boolean(curVal);
          } else if (cleanProps.value === undefined) {
            cleanProps.value = curVal;
          }
          const bindDeliveryMode = (componentType === "Slider" || componentType === "Input")
            ? "continuous_coalesceable"
            : "discrete_barrier";
          const bindEventId = nodeId + ":dynBind:onChange";
          if (activeRenderCapture) {
            const stateHandleRef = createOrGetStateHandle(boundStateId);
            activeRenderCapture.eventsMap.set(bindEventId, {
              deliveryMode: bindDeliveryMode,
              handlerFn: function boundStateSetter(nextVal) {
                stateHandleRef.value = nextVal;
              },
            });
          }
          cleanEvents.onChange = {
            eventId: bindEventId,
            eventName: "onChange",
            deliveryMode: bindDeliveryMode,
            ready: true,
            origin: "state_bind",
          };
        } else if (unwrappedPv && typeof unwrappedPv === "object" && resourceHandleBrand.has(unwrappedPv)) {
          const resId = resourceHandleBrand.get(unwrappedPv);
          cleanProps[pk] = serializeResourceView(resId);
          if (activeRenderCapture) {
            activeRenderCapture.referencedResourceIds.push(resId);
          }
        } else {
          cleanProps[pk] = cloneAndValidateSerializable(pv, 0, new Set(), nodeId + ".props." + pk);
        }
      }

      const rawEvents = descriptor.events && typeof descriptor.events === "object" ? descriptor.events : {};
      const evKeys = ObjectKeys(rawEvents);
      for (let i = 0; i < evKeys.length; i += 1) {
        const evName = evKeys[i];
        const disp = rawEvents[evName];
        if (!disp || typeof disp !== "object" || !eventDispatcherBrand.has(disp)) {
          throw makeTaggedError("IUI-RT-ABI-001", "Event '" + evName + "' on <" + componentType + "> must be wrapped in createEventTransaction");
        }
        const meta = eventDispatcherBrand.get(disp);
        const dynEventId = nodeId + ":dynEvent:" + evName;
        if (activeRenderCapture) {
          activeRenderCapture.eventsMap.set(dynEventId, {
            deliveryMode: meta.deliveryMode,
            handlerFn: meta.handlerFn,
          });
        }
        cleanEvents[evName] = {
          eventId: dynEventId,
          eventName: evName,
          deliveryMode: meta.deliveryMode,
          ready: true,
          origin: "dynamic_element",
        };
      }

      const normalizedChildren = [];
      normalizeDynamicChildren(children, 1, normalizedChildren);
      const vnode = {
        __iuiVNode: "element",
        nodeId,
        parentScopePath,
        componentType,
        localKey,
        props: cleanProps,
        events: cleanEvents,
        children: normalizedChildren,
      };
      if (measureVNodeMaxDepth(vnode) > MAX_UI_DEPTH) {
        throw makeTaggedError("IUI-RT-VAL-005", "Dynamic UI element subtree exceeds maxUiDepth (" + MAX_UI_DEPTH + ")");
      }
      return vnode;
    },
  });

  ObjectDefineProperty(runtimeBridge, "createFragment", {
    enumerable: true,
    configurable: false,
    writable: false,
    value: function createFragment(children) {
      if (arguments.length !== 1 || !ArrayIsArray(children)) {
        throw makeTaggedError("IUI-RT-ABI-001", "createFragment(children) requires 1 array argument");
      }
      const normalizedChildren = [];
      normalizeDynamicChildren(children, 1, normalizedChildren);
      const fragNode = {
        __iuiVNode: "fragment",
        children: normalizedChildren,
      };
      if (measureVNodeMaxDepth(fragNode) > MAX_UI_DEPTH) {
        throw makeTaggedError("IUI-RT-VAL-005", "Dynamic JSX fragment exceeds maxUiDepth (" + MAX_UI_DEPTH + ")");
      }
      return fragNode;
    },
  });

  ObjectDefineProperty(runtimeBridge, "catalog", {
    enumerable: true,
    configurable: false,
    get() {
      return catalogNamespace;
    },
  });

  ObjectFreeze(runtimeBridge);

  // ---------------------------------------------------------------------------
  // 6. Coordinator Dispatch Closure Returned to Worker TypeScript Host
  // ---------------------------------------------------------------------------
  function rerootDynamicSubtree(vnode, actualParentScopePath, ordinalInParent, capture) {
    if (!vnode || typeof vnode !== "object") return;
    if (vnode.__iuiVNode === "element") {
      const keySeg = vnode.localKey !== null && vnode.localKey !== undefined
        ? String(vnode.localKey)
        : String(ordinalInParent);
      const nextNodeId = actualParentScopePath + "/" + vnode.componentType + ":" + keySeg;
      if (nextNodeId !== vnode.nodeId) {
        const evObj = vnode.events || {};
        const evNames = ObjectKeys(evObj);
        for (let i = 0; i < evNames.length; i += 1) {
          const evName = evNames[i];
          const evRef = evObj[evName];
          if (!evRef) continue;
          const oldEvId = evRef.eventId;
          const suffix = evRef.origin === "state_bind" ? (":dynBind:" + evName) : (":dynEvent:" + evName);
          const nextEvId = nextNodeId + suffix;
          if (capture && capture.eventsMap.has(oldEvId)) {
            const handlerEntry = capture.eventsMap.get(oldEvId);
            capture.eventsMap.delete(oldEvId);
            capture.eventsMap.set(nextEvId, handlerEntry);
          }
          evRef.eventId = nextEvId;
        }
        vnode.parentScopePath = actualParentScopePath;
        vnode.nodeId = nextNodeId;
      }
      const chs = vnode.children || [];
      for (let i = 0; i < chs.length; i += 1) {
        rerootDynamicSubtree(chs[i], vnode.nodeId, i, capture);
      }
    } else if (vnode.__iuiVNode === "fragment") {
      const fragScope = actualParentScopePath + "/Fragment:" + String(ordinalInParent);
      const chs = vnode.children || [];
      for (let i = 0; i < chs.length; i += 1) {
        rerootDynamicSubtree(chs[i], fragScope, i, capture);
      }
    }
  }

  function formatThrownError(err) {
    const msg = err && err.message ? String(err.message) : String(err);
    const closeBracket = msg.startsWith("[IUI-RT-") ? msg.indexOf("]") : -1;
    const extractedTag = closeBracket > 8 ? msg.slice(1, closeBracket) : null;
    const code =
      err && err.iuiCode
        ? String(err.iuiCode)
        : extractedTag
          ? extractedTag
          : "IUI-RT-EXEC-004";
    return { ok: false, errorCode: code, message: msg };
  }

  return function __iuiCoordinatorDispatch(action, metaJson, fnArg) {
    try {
      const meta = metaJson ? JSONParse(metaJson) : {};

      switch (action) {
        case "PROBE_IDENTITY": {
          let stackSample = "";
          try {
            throw new Error("qjs_probe");
          } catch (e) {
            stackSample = String(e.stack || "");
          }
          const evalBlocked = (function () {
            try {
              globalThis.eval("1+1");
              return false;
            } catch (_) {
              return true;
            }
          })();
          const fnCtorBlocked = (function () {
            try {
              const Ctor = (function () {}).constructor;
              new Ctor("return 1");
              return false;
            } catch (_) {
              return true;
            }
          })();
          return JSONStringify({
            ok: true,
            probeToken: "qjs-ng-realm-verified:" + String(Math.imul(0x9e3779b9, 7) >>> 0),
            hasQuickJsStackFormat: stackSample.indexOf("qjs_probe") >= 0 || stackSample.indexOf("at ") >= 0,
            hasV8CaptureStackTrace: typeof Error.captureStackTrace === "function",
            evalBlocked,
            fnCtorBlocked,
            objectProtoFrozen: Object.isFrozen(Object.prototype),
            arrayProtoFrozen: Object.isFrozen(Array.prototype),
            windowUndefined: typeof globalThis.window === "undefined",
            fetchUndefined: typeof globalThis.fetch === "undefined",
          });
        }

        case "SET_CATALOG": {
          const items = ArrayIsArray(meta.items) ? meta.items : [];
          catalogById.clear();
          const frozenArr = [];
          for (let i = 0; i < items.length; i += 1) {
            const clean = cloneAndValidateSerializable(items[i], 0, new Set(), "catalog[" + i + "]");
            if (clean && typeof clean === "object" && typeof clean.skuId === "string") {
              catalogById.set(clean.skuId, clean);
              frozenArr.push(wrapDeepReadOnly(clean, "catalog." + clean.skuId));
            }
          }
          catalogListFrozen = ObjectFreeze(frozenArr);
          return JSONStringify({ ok: true, count: frozenArr.length });
        }

        case "SEED_CHECKPOINT_STATE": {
          // Pre-seeds committed user state, initializer counts, and resource slots BEFORE replaying scope_logic
          const states = meta.committedStateValues || {};
          const stateKeys = ObjectKeys(states);
          for (let i = 0; i < stateKeys.length; i += 1) {
            const sid = stateKeys[i];
            const clean = cloneAndValidateSerializable(states[sid], 0, new Set(), sid);
            committedStateValues.set(sid, clean);
            createOrGetStateHandle(sid);
          }
          const counts = meta.stateInitializerCallCounts || {};
          const countKeys = ObjectKeys(counts);
          for (let i = 0; i < countKeys.length; i += 1) {
            const sid = countKeys[i];
            stateInitCallCounts.set(sid, Number(counts[sid]) || 1);
          }
          const resources = ArrayIsArray(meta.resourceSlots) ? meta.resourceSlots : [];
          for (let i = 0; i < resources.length; i += 1) {
            const r = resources[i];
            const handle = resourceSlots.has(r.resourceId)
              ? resourceSlots.get(r.resourceId).handle
              : createResourceHandle(r.resourceId);
            resourceSlots.set(r.resourceId, {
              kind: r.kind,
              params: cloneAndValidateSerializable(r.normalizedParameters || {}, 0, new Set(), r.resourceId),
              status: r.status || "pending",
              version: Number(r.resourceVersion) || 0,
              authoritative: Boolean(r.authoritative),
              data: r.data === undefined ? null : cloneAndValidateSerializable(r.data, 0, new Set(), r.resourceId + ".data"),
              errorCode: r.errorCode || null,
              handle,
            });
          }
          return JSONStringify({ ok: true });
        }

        case "REGISTER_FRAGMENT": {
          if (typeof fnArg !== "function") {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-ABI-001",
              message: "ProgramFragment did not evaluate to a 3-parameter ES2022 function expression",
            });
          }
          if (fnArg.length !== 3) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-ABI-001",
              message: "ProgramFragment wrapper must declare positional arity 3 (runtime_bridge, doc_scope, block_scope), got " + fnArg.length,
            });
          }
          compiledFragments.set(meta.fragmentId, {
            kind: meta.kind,
            scopeId: meta.scopeId,
            fn: fnArg,
          });
          return JSONStringify({ ok: true });
        }

        case "RETIRE_FRAGMENTS": {
          const ids = ArrayIsArray(meta.fragmentIds) ? meta.fragmentIds : [];
          for (let i = 0; i < ids.length; i += 1) {
            const fid = ids[i];
            retiredFragments.add(fid);
            compiledFragments.delete(fid);
            const dynMap = dynamicEventsByOwnerFrag.get(fid);
            if (dynMap) {
              dynMap.forEach((_, evId) => revokedEventIds.add(evId));
              dynamicEventsByOwnerFrag.delete(fid);
            }
            staticEventDispatchers.forEach((rec, evId) => {
              if (rec.fragmentId === fid) {
                revokedEventIds.add(evId);
                staticEventDispatchers.delete(evId);
              }
            });
          }
          return JSONStringify({ ok: true });
        }

        case "REVOKE_EVENTS": {
          const evIds = ArrayIsArray(meta.eventIds) ? meta.eventIds : [];
          for (let i = 0; i < evIds.length; i += 1) {
            revokedEventIds.add(evIds[i]);
            staticEventDispatchers.delete(evIds[i]);
          }
          return JSONStringify({ ok: true });
        }

        case "EXEC_SCOPE_LOGIC": {
          const frag = compiledFragments.get(meta.fragmentId);
          if (!frag || retiredFragments.has(meta.fragmentId)) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-DEP-003",
              message: "Scope logic fragment '" + meta.fragmentId + "' is not registered or was retired",
            });
          }
          const docScopeObj = getOrCreateScopeRecord("doc", false);
          const blockScopeObj = getOrCreateScopeRecord(meta.scopeId, true);
          const staging = {
            exports: ObjectCreate(null),
            newStateIds: [],
            newDerivedIds: [],
            newResourceIds: [],
            derivedInitDiagnostics: [],
          };
          const prevCtx = currentExecContext;
          currentExecContext = "INITIALIZATION";
          activeScopeLogicStaging = staging;
          try {
            // Positional injection (0: runtime_bridge, 1: doc_scope, 2: block_scope)
            frag.fn(runtimeBridge, docScopeObj, blockScopeObj);
          } catch (err) {
            // Atomic rollback of partial scope_logic initialization!
            for (let i = 0; i < staging.newStateIds.length; i += 1) {
              const sid = staging.newStateIds[i];
              committedStateValues.delete(sid);
              stateHandles.delete(sid);
            }
            for (let i = 0; i < staging.newDerivedIds.length; i += 1) {
              const did = staging.newDerivedIds[i];
              derivedSlots.delete(did);
              committedDerivedValues.delete(did);
              derivedErrors.delete(did);
            }
            for (let i = 0; i < staging.newResourceIds.length; i += 1) {
              resourceSlots.delete(staging.newResourceIds[i]);
            }
            return JSONStringify(formatThrownError(err));
          } finally {
            activeScopeLogicStaging = null;
            currentExecContext = prevCtx;
          }

          // Atomically publish exported symbols into target scope dictionary
          const targetScopeRec = scopes.get(meta.scopeId);
          const expKeys = ObjectKeys(staging.exports);
          for (let i = 0; i < expKeys.length; i += 1) {
            const k = expKeys[i];
            targetScopeRec.rawSymbols[k] = staging.exports[k];
          }
          return JSONStringify({
            ok: true,
            exportedSymbols: expKeys,
            derivedInitDiagnostics: staging.derivedInitDiagnostics,
          });
        }

        case "BIND_STATIC_EVENT": {
          const frag = compiledFragments.get(meta.fragmentId);
          if (!frag || retiredFragments.has(meta.fragmentId)) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-DEP-003",
              message: "Event fragment '" + meta.fragmentId + "' is not registered",
            });
          }
          const docScopeObj = getOrCreateScopeRecord("doc", false);
          const blockScopeObj = getOrCreateScopeRecord(meta.scopeId, false);
          const prevCtx = currentExecContext;
          currentExecContext = "EVENT_HANDLER";
          let disp;
          try {
            disp = frag.fn(runtimeBridge, docScopeObj, blockScopeObj);
          } catch (err) {
            return JSONStringify(formatThrownError(err));
          } finally {
            currentExecContext = prevCtx;
          }
          if (!disp || typeof disp !== "object" || !eventDispatcherBrand.has(disp)) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-ABI-001",
              message: "event_handler fragment must return createEventTransaction(...) dispatcher",
            });
          }
          const dMeta = eventDispatcherBrand.get(disp);
          revokedEventIds.delete(meta.eventId);
          staticEventDispatchers.set(meta.eventId, {
            fragmentId: meta.fragmentId,
            scopeId: meta.scopeId,
            deliveryMode: dMeta.deliveryMode,
            handlerFn: dMeta.handlerFn,
          });
          return JSONStringify({ ok: true });
        }

        case "EVAL_PROP": {
          const frag = compiledFragments.get(meta.fragmentId);
          if (!frag || retiredFragments.has(meta.fragmentId)) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-DEP-003",
              message: "Prop fragment '" + meta.fragmentId + "' is not registered",
            });
          }
          const docScopeObj = getOrCreateScopeRecord("doc", false);
          const blockScopeObj = getOrCreateScopeRecord(meta.scopeId, false);
          const prevCtx = currentExecContext;
          currentExecContext = "PURE_PROP";
          readOnlyBarrierStack.push("PURE_PROP");
          try {
            const rawVal = frag.fn(runtimeBridge, docScopeObj, blockScopeObj);
            const unwrapped = unwrapProxy(rawVal);
            if (unwrapped && typeof unwrapped === "object" && resourceHandleBrand.has(unwrapped)) {
              const resId = resourceHandleBrand.get(unwrapped);
              return JSONStringify({
                ok: true,
                value: serializeResourceView(resId),
                referencedResourceId: resId,
              });
            }
            if (rawVal === undefined) {
              return JSONStringify({ ok: true, value: null, isUndefined: true });
            }
            const clean = cloneAndValidateSerializable(rawVal, 0, new Set(), meta.fragmentId);
            return JSONStringify({ ok: true, value: clean });
          } catch (err) {
            return JSONStringify(formatThrownError(err));
          } finally {
            readOnlyBarrierStack.pop();
            currentExecContext = prevCtx;
          }
        }

        case "EVAL_RENDER": {
          const frag = compiledFragments.get(meta.fragmentId);
          if (!frag || retiredFragments.has(meta.fragmentId)) {
            return JSONStringify({
              ok: false,
              errorCode: "IUI-RT-DEP-003",
              message: "Render fragment '" + meta.fragmentId + "' is not registered",
            });
          }
          const docScopeObj = getOrCreateScopeRecord("doc", false);
          const blockScopeObj = getOrCreateScopeRecord(meta.scopeId, false);
          const capture = {
            ownerFragmentId: meta.fragmentId,
            eventsMap: new Map(),
            ordinalByPrefix: new Map(),
            referencedResourceIds: [],
            nodeCount: 0,
          };
          const prevCtx = currentExecContext;
          const prevCapture = activeRenderCapture;
          currentExecContext = "PURE_RENDER";
          activeRenderCapture = capture;
          readOnlyBarrierStack.push("PURE_RENDER");
          try {
            const rawOut = frag.fn(runtimeBridge, docScopeObj, blockScopeObj);
            const normalized = [];
            normalizeDynamicChildren(ArrayIsArray(rawOut) ? rawOut : [rawOut], 1, normalized);
            for (let i = 0; i < normalized.length; i += 1) {
              const rootVn = normalized[i];
              const rootScope = (rootVn && typeof rootVn.parentScopePath === "string")
                ? rootVn.parentScopePath
                : meta.scopeId;
              rerootDynamicSubtree(rootVn, rootScope, i, capture);
            }

            // Track revoked old dynamic event IDs from previous render of this fragment
            const prevEvents = dynamicEventsByOwnerFrag.get(meta.fragmentId);
            if (prevEvents) {
              if (activeTx && !activeTx.prevDynamicEventsBackup.has(meta.fragmentId)) {
                activeTx.prevDynamicEventsBackup.set(meta.fragmentId, prevEvents);
              }
              prevEvents.forEach((oldEntry, oldEvId) => {
                if (!capture.eventsMap.has(oldEvId)) {
                  if (ALLOW_REVOKED_EVENT_MUTANT) {
                    capture.eventsMap.set(oldEvId, oldEntry);
                  } else {
                    revokedEventIds.add(oldEvId);
                  }
                }
              });
            } else if (activeTx && !activeTx.prevDynamicEventsBackup.has(meta.fragmentId)) {
              activeTx.prevDynamicEventsBackup.set(meta.fragmentId, null);
            }
            capture.eventsMap.forEach((_, newEvId) => revokedEventIds.delete(newEvId));
            dynamicEventsByOwnerFrag.set(meta.fragmentId, capture.eventsMap);

            return JSONStringify({
              ok: true,
              vnodes: normalized,
              referencedResourceIds: capture.referencedResourceIds,
              dynamicEventCount: capture.eventsMap.size,
            });
          } catch (err) {
            return JSONStringify(formatThrownError(err));
          } finally {
            readOnlyBarrierStack.pop();
            activeRenderCapture = prevCapture;
            currentExecContext = prevCtx;
          }
        }

        case "RECOMPUTE_DERIVED_LIST": {
          const derivedIds = ArrayIsArray(meta.derivedIds) ? meta.derivedIds : [];
          const targetMap = activeTx ? activeTx.stagedDerived : committedDerivedValues;
          const diagnostics = [];
          for (let i = 0; i < derivedIds.length; i += 1) {
            const did = derivedIds[i];
            try {
              evaluateDerivedSlotInternal(did, targetMap);
            } catch (err) {
              if (activeTx) {
                return JSONStringify({
                  ok: false,
                  failedDerivedId: did,
                  errorCode: err && err.iuiCode ? String(err.iuiCode) : "IUI-RT-EXEC-004",
                  message: err && err.message ? String(err.message) : String(err),
                });
              }
              diagnostics.push({
                derivedDeclarationId: did,
                errorCode: err && err.iuiCode ? String(err.iuiCode) : "IUI-RT-EXEC-004",
                message: err && err.message ? String(err.message) : String(err),
              });
            }
          }
          return JSONStringify({ ok: true, recomputedCount: derivedIds.length, diagnostics });
        }

        case "STAGE_EVENT_TX": {
          const eventId = meta.eventId;
          if (revokedEventIds.has(eventId) && !ALLOW_REVOKED_EVENT_MUTANT) {
            return JSONStringify({
              ok: false,
              rejectedKind: "REVOKED",
              errorCode: "IUI-RT-TX-007",
              message: "Event '" + eventId + "' has been retired or revoked and cannot execute",
            });
          }

          let handlerFn = null;
          if (meta.stateBindTargetId) {
            const sh = createOrGetStateHandle(meta.stateBindTargetId);
            handlerFn = function applyStateBind(val) {
              sh.value = val;
            };
          } else if (staticEventDispatchers.has(eventId)) {
            handlerFn = staticEventDispatchers.get(eventId).handlerFn;
          } else {
            dynamicEventsByOwnerFrag.forEach((evMap) => {
              if (!handlerFn && evMap.has(eventId)) {
                handlerFn = evMap.get(eventId).handlerFn;
              }
            });
          }

          if (!handlerFn) {
            return JSONStringify({
              ok: false,
              rejectedKind: "NOT_FOUND",
              errorCode: "IUI-RT-TX-007",
              message: "Event '" + eventId + "' is not bound to an active handler",
            });
          }

          if (FIRST_CLICK_ONLY_MUTANT && totalCommittedClickCount >= 1) {
            return JSONStringify({
              ok: true,
              dirtyStateIds: [],
            });
          }

          activeTx = {
            stagedState: new Map(),
            dirtyStateIds: new Set(),
            firstDirtyOrder: [],
            stagedDerived: new Map(),
            batchDepth: 0,
            prevDynamicEventsBackup: new Map(),
          };

          const prevCtx = currentExecContext;
          currentExecContext = "EVENT_HANDLER";
          try {
            if (meta.hasPayload) {
              handlerFn(meta.payload);
            } else {
              handlerFn();
            }
          } catch (err) {
            if (PARTIAL_ROLLBACK_MUTANT && activeTx && activeTx.firstDirtyOrder.length > 0) {
              const leakedId = activeTx.firstDirtyOrder[0];
              committedStateValues.set(leakedId, activeTx.stagedState.get(leakedId));
            }
            activeTx = null;
            return JSONStringify(formatThrownError(err));
          } finally {
            currentExecContext = prevCtx;
          }

          return JSONStringify({
            ok: true,
            dirtyStateIds: Array.from(activeTx.dirtyStateIds),
          });
        }

        case "COMMIT_STAGED_TX": {
          if (!activeTx) {
            return JSONStringify({ ok: true, committedStateIds: [] });
          }
          const committedIds = [];
          activeTx.stagedState.forEach((val, sid) => {
            committedStateValues.set(sid, val);
            committedIds.push(sid);
          });
          activeTx.stagedDerived.forEach((val, did) => {
            committedDerivedValues.set(did, val);
            derivedErrors.delete(did);
          });
          totalCommittedClickCount += 1;
          activeTx = null;
          return JSONStringify({ ok: true, committedStateIds: committedIds });
        }

        case "ABORT_STAGED_TX": {
          if (activeTx) {
            if (PARTIAL_ROLLBACK_MUTANT && activeTx.firstDirtyOrder.length > 0) {
              const leakedId = activeTx.firstDirtyOrder[0];
              committedStateValues.set(leakedId, activeTx.stagedState.get(leakedId));
            }
            activeTx.prevDynamicEventsBackup.forEach((backupMap, ownerFragId) => {
              const curMap = dynamicEventsByOwnerFrag.get(ownerFragId);
              if (curMap) {
                curMap.forEach((_, newEvId) => {
                  if (!backupMap || !backupMap.has(newEvId)) {
                    revokedEventIds.add(newEvId);
                  }
                });
              }
              if (backupMap) {
                backupMap.forEach((_, prevEvId) => revokedEventIds.delete(prevEvId));
                dynamicEventsByOwnerFrag.set(ownerFragId, backupMap);
              } else {
                dynamicEventsByOwnerFrag.delete(ownerFragId);
              }
            });
            activeTx = null;
          }
          return JSONStringify({ ok: true });
        }

        case "UPSERT_RESOURCE_SLOT": {
          const rId = meta.resourceId;
          const existing = resourceSlots.get(rId);
          const handle = existing ? existing.handle : createResourceHandle(rId);
          resourceSlots.set(rId, {
            kind: meta.kind || (existing ? existing.kind : "catalog.sku"),
            params: meta.params
              ? cloneAndValidateSerializable(meta.params, 0, new Set(), rId + ".params")
              : (existing ? existing.params : {}),
            status: meta.status,
            version: Number(meta.resourceVersion) || 0,
            authoritative: meta.authoritative !== undefined
              ? Boolean(meta.authoritative)
              : (existing ? existing.authoritative : true),
            data: meta.data === undefined || meta.data === null
              ? null
              : cloneAndValidateSerializable(meta.data, 0, new Set(), rId + ".data"),
            errorCode: meta.errorCode || null,
            handle,
          });
          return JSONStringify({ ok: true });
        }

        case "EXPORT_SNAPSHOT": {
          const statesOut = {};
          committedStateValues.forEach((val, sid) => {
            statesOut[sid] = val;
          });
          const derivedOut = {};
          committedDerivedValues.forEach((val, did) => {
            derivedOut[did] = val;
          });
          const initCountsOut = {};
          stateInitCallCounts.forEach((cnt, sid) => {
            initCountsOut[sid] = cnt;
          });
          let dynEventsCount = 0;
          dynamicEventsByOwnerFrag.forEach((m) => {
            dynEventsCount += m.size;
          });
          return JSONStringify({
            ok: true,
            committedState: statesOut,
            derivedState: derivedOut,
            stateInitCounts: initCountsOut,
            activeFragmentCount: compiledFragments.size,
            retiredFragmentCount: retiredFragments.size,
            activeEventCount: staticEventDispatchers.size + dynEventsCount,
            revokedEventCount: revokedEventIds.size,
            activeStateSlotCount: committedStateValues.size,
            activeDerivedSlotCount: derivedSlots.size,
            activeResourceSlotCount: resourceSlots.size,
          });
        }

        case "DISPOSE_REALM": {
          activeTx = null;
          activeScopeLogicStaging = null;
          activeDerivedEvalMeta = null;
          activeRenderCapture = null;
          readOnlyBarrierStack.length = 0;
          currentExecContext = "IDLE";
          compiledFragments.clear();
          retiredFragments.clear();
          scopes.forEach((s) => {
            const ks = ObjectKeys(s.rawSymbols);
            for (let i = 0; i < ks.length; i += 1) {
              delete s.rawSymbols[ks[i]];
            }
          });
          scopes.clear();
          stateHandles.clear();
          committedStateValues.clear();
          stateInitCallCounts.clear();
          derivedSlots.clear();
          committedDerivedValues.clear();
          derivedErrors.clear();
          resourceSlots.clear();
          staticEventDispatchers.clear();
          dynamicEventsByOwnerFrag.clear();
          revokedEventIds.clear();
          catalogById.clear();
          return JSONStringify({ ok: true });
        }

        default:
          return JSONStringify({
            ok: false,
            errorCode: "IUI-RT-ABI-001",
            message: "Unknown coordinator action '" + String(action) + "'",
          });
      }
    } catch (outerErr) {
      activeScopeLogicStaging = null;
      activeDerivedEvalMeta = null;
      activeRenderCapture = null;
      readOnlyBarrierStack.length = 0;
      currentExecContext = "IDLE";
      return JSONStringify(formatThrownError(outerErr));
    }
  };
})
`;
