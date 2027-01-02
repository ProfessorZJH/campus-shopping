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
  const R1_KEEP_PLAIN_CLOSURE_MUTANT = Boolean(cfg.r1RollbackStateOnlyKeepPlainClosure);
  const R1_TOP_LEVEL_OBJ_ONLY_MUTANT = Boolean(cfg.r1RollbackTopLevelPlainObjectOnly);
  const R1_IGNORE_NESTED_ARR_MUTANT = Boolean(cfg.r1IgnoreNestedArrayClosureRollback);
  const R1_KEEP_LEXICAL_CELL_MUTANT = Boolean(cfg.r1ReuseContaminatedLexicalCellAfterThrow);
  const R1_KEEP_ON_CPU_TIMEOUT_MUTANT = Boolean(cfg.r1KeepContaminatedClosureOnCpuTimeout);
  const R2_IGNORE_NUMERIC_PARAM_MUTANT = Boolean(cfg.r2IgnoreCapturedNumericParam);
  const R2_IGNORE_OBJECT_PARAM_MUTANT = Boolean(cfg.r2IgnoreCapturedObjectParam);
  const R2_SKIP_PARAM_MUTANT = Boolean(cfg.r2HandleLetOnlySkipParam);
  const R2_KEEP_FACTORY_INC_MUTANT = Boolean(cfg.r2KeepFactoryClosureIncrementOnRollback);
  const R2_RESTORE_FN_UNDEFINED_MUTANT = Boolean(cfg.r2RestoreClosureFnAsUndefined);
  const R2_RESTORE_FN_NOOP_MUTANT = Boolean(cfg.r2RestoreClosureFnAsNoop);
  const R2_RESTORE_RESET_DATA_MUTANT = Boolean(cfg.r2RestoreClosureFnResetCapturedData);
  const R2_MERGE_FACTORY_INSTANCES_MUTANT = Boolean(cfg.r2MergeDistinctFactoryInstancesOnRestore);
  const R2_SPLIT_SHARED_OBJ_MUTANT = Boolean(cfg.r2SplitSharedClosureObjectOnRestore);
  const R2_REEXEC_INIT_MUTANT = Boolean(cfg.r2ReexecInitClearsClosureState);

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
  try { ObjectFreeze(Math); } catch (_) {}
  try { ObjectFreeze(JSON); } catch (_) {}
  try { ObjectFreeze(Number); } catch (_) {}
  try { ObjectFreeze(String); } catch (_) {}
  try { ObjectFreeze(Boolean); } catch (_) {}
  try { ObjectFreeze(RegExp.prototype); } catch (_) {}
  try { ObjectFreeze(Map.prototype); } catch (_) {}
  try { ObjectFreeze(Set.prototype); } catch (_) {}
  try { ObjectFreeze(Date.prototype); } catch (_) {}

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

  // Persistent Transactional Closure Graph Heap, Lexical Cell Store & Recoverable Closure Registry (Phase 03 R1/R2)
  let nextClosureObjId = 1;
  let nextLocalCellSeq = 1;
  let nextClosureFnInstId = 1;
  const committedClosureObjects = new Map();   // objId -> { kind: "object" | "array", depth: number, createdToken: number, entries: Object | Array }
  const closureProxiesById = new Map();        // objId -> canonical Proxy
  const proxyToClosureObjId = new WeakMap();   // canonical Proxy -> objId
  const rawObjectToClosureObjId = new WeakMap(); // raw JS object/array -> objId (preserves shared identity across non-capturing helpers)
  const scopeRootBindings = new Map();         // scopeKey -> encoded entry
  const committedClosureCells = new Map();     // cellKey -> { value, createdToken, isScopeRoot, isConst, isParam, bypassTxForMutant }
  const closureCellHandles = new Map();        // cellKey -> CellHandle ({ v })
  const closureCellBrand = new WeakMap();      // CellHandle -> cellKey
  const closureBuilders = new Map();           // fnDefId -> builderFn
  const closureFnMetaBrand = new WeakMap();    // Function -> { fnInstId: number, fnDefId: string, cellIds: string[] }
  const restoredClosureFnsByInstId = new Map(); // fnInstId -> Function
  const mergedCellIdsByFnDefForMutant = new Map();
  const seenObjRefOnRestoreForMutant = new Set();

  function registerSafeBuiltinFn(tag, fnRef) {
    if (typeof fnRef !== "function") return;
    const fnDefId = "__builtin::" + tag;
    const instId = nextClosureFnInstId++;
    closureBuilders.set(fnDefId, function returnBuiltin() { return fnRef; });
    closureFnMetaBrand.set(fnRef, { fnInstId: instId, fnDefId, cellIds: [] });
    restoredClosureFnsByInstId.set(instId, fnRef);
  }
  registerSafeBuiltinFn("Math.abs", Math.abs);
  registerSafeBuiltinFn("Math.min", Math.min);
  registerSafeBuiltinFn("Math.max", Math.max);
  registerSafeBuiltinFn("Math.round", Math.round);
  registerSafeBuiltinFn("Math.floor", Math.floor);
  registerSafeBuiltinFn("Math.ceil", Math.ceil);
  registerSafeBuiltinFn("Math.trunc", Math.trunc);
  registerSafeBuiltinFn("parseInt", parseInt);
  registerSafeBuiltinFn("parseFloat", parseFloat);
  registerSafeBuiltinFn("Number", Number);
  registerSafeBuiltinFn("String", String);
  registerSafeBuiltinFn("Boolean", Boolean);

  let catalogListFrozen = ObjectFreeze([]);
  const catalogById = new Map();

  // Active execution context & transaction state
  let currentExecContext = "IDLE"; // "IDLE" | "INITIALIZATION" | "PURE_DERIVED" | "PURE_RENDER" | "PURE_PROP" | "EVENT_HANDLER"
  let nextPureEvalToken = 0;
  const readOnlyBarrierStack = []; // Array<{ context: string, token: number }>
  let activeScopeLogicStaging = null;
  let activeDerivedEvalMeta = null; // { derivedId, allowedDeps: Set }
  let activeTx = null;
  let activeRenderCapture = null; // { ownerFragmentId, eventsMap: Map, nodeCount: number }
  let totalCommittedClickCount = 0;

  function pushReadOnlyBarrier(ctxName) {
    const entry = { context: ctxName, token: ++nextPureEvalToken };
    readOnlyBarrierStack.push(entry);
    return entry;
  }

  function popReadOnlyBarrier() {
    readOnlyBarrierStack.pop();
  }

  function getTopReadOnlyBarrier() {
    return readOnlyBarrierStack.length > 0
      ? readOnlyBarrierStack[readOnlyBarrierStack.length - 1]
      : null;
  }

  function getTopReadOnlyBarrierName() {
    const top = getTopReadOnlyBarrier();
    return top ? top.context : "";
  }

  function getCurrentAllocToken() {
    const top = getTopReadOnlyBarrier();
    return top ? top.token : 0;
  }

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
      const topBarrier = getTopReadOnlyBarrierName();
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
          const topBarrier = getTopReadOnlyBarrierName();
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
  // 3b. Transactional Closure Object Graph Heap & Lexical Cell Store (P1-01)
  // ---------------------------------------------------------------------------
  function isClosureRefMarker(entry) {
    return (
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.__iuiClosureRef === "number"
    );
  }

  function isClosureFnMarker(entry) {
    return (
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.__iuiClosureFn === "string" &&
      ArrayIsArray(entry.cellIds)
    );
  }

  function materializeClosureFnMarker(marker) {
    if (R2_RESTORE_FN_UNDEFINED_MUTANT && marker.fromCheckpoint === true) {
      return undefined;
    }
    if (R2_RESTORE_FN_NOOP_MUTANT && marker.fromCheckpoint === true) {
      return function r2NoopRestoredClosure() {
        return 0;
      };
    }
    if (
      typeof marker.fnInstId === "number" &&
      !R2_MERGE_FACTORY_INSTANCES_MUTANT &&
      restoredClosureFnsByInstId.has(marker.fnInstId)
    ) {
      return restoredClosureFnsByInstId.get(marker.fnInstId);
    }
    const fnDefId = marker.__iuiClosureFn;
    const builder = closureBuilders.get(fnDefId);
    if (!builder) {
      throw makeTaggedError(
        "IUI-RT-EXEC-004",
        "Unregistered closure definition '" + String(fnDefId) + "' during checkpoint behavioral restore",
      );
    }
    let effectiveCellIds = marker.cellIds;
    if (
      R2_MERGE_FACTORY_INSTANCES_MUTANT &&
      marker.fromCheckpoint === true &&
      effectiveCellIds.length > 0
    ) {
      if (mergedCellIdsByFnDefForMutant.has(fnDefId)) {
        effectiveCellIds = mergedCellIdsByFnDefForMutant.get(fnDefId);
      } else {
        mergedCellIdsByFnDefForMutant.set(fnDefId, effectiveCellIds);
      }
    }
    const handles = new Array(effectiveCellIds.length);
    for (let i = 0; i < effectiveCellIds.length; i += 1) {
      const cid = effectiveCellIds[i];
      if (!committedClosureCells.has(cid) && !(activeTx && activeTx.stagedClosureCells.has(cid))) {
        throw makeTaggedError(
          "IUI-RT-EXEC-004",
          "Missing captured closure lexical cell '" + String(cid) + "' for '" + String(fnDefId) + "'",
        );
      }
      handles[i] = createOrGetClosureCellHandle(cid);
    }
    const fn = builder.apply(null, handles);
    if (typeof fn !== "function") {
      throw makeTaggedError(
        "IUI-RT-EXEC-004",
        "Closure builder '" + String(fnDefId) + "' did not reconstruct a callable function",
      );
    }
    const instId = typeof marker.fnInstId === "number" ? marker.fnInstId : (nextClosureFnInstId++);
    closureFnMetaBrand.set(fn, {
      fnInstId: instId,
      fnDefId,
      cellIds: effectiveCellIds.slice(),
    });
    if (!R2_MERGE_FACTORY_INSTANCES_MUTANT) {
      restoredClosureFnsByInstId.set(instId, fn);
    }
    return fn;
  }

  function isTrackablePlainClosureContainer(val) {
    if (val === null || typeof val !== "object") return false;
    if (
      proxyToClosureObjId.has(val) ||
      closureCellBrand.has(val) ||
      stateHandleBrand.has(val) ||
      derivedHandleBrand.has(val) ||
      resourceHandleBrand.has(val) ||
      eventDispatcherBrand.has(val) ||
      proxyToRawTarget.has(val)
    ) {
      return false;
    }
    if (ArrayIsArray(val)) return true;
    const proto = ObjectGetPrototypeOf(val);
    return proto === Object.prototype || proto === null;
  }

  function getLiveClosureRecord(objId) {
    if (activeTx && activeTx.stagedClosureObjects.has(objId)) {
      return activeTx.stagedClosureObjects.get(objId);
    }
    return committedClosureObjects.get(objId);
  }

  function ensureMutableClosureRecord(objId) {
    const curRec = getLiveClosureRecord(objId);
    if (!curRec) {
      throw makeTaggedError("IUI-RT-EXEC-004", "Unknown closure object reference #" + String(objId));
    }
    if (readOnlyBarrierStack.length > 0) {
      const top = getTopReadOnlyBarrier();
      if (top && curRec.createdToken === top.token) {
        if (activeTx && !activeTx.stagedClosureObjects.has(objId)) {
          const clonedSameEpoch = curRec.kind === "array"
            ? curRec.entries.slice()
            : Object.assign({}, curRec.entries);
          const stagedSame = {
            kind: curRec.kind,
            depth: curRec.depth,
            createdToken: curRec.createdToken,
            entries: clonedSameEpoch,
          };
          activeTx.stagedClosureObjects.set(objId, stagedSame);
          return stagedSame;
        }
        return curRec;
      }
      if (!ALLOW_DERIVED_WRITE_MUTANT) {
        throw makeTaggedError(
          "IUI-RT-BARRIER-006",
          "Read-only write barrier violation in " + getTopReadOnlyBarrierName() + ": cannot mutate persistent plain closure object",
        );
      }
      return curRec;
    }
    if (currentExecContext === "INITIALIZATION") {
      return curRec;
    }
    if (!activeTx) {
      throw makeTaggedError(
        "IUI-RT-TX-007",
        "Cannot mutate persistent plain closure object outside an active event transaction",
      );
    }
    if (activeTx.stagedClosureObjects.has(objId)) {
      return activeTx.stagedClosureObjects.get(objId);
    }
    const base = committedClosureObjects.get(objId) || curRec;
    const clonedEntries = base.kind === "array"
      ? base.entries.slice()
      : Object.assign({}, base.entries);
    const stagedRec = {
      kind: base.kind,
      depth: base.depth,
      createdToken: base.createdToken,
      entries: clonedEntries,
    };
    activeTx.stagedClosureObjects.set(objId, stagedRec);
    return stagedRec;
  }

  function decodeClosureEntry(entry) {
    if (isClosureRefMarker(entry)) {
      return getOrCreateClosureProxy(entry.__iuiClosureRef);
    }
    if (isClosureFnMarker(entry)) {
      return materializeClosureFnMarker(entry);
    }
    return entry;
  }

  function encodeClosureValue(rawVal, depth, allocToken, seenRaw) {
    if (typeof rawVal === "function") {
      if (closureFnMetaBrand.has(rawVal)) {
        const fm = closureFnMetaBrand.get(rawVal);
        return {
          __iuiClosureFn: fm.fnDefId,
          fnInstId: fm.fnInstId,
          cellIds: fm.cellIds.slice(),
        };
      }
      return rawVal;
    }
    if (rawVal === null || rawVal === undefined || typeof rawVal !== "object") {
      return rawVal;
    }
    if (isClosureRefMarker(rawVal) || isClosureFnMarker(rawVal)) {
      return rawVal;
    }
    if (proxyToClosureObjId.has(rawVal)) {
      return { __iuiClosureRef: proxyToClosureObjId.get(rawVal) };
    }
    if (rawObjectToClosureObjId.has(rawVal)) {
      const existingId = rawObjectToClosureObjId.get(rawVal);
      if (getLiveClosureRecord(existingId)) {
        return { __iuiClosureRef: existingId };
      }
    }
    if (!isTrackablePlainClosureContainer(rawVal)) {
      return rawVal;
    }
    if (depth > MAX_OBJ_DEPTH + 4) {
      throw makeTaggedError("IUI-RT-BOUNDARY-013", "Closure object nesting depth exceeds sandbox limit");
    }
    if (seenRaw.has(rawVal)) {
      return { __iuiClosureRef: seenRaw.get(rawVal) };
    }

    const objId = nextClosureObjId++;
    seenRaw.set(rawVal, objId);
    rawObjectToClosureObjId.set(rawVal, objId);
    const isArr = ArrayIsArray(rawVal);
    let encodedEntries;
    if (isArr) {
      if (rawVal.length > MAX_ARRAY_LEN * 16) {
        throw makeTaggedError("IUI-RT-BOUNDARY-013", "Closure array length exceeds sandbox limit");
      }
      encodedEntries = new Array(rawVal.length);
      for (let i = 0; i < rawVal.length; i += 1) {
        encodedEntries[i] = encodeClosureValue(rawVal[i], depth + 1, allocToken, seenRaw);
      }
    } else {
      const keys = ObjectKeys(rawVal);
      if (keys.length > MAX_OBJECT_KEYS * 8) {
        throw makeTaggedError("IUI-RT-BOUNDARY-013", "Closure object key count exceeds sandbox limit");
      }
      encodedEntries = {};
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (FORBIDDEN_PROTO_KEYS.has(k)) {
          throw makeTaggedError("IUI-RT-BOUNDARY-013", "Forbidden prototype key '" + k + "' in closure object");
        }
        encodedEntries[k] = encodeClosureValue(rawVal[k], depth + 1, allocToken, seenRaw);
      }
    }

    const rec = {
      kind: isArr ? "array" : "object",
      depth,
      createdToken: allocToken,
      entries: encodedEntries,
    };

    if (activeTx) {
      committedClosureObjects.set(objId, rec);
      activeTx.stagedClosureObjects.set(objId, rec);
      activeTx.newClosureObjIds.add(objId);
    } else {
      committedClosureObjects.set(objId, rec);
      if (activeScopeLogicStaging) {
        activeScopeLogicStaging.newClosureObjIds.push(objId);
      }
    }
    getOrCreateClosureProxy(objId);
    return { __iuiClosureRef: objId };
  }

  function getOrCreateClosureProxy(objId) {
    if (closureProxiesById.has(objId)) {
      return closureProxiesById.get(objId);
    }
    const baseRec = getLiveClosureRecord(objId);
    const rawTarget = baseRec && baseRec.kind === "array" ? [] : {};
    const proxy = new Proxy(rawTarget, {
      get(target, prop) {
        const rec = getLiveClosureRecord(objId);
        if (!rec) return undefined;
        const entries = rec.entries;
        if (rec.kind === "array") {
          if (prop === "length") {
            return entries.length;
          }
          if (typeof prop === "string" && ARRAY_MUTATOR_METHODS.has(prop)) {
            return function transactionalClosureArrayMutator() {
              const mutRec = ensureMutableClosureRecord(objId);
              const mutEntries = mutRec.entries;
              const tok = getCurrentAllocToken();
              if (prop === "sort") {
                const compareFn = typeof arguments[0] === "function" ? arguments[0] : undefined;
                const decoded = new Array(mutEntries.length);
                for (let i = 0; i < mutEntries.length; i += 1) {
                  decoded[i] = decodeClosureEntry(mutEntries[i]);
                }
                if (compareFn) {
                  Array.prototype.sort.call(decoded, compareFn);
                } else {
                  Array.prototype.sort.call(decoded);
                }
                mutEntries.length = decoded.length;
                for (let i = 0; i < decoded.length; i += 1) {
                  mutEntries[i] = encodeClosureValue(decoded[i], mutRec.depth + 1, tok, new Map());
                }
                return proxy;
              }
              if (prop === "reverse") {
                Array.prototype.reverse.call(mutEntries);
                return proxy;
              }
              if (prop === "copyWithin") {
                Array.prototype.copyWithin.apply(mutEntries, arguments);
                return proxy;
              }
              if (prop === "pop" || prop === "shift") {
                const removed = Array.prototype[prop].call(mutEntries);
                return decodeClosureEntry(removed);
              }
              if (prop === "push" || prop === "unshift") {
                const encArgs = new Array(arguments.length);
                for (let i = 0; i < arguments.length; i += 1) {
                  encArgs[i] = encodeClosureValue(arguments[i], mutRec.depth + 1, tok, new Map());
                }
                return Array.prototype[prop].apply(mutEntries, encArgs);
              }
              if (prop === "splice") {
                const encArgs = new Array(arguments.length);
                for (let i = 0; i < arguments.length; i += 1) {
                  if (i < 2) {
                    encArgs[i] = arguments[i];
                  } else {
                    encArgs[i] = encodeClosureValue(arguments[i], mutRec.depth + 1, tok, new Map());
                  }
                }
                const removedArr = Array.prototype.splice.apply(mutEntries, encArgs);
                const decodedRemoved = new Array(removedArr.length);
                for (let i = 0; i < removedArr.length; i += 1) {
                  decodedRemoved[i] = decodeClosureEntry(removedArr[i]);
                }
                return decodedRemoved;
              }
              if (prop === "fill") {
                const encVal = encodeClosureValue(arguments[0], mutRec.depth + 1, tok, new Map());
                Array.prototype.fill.call(mutEntries, encVal, arguments[1], arguments[2]);
                return proxy;
              }
              return Array.prototype[prop].apply(mutEntries, arguments);
            };
          }
        }
        if (typeof prop === "symbol") {
          return target[prop];
        }
        if (Object.prototype.hasOwnProperty.call(entries, prop)) {
          return decodeClosureEntry(entries[prop]);
        }
        return entries[prop];
      },
      set(_target, prop, newVal) {
        if (typeof prop === "symbol" || FORBIDDEN_PROTO_KEYS.has(String(prop))) {
          throw makeTaggedError("IUI-RT-BOUNDARY-013", "Forbidden property write '" + String(prop) + "' on closure object");
        }
        const mutRec = ensureMutableClosureRecord(objId);
        if (mutRec.kind === "array" && prop === "length") {
          mutRec.entries.length = newVal;
          return true;
        }
        mutRec.entries[prop] = encodeClosureValue(newVal, mutRec.depth + 1, getCurrentAllocToken(), new Map());
        return true;
      },
      deleteProperty(_target, prop) {
        if (typeof prop === "symbol") return false;
        const mutRec = ensureMutableClosureRecord(objId);
        delete mutRec.entries[prop];
        return true;
      },
      has(_target, prop) {
        const rec = getLiveClosureRecord(objId);
        return rec ? (prop in rec.entries) : false;
      },
      ownKeys(_target) {
        const rec = getLiveClosureRecord(objId);
        return rec ? Reflect.ownKeys(rec.entries) : [];
      },
      getOwnPropertyDescriptor(_target, prop) {
        const rec = getLiveClosureRecord(objId);
        if (!rec) return undefined;
        if (rec.kind === "array" && prop === "length") {
          return {
            value: rec.entries.length,
            writable: true,
            enumerable: false,
            configurable: false,
          };
        }
        const desc = Object.getOwnPropertyDescriptor(rec.entries, prop);
        if (!desc) return undefined;
        return {
          value: decodeClosureEntry(desc.value),
          writable: true,
          enumerable: desc.enumerable,
          configurable: true,
        };
      },
      defineProperty() {
        throw makeTaggedError("IUI-RT-ABI-001", "Object.defineProperty on tracked closure object is forbidden");
      },
      setPrototypeOf() {
        throw makeTaggedError("IUI-RT-ABI-001", "Object.setPrototypeOf on tracked closure object is forbidden");
      },
    });
    closureProxiesById.set(objId, proxy);
    proxyToClosureObjId.set(proxy, objId);
    return proxy;
  }

  function getLiveClosureCellRecord(cellKey) {
    if (activeTx && activeTx.stagedClosureCells.has(cellKey)) {
      return activeTx.stagedClosureCells.get(cellKey);
    }
    return committedClosureCells.get(cellKey);
  }

  function createOrGetClosureCellHandle(cellKey) {
    if (closureCellHandles.has(cellKey)) {
      return closureCellHandles.get(cellKey);
    }
    const cellHandle = ObjectCreate(null);
    ObjectDefineProperty(cellHandle, "v", {
      enumerable: true,
      configurable: false,
      get() {
        const rec = getLiveClosureCellRecord(cellKey);
        return rec ? decodeClosureEntry(rec.value) : undefined;
      },
      set(nextVal) {
        const curRec = getLiveClosureCellRecord(cellKey);
        if (!curRec) {
          throw makeTaggedError("IUI-RT-EXEC-004", "Unknown closure lexical cell '" + cellKey + "'");
        }
        if (curRec.isConst) {
          throw new TypeError("Assignment to constant variable");
        }
        if (curRec.bypassTxForMutant) {
          const baseDirect = committedClosureCells.get(cellKey) || curRec;
          baseDirect.value = nextVal;
          committedClosureCells.set(cellKey, baseDirect);
          return;
        }
        const tok = getCurrentAllocToken();
        if (readOnlyBarrierStack.length > 0) {
          const top = getTopReadOnlyBarrier();
          if (top && curRec.createdToken === top.token) {
            const encSame = encodeClosureValue(nextVal, 0, tok, new Map());
            if (activeTx) {
              activeTx.stagedClosureCells.set(cellKey, {
                value: encSame,
                createdToken: curRec.createdToken,
                isScopeRoot: curRec.isScopeRoot,
                isConst: curRec.isConst,
                isParam: curRec.isParam,
                bypassTxForMutant: false,
              });
            } else {
              curRec.value = encSame;
            }
            return;
          }
          if (!ALLOW_DERIVED_WRITE_MUTANT) {
            throw makeTaggedError(
              "IUI-RT-BARRIER-006",
              "Read-only write barrier violation in " + getTopReadOnlyBarrierName() + ": cannot mutate persistent lexical variable",
            );
          }
          curRec.value = encodeClosureValue(nextVal, 0, tok, new Map());
          return;
        }
        if (currentExecContext === "INITIALIZATION") {
          curRec.value = encodeClosureValue(nextVal, 0, 0, new Map());
          return;
        }
        if (!activeTx) {
          throw makeTaggedError(
            "IUI-RT-TX-007",
            "Cannot mutate persistent lexical variable outside an active event transaction",
          );
        }
        const encStaged = encodeClosureValue(nextVal, 0, 0, new Map());
        activeTx.stagedClosureCells.set(cellKey, {
          value: encStaged,
          createdToken: curRec.createdToken,
          isScopeRoot: curRec.isScopeRoot,
          isConst: curRec.isConst,
          isParam: curRec.isParam,
          bypassTxForMutant: false,
        });
      },
    });
    ObjectFreeze(cellHandle);
    closureCellBrand.set(cellHandle, cellKey);
    closureCellHandles.set(cellKey, cellHandle);
    return cellHandle;
  }

  function rehydrateRestoredClosureFunctions(encodedRef, liveRawVal) {
    if (!isClosureRefMarker(encodedRef) || liveRawVal === null || typeof liveRawVal !== "object") {
      return;
    }
    const rec = committedClosureObjects.get(encodedRef.__iuiClosureRef);
    if (!rec) return;
    if (rec.kind === "object" && !ArrayIsArray(liveRawVal)) {
      const ks = ObjectKeys(liveRawVal);
      for (let i = 0; i < ks.length; i += 1) {
        const k = ks[i];
        const lv = liveRawVal[k];
        const cv = rec.entries[k];
        if (cv && typeof cv === "object" && cv.__iuiOpaqueSkip === true) {
          rec.entries[k] = lv;
        } else if (isClosureRefMarker(cv) && lv !== null && typeof lv === "object") {
          rehydrateRestoredClosureFunctions(cv, lv);
        }
      }
    }
  }

  const internalTxHook = ObjectCreate(null);
  ObjectDefineProperty(internalTxHook, "regTopFn", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function regTopFn(fnDefId, fnRef) {
      closureBuilders.set(fnDefId, function returnTopFn() {
        return fnRef;
      });
      if (typeof fnRef === "function") {
        const existingMeta = closureFnMetaBrand.get(fnRef);
        const instId = existingMeta ? existingMeta.fnInstId : (nextClosureFnInstId++);
        closureFnMetaBrand.set(fnRef, { fnInstId: instId, fnDefId, cellIds: [] });
        restoredClosureFnsByInstId.set(instId, fnRef);
      }
      return fnRef;
    },
  });
  ObjectDefineProperty(internalTxHook, "regClosure", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function regClosure(fnDefId, builderFn) {
      closureBuilders.set(fnDefId, builderFn);
    },
  });
  ObjectDefineProperty(internalTxHook, "bindClosure", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function bindClosure(fnDefId, cellHandlesArr) {
      const builder = closureBuilders.get(fnDefId);
      if (!builder) {
        throw makeTaggedError(
          "IUI-RT-EXEC-004",
          "Missing registered closure builder '" + String(fnDefId) + "'",
        );
      }
      const handles = ArrayIsArray(cellHandlesArr) ? cellHandlesArr : [];
      const cellIds = new Array(handles.length);
      for (let i = 0; i < handles.length; i += 1) {
        const h = handles[i];
        const cid = h && typeof h === "object" && closureCellBrand.has(h)
          ? closureCellBrand.get(h)
          : null;
        if (!cid) {
          throw makeTaggedError(
            "IUI-RT-EXEC-004",
            "Invalid cell handle passed to bindClosure '" + String(fnDefId) + "'",
          );
        }
        cellIds[i] = cid;
      }
      const fn = builder.apply(null, handles);
      const instId = nextClosureFnInstId++;
      closureFnMetaBrand.set(fn, { fnInstId: instId, fnDefId, cellIds });
      restoredClosureFnsByInstId.set(instId, fn);
      return fn;
    },
  });
  ObjectDefineProperty(internalTxHook, "wrapScope", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function wrapScope(scopeKey, initThunkOrVal) {
      if (scopeRootBindings.has(scopeKey) && !R2_REEXEC_INIT_MUTANT) {
        const existing = scopeRootBindings.get(scopeKey);
        return decodeClosureEntry(existing);
      }
      const rawInit = typeof initThunkOrVal === "function" ? initThunkOrVal() : initThunkOrVal;
      const enc = encodeClosureValue(rawInit, 0, getCurrentAllocToken(), new Map());
      scopeRootBindings.set(scopeKey, enc);
      if (activeScopeLogicStaging) {
        activeScopeLogicStaging.newScopeRootKeys.push(scopeKey);
      }
      return decodeClosureEntry(enc);
    },
  });
  ObjectDefineProperty(internalTxHook, "scopeCell", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function scopeCell(cellKey, initFn) {
      if (committedClosureCells.has(cellKey) && !R2_REEXEC_INIT_MUTANT) {
        return createOrGetClosureCellHandle(cellKey);
      }
      const rawInit = initFn();
      const enc = encodeClosureValue(rawInit, 0, getCurrentAllocToken(), new Map());
      committedClosureCells.set(cellKey, {
        value: enc,
        createdToken: 0,
        isScopeRoot: true,
        isConst: false,
        isParam: false,
        bypassTxForMutant: false,
      });
      if (activeScopeLogicStaging) {
        activeScopeLogicStaging.newClosureCellIds.push(cellKey);
      }
      return createOrGetClosureCellHandle(cellKey);
    },
  });
  ObjectDefineProperty(internalTxHook, "wrapLocal", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function wrapLocal(rawInit) {
      const enc = encodeClosureValue(rawInit, 0, getCurrentAllocToken(), new Map());
      return decodeClosureEntry(enc);
    },
  });
  ObjectDefineProperty(internalTxHook, "paramCell", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function paramCell(rawInit) {
      const cellKey = "__local_cell_" + String(nextLocalCellSeq++);
      const tok = getCurrentAllocToken();
      const skipNumeric = R2_IGNORE_NUMERIC_PARAM_MUTANT && typeof rawInit === "number";
      const skipAllParam = R2_SKIP_PARAM_MUTANT;
      const skipObject =
        (R2_IGNORE_OBJECT_PARAM_MUTANT || skipAllParam) &&
        rawInit !== null &&
        typeof rawInit === "object";
      const enc = skipObject ? rawInit : encodeClosureValue(rawInit, 0, tok, new Map());
      const bypassTx = Boolean(skipNumeric || skipAllParam);
      const cellRec = {
        value: enc,
        createdToken: tok,
        isScopeRoot: false,
        isConst: false,
        isParam: true,
        bypassTxForMutant: bypassTx,
      };
      committedClosureCells.set(cellKey, cellRec);
      if (activeTx && !bypassTx) {
        activeTx.stagedClosureCells.set(cellKey, cellRec);
        activeTx.newClosureCellIds.add(cellKey);
      } else if (activeScopeLogicStaging) {
        activeScopeLogicStaging.newClosureCellIds.push(cellKey);
      }
      return createOrGetClosureCellHandle(cellKey);
    },
  });
  ObjectDefineProperty(internalTxHook, "localCell", {
    enumerable: false,
    configurable: false,
    writable: false,
    value: function localCell(rawInit, isConst) {
      const cellKey = "__local_cell_" + String(nextLocalCellSeq++);
      const tok = getCurrentAllocToken();
      const enc = encodeClosureValue(rawInit, 0, tok, new Map());
      const cellRec = {
        value: enc,
        createdToken: tok,
        isScopeRoot: false,
        isConst: Boolean(isConst),
        isParam: false,
        bypassTxForMutant: false,
      };
      committedClosureCells.set(cellKey, cellRec);
      if (activeTx) {
        activeTx.stagedClosureCells.set(cellKey, cellRec);
        activeTx.newClosureCellIds.add(cellKey);
      } else if (activeScopeLogicStaging) {
        activeScopeLogicStaging.newClosureCellIds.push(cellKey);
      }
      return createOrGetClosureCellHandle(cellKey);
    },
  });
  ObjectFreeze(internalTxHook);

  function gcUnreachableClosureHeap() {
    if (activeTx || activeScopeLogicStaging || currentExecContext !== "IDLE") {
      return;
    }
    const reachableObjs = new Set();
    const reachableCells = new Set();
    const objQueue = [];
    const cellQueue = [];

    function markEntry(val) {
      if (val === null || val === undefined) return;
      if (isClosureRefMarker(val)) {
        const oid = val.__iuiClosureRef;
        if (!reachableObjs.has(oid) && committedClosureObjects.has(oid)) {
          reachableObjs.add(oid);
          objQueue.push(oid);
        }
        return;
      }
      if (isClosureFnMarker(val)) {
        for (let i = 0; i < val.cellIds.length; i += 1) {
          const cid = val.cellIds[i];
          if (!reachableCells.has(cid) && committedClosureCells.has(cid)) {
            reachableCells.add(cid);
            cellQueue.push(cid);
          }
        }
        return;
      }
      if (typeof val === "function") {
        if (closureFnMetaBrand.has(val)) {
          const fm = closureFnMetaBrand.get(val);
          for (let i = 0; i < fm.cellIds.length; i += 1) {
            const cid = fm.cellIds[i];
            if (!reachableCells.has(cid) && committedClosureCells.has(cid)) {
              reachableCells.add(cid);
              cellQueue.push(cid);
            }
          }
        }
        return;
      }
      if (typeof val === "object") {
        if (proxyToClosureObjId.has(val)) {
          const oid = proxyToClosureObjId.get(val);
          if (!reachableObjs.has(oid) && committedClosureObjects.has(oid)) {
            reachableObjs.add(oid);
            objQueue.push(oid);
          }
          return;
        }
        if (closureCellBrand.has(val)) {
          const cid = closureCellBrand.get(val);
          if (!reachableCells.has(cid) && committedClosureCells.has(cid)) {
            reachableCells.add(cid);
            cellQueue.push(cid);
          }
        }
      }
    }

    scopeRootBindings.forEach((v) => markEntry(v));
    committedClosureCells.forEach((rec, cid) => {
      if (rec.isScopeRoot && !reachableCells.has(cid)) {
        reachableCells.add(cid);
        cellQueue.push(cid);
      }
    });
    scopes.forEach((s) => {
      const ks = ObjectKeys(s.rawSymbols);
      for (let i = 0; i < ks.length; i += 1) {
        markEntry(s.rawSymbols[ks[i]]);
      }
    });
    staticEventDispatchers.forEach((rec) => markEntry(rec.handlerFn));
    dynamicEventsByOwnerFrag.forEach((evMap) => {
      evMap.forEach((evRec) => markEntry(evRec.handlerFn));
    });
    derivedSlots.forEach((slot) => markEntry(slot.thunk));

    while (objQueue.length > 0 || cellQueue.length > 0) {
      while (cellQueue.length > 0) {
        const cid = cellQueue.pop();
        const cRec = committedClosureCells.get(cid);
        if (cRec) markEntry(cRec.value);
      }
      while (objQueue.length > 0) {
        const oid = objQueue.pop();
        const oRec = committedClosureObjects.get(oid);
        if (!oRec) continue;
        if (oRec.kind === "array") {
          for (let i = 0; i < oRec.entries.length; i += 1) {
            markEntry(oRec.entries[i]);
          }
        } else {
          const ks = ObjectKeys(oRec.entries);
          for (let i = 0; i < ks.length; i += 1) {
            markEntry(oRec.entries[ks[i]]);
          }
        }
      }
    }

    const deadCellKeys = [];
    committedClosureCells.forEach((rec, cid) => {
      if (!rec.isScopeRoot && !reachableCells.has(cid)) {
        deadCellKeys.push(cid);
      }
    });
    for (let i = 0; i < deadCellKeys.length; i += 1) {
      committedClosureCells.delete(deadCellKeys[i]);
      closureCellHandles.delete(deadCellKeys[i]);
    }

    const deadObjIds = [];
    committedClosureObjects.forEach((_rec, oid) => {
      if (!reachableObjs.has(oid)) {
        deadObjIds.push(oid);
      }
    });
    for (let i = 0; i < deadObjIds.length; i += 1) {
      committedClosureObjects.delete(deadObjIds[i]);
      closureProxiesById.delete(deadObjIds[i]);
    }
  }

  function serializeClosureEntryForCheckpoint(entry) {
    if (entry === undefined) return { __iuiPrim: "undefined" };
    if (typeof entry === "number") {
      if (entry !== entry) return { __iuiPrim: "NaN" };
      if (entry === Infinity) return { __iuiPrim: "Infinity" };
      if (entry === -Infinity) return { __iuiPrim: "-Infinity" };
      return entry;
    }
    if (entry === null || typeof entry === "boolean" || typeof entry === "string") {
      return entry;
    }
    if (isClosureRefMarker(entry)) {
      return { __iuiClosureRef: entry.__iuiClosureRef };
    }
    if (isClosureFnMarker(entry)) {
      return {
        __iuiClosureFn: entry.__iuiClosureFn,
        fnInstId: entry.fnInstId,
        cellIds: entry.cellIds.slice(),
      };
    }
    if (typeof entry === "function") {
      if (closureFnMetaBrand.has(entry)) {
        const fm = closureFnMetaBrand.get(entry);
        return {
          __iuiClosureFn: fm.fnDefId,
          fnInstId: fm.fnInstId,
          cellIds: fm.cellIds.slice(),
        };
      }
      return { __iuiOpaqueSkip: true };
    }
    if (typeof entry === "object") {
      if (proxyToClosureObjId.has(entry)) {
        return { __iuiClosureRef: proxyToClosureObjId.get(entry) };
      }
      if (stateHandleBrand.has(entry)) {
        return { __iuiHandleRef: "state", id: stateHandleBrand.get(entry) };
      }
      if (resourceHandleBrand.has(entry)) {
        return { __iuiHandleRef: "resource", id: resourceHandleBrand.get(entry) };
      }
    }
    return { __iuiOpaqueSkip: true };
  }

  function cloneClosureObjectOnRestoreForSplitMutant(origId) {
    const orig = committedClosureObjects.get(origId);
    if (!orig) return origId;
    const dupId = nextClosureObjId++;
    const clonedEntries = orig.kind === "array"
      ? orig.entries.slice()
      : Object.assign({}, orig.entries);
    committedClosureObjects.set(dupId, {
      kind: orig.kind,
      depth: orig.depth,
      createdToken: 0,
      entries: clonedEntries,
    });
    getOrCreateClosureProxy(dupId);
    return dupId;
  }

  function deserializeClosureEntryFromCheckpoint(raw, resetDataForMutant) {
    if (raw === null || typeof raw !== "object") {
      if (resetDataForMutant) {
        if (typeof raw === "number") return 0;
        if (typeof raw === "string") return "";
        if (typeof raw === "boolean") return false;
      }
      return raw;
    }
    if (typeof raw.__iuiClosureRef === "number") {
      let targetId = raw.__iuiClosureRef;
      if (R2_SPLIT_SHARED_OBJ_MUTANT) {
        if (seenObjRefOnRestoreForMutant.has(targetId)) {
          targetId = cloneClosureObjectOnRestoreForSplitMutant(targetId);
        } else {
          seenObjRefOnRestoreForMutant.add(targetId);
        }
      }
      return { __iuiClosureRef: targetId };
    }
    if (typeof raw.__iuiClosureFn === "string") {
      return {
        __iuiClosureFn: raw.__iuiClosureFn,
        fnInstId: typeof raw.fnInstId === "number" ? raw.fnInstId : undefined,
        cellIds: ArrayIsArray(raw.cellIds) ? raw.cellIds.slice() : [],
        fromCheckpoint: true,
      };
    }
    if (typeof raw.__iuiPrim === "string") {
      if (raw.__iuiPrim === "undefined") return undefined;
      if (raw.__iuiPrim === "NaN") return NaN;
      if (raw.__iuiPrim === "Infinity") return Infinity;
      if (raw.__iuiPrim === "-Infinity") return -Infinity;
    }
    if (typeof raw.__iuiHandleRef === "string" && typeof raw.id === "string") {
      if (raw.__iuiHandleRef === "state") return createOrGetStateHandle(raw.id);
      if (raw.__iuiHandleRef === "resource") {
        return resourceSlots.has(raw.id)
          ? resourceSlots.get(raw.id).handle
          : createResourceHandle(raw.id);
      }
    }
    if (raw.__iuiOpaqueSkip === true) {
      return { __iuiOpaqueSkip: true };
    }
    return raw;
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
          const val = target[prop];
          if (val && typeof val === "object" && closureCellBrand.has(val)) {
            return val.v;
          }
          return val;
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
              !eventDispatcherBrand.has(symVal) &&
              !proxyToClosureObjId.has(symVal) &&
              !closureCellBrand.has(symVal)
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
    pushReadOnlyBarrier("PURE_DERIVED");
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
      popReadOnlyBarrier();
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
      pushReadOnlyBarrier("INITIALIZATION_THUNK");
      let rawInit;
      try {
        rawInit = initThunk();
      } finally {
        popReadOnlyBarrier();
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
      pushReadOnlyBarrier(context);
      try {
        return computeThunk();
      } finally {
        popReadOnlyBarrier();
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
        const topBarrier = getTopReadOnlyBarrierName();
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
      let localKeyType = null;
      if (rawKey !== null && rawKey !== undefined) {
        if (typeof rawKey !== "string" && typeof rawKey !== "number") {
          throw makeTaggedError("IUI-RT-VAL-005", "JSX key must be string, number, or null");
        }
        if (typeof rawKey === "number") {
          if (!NumberIsFinite(rawKey)) {
            throw makeTaggedError("IUI-RT-VAL-005", "JSX numeric key must be finite");
          }
          localKeyType = "number";
          localKey = rawKey === 0 ? "0" : String(rawKey);
        } else {
          if (rawKey.length > 512) {
            throw makeTaggedError("IUI-RT-VAL-005", "JSX key length (" + rawKey.length + ") exceeds maxKeyLength (512)");
          }
          if (rawKey.indexOf("\\0") !== -1 || hasUnpairedSurrogate(rawKey)) {
            throw makeTaggedError("IUI-RT-VAL-005", "JSX key contains illegal NUL or unpaired UTF-16 surrogate");
          }
          localKeyType = "string";
          localKey = rawKey;
        }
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
        localKeyType,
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
  function hasUnpairedSurrogate(str) {
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 >= str.length) return true;
        const next = str.charCodeAt(i + 1);
        if (next < 0xdc00 || next > 0xdfff) return true;
        i += 1;
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
    }
    return false;
  }

  function encodeDynamicIdSegment(raw) {
    const s = String(raw);
    let out = "";
    for (let i = 0; i < s.length; i += 1) {
      const ch = s.charAt(i);
      if (ch === "%") out += "%25";
      else if (ch === "/") out += "%2F";
      else if (ch === ":") out += "%3A";
      else if (ch === "|") out += "%7C";
      else if (ch === "#") out += "%23";
      else if (ch === "$") out += "%24";
      else if (ch === "\\n") out += "%0A";
      else if (ch === "\\r") out += "%0D";
      else if (ch === "\\0") out += "%00";
      else out += ch;
    }
    return out;
  }

  function rerootDynamicSubtree(vnode, actualParentScopePath, unkeyedIdPrefix, ordinalInParent, capture) {
    if (!vnode || typeof vnode !== "object") return;
    if (vnode.__iuiVNode === "element") {
      let nextNodeId;
      if (vnode.localKey !== null && vnode.localKey !== undefined) {
        const keySeg = vnode.localKeyType === "number"
          ? ("n$" + String(vnode.localKey))
          : ("s$" + encodeDynamicIdSegment(vnode.localKey));
        nextNodeId = actualParentScopePath + "/" + vnode.componentType + ":" + keySeg;
        if (capture && capture.usedElementIds) {
          const seenCnt = capture.usedElementIds.get(nextNodeId) || 0;
          capture.usedElementIds.set(nextNodeId, seenCnt + 1);
          if (seenCnt > 0) {
            nextNodeId = nextNodeId + "#dup$" + String(seenCnt);
          }
        }
      } else {
        nextNodeId = unkeyedIdPrefix + "/" + vnode.componentType + ":u$" + String(ordinalInParent);
      }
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
      }
      vnode.parentScopePath = actualParentScopePath;
      vnode.nodeId = nextNodeId;
      const chs = vnode.children || [];
      for (let i = 0; i < chs.length; i += 1) {
        rerootDynamicSubtree(chs[i], vnode.nodeId, vnode.nodeId, i, capture);
      }
    } else if (vnode.__iuiVNode === "fragment") {
      const fragNodeId = unkeyedIdPrefix + "/dynFrag:" + String(ordinalInParent);
      vnode.nodeId = fragNodeId;
      vnode.parentScopePath = actualParentScopePath;
      const chs = vnode.children || [];
      for (let i = 0; i < chs.length; i += 1) {
        rerootDynamicSubtree(chs[i], fragNodeId, fragNodeId, i, capture);
      }
    } else if (vnode.__iuiVNode === "text") {
      vnode.nodeId = unkeyedIdPrefix + "/dynText:" + String(ordinalInParent);
      vnode.parentScopePath = actualParentScopePath;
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
        case "PING_HEALTH": {
          return JSONStringify({ ok: true });
        }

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
          const closureSnap = meta.committedClosureState;
          if (closureSnap && typeof closureSnap === "object") {
            seenObjRefOnRestoreForMutant.clear();
            mergedCellIdsByFnDefForMutant.clear();
            nextClosureObjId = MathMax(1, Number(closureSnap.nextObjId) || 1);
            nextLocalCellSeq = MathMax(nextLocalCellSeq, Number(closureSnap.nextCellSeq) || 1);
            nextClosureFnInstId = MathMax(nextClosureFnInstId, Number(closureSnap.nextFnInstId) || 1);
            const rawObjs = closureSnap.objects && typeof closureSnap.objects === "object"
              ? closureSnap.objects
              : {};
            const objIds = ObjectKeys(rawObjs);
            // Pass 1: register object shells first so forward/cyclic __iuiClosureRef pointers resolve cleanly
            for (let i = 0; i < objIds.length; i += 1) {
              const idNum = Number(objIds[i]);
              const oRec = rawObjs[objIds[i]];
              if (!oRec || typeof oRec !== "object") continue;
              committedClosureObjects.set(idNum, {
                kind: oRec.kind === "array" ? "array" : "object",
                depth: Number(oRec.depth) || 0,
                createdToken: 0,
                entries: oRec.kind === "array" ? [] : {},
              });
              getOrCreateClosureProxy(idNum);
            }
            // Pass 2: populate deserialized entries
            for (let i = 0; i < objIds.length; i += 1) {
              const idNum = Number(objIds[i]);
              const oRec = rawObjs[objIds[i]];
              const targetRec = committedClosureObjects.get(idNum);
              if (!oRec || typeof oRec !== "object" || !targetRec) continue;
              if (targetRec.kind === "array" && ArrayIsArray(oRec.entries)) {
                if (R2_RESTORE_RESET_DATA_MUTANT) {
                  targetRec.entries = [];
                } else {
                  const decArr = new Array(oRec.entries.length);
                  for (let j = 0; j < oRec.entries.length; j += 1) {
                    decArr[j] = deserializeClosureEntryFromCheckpoint(oRec.entries[j], false);
                  }
                  targetRec.entries = decArr;
                }
              } else {
                const decObj = {};
                const srcEnt = oRec.entries && typeof oRec.entries === "object" ? oRec.entries : {};
                const eks = ObjectKeys(srcEnt);
                for (let j = 0; j < eks.length; j += 1) {
                  decObj[eks[j]] = deserializeClosureEntryFromCheckpoint(
                    srcEnt[eks[j]],
                    R2_RESTORE_RESET_DATA_MUTANT,
                  );
                }
                targetRec.entries = decObj;
              }
            }
            const rawRoots = closureSnap.scopeRoots && typeof closureSnap.scopeRoots === "object"
              ? closureSnap.scopeRoots
              : {};
            const rootKeys = ObjectKeys(rawRoots);
            for (let i = 0; i < rootKeys.length; i += 1) {
              const rk = rootKeys[i];
              scopeRootBindings.set(rk, deserializeClosureEntryFromCheckpoint(rawRoots[rk], false));
            }
            if (closureSnap.cells && typeof closureSnap.cells === "object") {
              const allCellKeys = ObjectKeys(closureSnap.cells);
              for (let i = 0; i < allCellKeys.length; i += 1) {
                const ck = allCellKeys[i];
                const cMeta = closureSnap.cells[ck];
                if (!cMeta || typeof cMeta !== "object") continue;
                const isRoot = Boolean(cMeta.isScopeRoot);
                committedClosureCells.set(ck, {
                  value: deserializeClosureEntryFromCheckpoint(
                    cMeta.value,
                    !isRoot && R2_RESTORE_RESET_DATA_MUTANT,
                  ),
                  createdToken: 0,
                  isScopeRoot: isRoot,
                  isConst: Boolean(cMeta.isConst),
                  isParam: Boolean(cMeta.isParam),
                  bypassTxForMutant: false,
                });
                createOrGetClosureCellHandle(ck);
              }
            } else {
              const rawCells = closureSnap.scopeCells && typeof closureSnap.scopeCells === "object"
                ? closureSnap.scopeCells
                : {};
              const cellKeys = ObjectKeys(rawCells);
              for (let i = 0; i < cellKeys.length; i += 1) {
                const ck = cellKeys[i];
                committedClosureCells.set(ck, {
                  value: deserializeClosureEntryFromCheckpoint(rawCells[ck], false),
                  createdToken: 0,
                  isScopeRoot: true,
                  isConst: false,
                  isParam: false,
                  bypassTxForMutant: false,
                });
                createOrGetClosureCellHandle(ck);
              }
            }
          }
          return JSONStringify({ ok: true });
        }

        case "VERIFY_RESTORED_BEHAVIOR": {
          let callableFnCount = 0;
          const seenFns = new Set();
          function verifyRestoredEntry(val, label) {
            if (val === null || val === undefined) return;
            if (val && typeof val === "object" && val.__iuiOpaqueSkip === true) {
              throw makeTaggedError(
                "IUI-RT-EXEC-004",
                "Unrecoverable opaque function residue found at '" + label + "' during checkpoint restore",
              );
            }
            if (isClosureRefMarker(val)) {
              if (!committedClosureObjects.has(val.__iuiClosureRef)) {
                throw makeTaggedError(
                  "IUI-RT-EXEC-004",
                  "Dangling closure object reference #" + String(val.__iuiClosureRef) + " at '" + label + "'",
                );
              }
              return;
            }
            if (isClosureFnMarker(val)) {
              const fn = materializeClosureFnMarker(val);
              if (!R2_RESTORE_FN_UNDEFINED_MUTANT && typeof fn !== "function") {
                throw makeTaggedError(
                  "IUI-RT-EXEC-004",
                  "Restored closure at '" + label + "' is not callable",
                );
              }
              if (typeof fn === "function" && !seenFns.has(fn)) {
                seenFns.add(fn);
                callableFnCount += 1;
              }
              return;
            }
            if (typeof val === "function") {
              if (!seenFns.has(val)) {
                seenFns.add(val);
                callableFnCount += 1;
              }
            }
          }

          scopeRootBindings.forEach((v, rk) => verifyRestoredEntry(v, "scopeRoot:" + rk));
          committedClosureCells.forEach((rec, ck) => verifyRestoredEntry(rec.value, "cell:" + ck));
          committedClosureObjects.forEach((rec, oid) => {
            if (rec.kind === "array") {
              for (let i = 0; i < rec.entries.length; i += 1) {
                verifyRestoredEntry(rec.entries[i], "obj#" + String(oid) + "[" + String(i) + "]");
              }
            } else {
              const ks = ObjectKeys(rec.entries);
              for (let i = 0; i < ks.length; i += 1) {
                verifyRestoredEntry(rec.entries[ks[i]], "obj#" + String(oid) + "." + ks[i]);
              }
            }
          });
          scopes.forEach((s, sid) => {
            const ks = ObjectKeys(s.rawSymbols);
            for (let i = 0; i < ks.length; i += 1) {
              verifyRestoredEntry(s.rawSymbols[ks[i]], "scope:" + sid + "." + ks[i]);
            }
          });

          let dynEvCount = 0;
          dynamicEventsByOwnerFrag.forEach((m) => {
            m.forEach((evRec, evId) => {
              if (typeof evRec.handlerFn !== "function") {
                throw makeTaggedError("IUI-RT-TX-007", "Dynamic event '" + evId + "' missing callable handler");
              }
              dynEvCount += 1;
            });
          });
          staticEventDispatchers.forEach((evRec, evId) => {
            if (typeof evRec.handlerFn !== "function") {
              throw makeTaggedError("IUI-RT-TX-007", "Static event '" + evId + "' missing callable handler");
            }
          });

          return JSONStringify({
            ok: true,
            stateSlotCount: committedStateValues.size,
            closureCellCount: committedClosureCells.size,
            closureObjectCount: committedClosureObjects.size,
            callableFunctionBindingCount: callableFnCount,
            eventBindingCount: staticEventDispatchers.size + dynEvCount,
          });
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
            newClosureObjIds: [],
            newClosureCellIds: [],
            newScopeRootKeys: [],
            derivedInitDiagnostics: [],
          };
          const prevCtx = currentExecContext;
          currentExecContext = "INITIALIZATION";
          activeScopeLogicStaging = staging;
          try {
            // Positional injection (0: runtime_bridge, 1: doc_scope, 2: block_scope) with internalTxHook as receiver
            frag.fn.call(internalTxHook, runtimeBridge, docScopeObj, blockScopeObj);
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
            for (let i = 0; i < staging.newClosureObjIds.length; i += 1) {
              const oid = staging.newClosureObjIds[i];
              committedClosureObjects.delete(oid);
              closureProxiesById.delete(oid);
            }
            for (let i = 0; i < staging.newClosureCellIds.length; i += 1) {
              const cid = staging.newClosureCellIds[i];
              committedClosureCells.delete(cid);
              closureCellHandles.delete(cid);
            }
            for (let i = 0; i < staging.newScopeRootKeys.length; i += 1) {
              scopeRootBindings.delete(staging.newScopeRootKeys[i]);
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
            disp = frag.fn.call(internalTxHook, runtimeBridge, docScopeObj, blockScopeObj);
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
          pushReadOnlyBarrier("PURE_PROP");
          try {
            const rawVal = frag.fn.call(internalTxHook, runtimeBridge, docScopeObj, blockScopeObj);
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
            popReadOnlyBarrier();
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
            usedElementIds: new Map(),
            ordinalByPrefix: new Map(),
            referencedResourceIds: [],
            nodeCount: 0,
          };
          const prevCtx = currentExecContext;
          const prevCapture = activeRenderCapture;
          currentExecContext = "PURE_RENDER";
          activeRenderCapture = capture;
          pushReadOnlyBarrier("PURE_RENDER");
          try {
            const rawOut = frag.fn.call(internalTxHook, runtimeBridge, docScopeObj, blockScopeObj);
            const normalized = [];
            normalizeDynamicChildren(ArrayIsArray(rawOut) ? rawOut : [rawOut], 1, normalized);
            for (let i = 0; i < normalized.length; i += 1) {
              const rootVn = normalized[i];
              const rootParentScope =
                typeof meta.parentNodeId === "string" && meta.parentNodeId.length > 0
                  ? meta.parentNodeId
                  : (rootVn && typeof rootVn.parentScopePath === "string")
                    ? rootVn.parentScopePath
                    : meta.scopeId;
              const rootUnkeyedPrefix =
                typeof meta.exprNodeId === "string" && meta.exprNodeId.length > 0
                  ? meta.exprNodeId
                  : rootParentScope;
              rerootDynamicSubtree(rootVn, rootParentScope, rootUnkeyedPrefix, i, capture);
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
            popReadOnlyBarrier();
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
            stagedClosureObjects: new Map(),
            newClosureObjIds: new Set(),
            stagedClosureCells: new Map(),
            newClosureCellIds: new Set(),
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
            // Keep activeTx staged until ABORT_STAGED_TX executes atomic two-phase rollback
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
          activeTx.stagedClosureObjects.forEach((rec, oid) => {
            committedClosureObjects.set(oid, rec);
          });
          activeTx.stagedClosureCells.forEach((rec, cid) => {
            committedClosureCells.set(cid, rec);
          });
          totalCommittedClickCount += 1;
          activeTx = null;
          return JSONStringify({ ok: true, committedStateIds: committedIds });
        }

        case "ABORT_STAGED_TX": {
          // Always reset execution context / barrier stacks in case QuickJS uncatchable CPU interrupt unwound mid-frame
          currentExecContext = "IDLE";
          readOnlyBarrierStack.length = 0;
          activeDerivedEvalMeta = null;
          activeRenderCapture = null;

          if (activeTx) {
            const wasCpuTimeout = Boolean(meta.wasCpuTimeout);
            if (PARTIAL_ROLLBACK_MUTANT && activeTx.firstDirtyOrder.length > 0) {
              const leakedId = activeTx.firstDirtyOrder[0];
              committedStateValues.set(leakedId, activeTx.stagedState.get(leakedId));
            }

            const keepAllClosureMutations =
              R1_KEEP_PLAIN_CLOSURE_MUTANT ||
              (wasCpuTimeout && R1_KEEP_ON_CPU_TIMEOUT_MUTANT);

            if (keepAllClosureMutations) {
              activeTx.stagedClosureObjects.forEach((rec, oid) => {
                committedClosureObjects.set(oid, rec);
              });
              activeTx.stagedClosureCells.forEach((rec, cid) => {
                committedClosureCells.set(cid, rec);
              });
            } else {
              if (R1_TOP_LEVEL_OBJ_ONLY_MUTANT) {
                activeTx.stagedClosureObjects.forEach((rec, oid) => {
                  if (rec.depth > 0) {
                    committedClosureObjects.set(oid, rec);
                  } else if (activeTx.newClosureObjIds.has(oid)) {
                    committedClosureObjects.delete(oid);
                    closureProxiesById.delete(oid);
                  }
                });
              } else if (R1_IGNORE_NESTED_ARR_MUTANT) {
                activeTx.stagedClosureObjects.forEach((rec, oid) => {
                  if (rec.kind === "array") {
                    committedClosureObjects.set(oid, rec);
                  } else if (activeTx.newClosureObjIds.has(oid)) {
                    committedClosureObjects.delete(oid);
                    closureProxiesById.delete(oid);
                  }
                });
              } else {
                activeTx.newClosureObjIds.forEach((oid) => {
                  committedClosureObjects.delete(oid);
                  closureProxiesById.delete(oid);
                });
              }

              if (R1_KEEP_LEXICAL_CELL_MUTANT) {
                activeTx.stagedClosureCells.forEach((rec, cid) => {
                  committedClosureCells.set(cid, rec);
                });
              } else if (R2_KEEP_FACTORY_INC_MUTANT) {
                activeTx.stagedClosureCells.forEach((rec, cid) => {
                  if (!rec.isScopeRoot) {
                    committedClosureCells.set(cid, rec);
                  } else if (activeTx.newClosureCellIds.has(cid)) {
                    committedClosureCells.delete(cid);
                    closureCellHandles.delete(cid);
                  }
                });
              } else {
                activeTx.newClosureCellIds.forEach((cid) => {
                  committedClosureCells.delete(cid);
                  closureCellHandles.delete(cid);
                });
              }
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
          gcUnreachableClosureHeap();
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
          const closureObjectsOut = {};
          committedClosureObjects.forEach((rec, oid) => {
            if (rec.kind === "array") {
              const serArr = new Array(rec.entries.length);
              for (let i = 0; i < rec.entries.length; i += 1) {
                serArr[i] = serializeClosureEntryForCheckpoint(rec.entries[i]);
              }
              closureObjectsOut[String(oid)] = {
                kind: "array",
                depth: rec.depth,
                entries: serArr,
              };
            } else {
              const serObj = {};
              const ks = ObjectKeys(rec.entries);
              for (let i = 0; i < ks.length; i += 1) {
                serObj[ks[i]] = serializeClosureEntryForCheckpoint(rec.entries[ks[i]]);
              }
              closureObjectsOut[String(oid)] = {
                kind: "object",
                depth: rec.depth,
                entries: serObj,
              };
            }
          });
          const scopeRootsOut = {};
          scopeRootBindings.forEach((val, rk) => {
            scopeRootsOut[rk] = serializeClosureEntryForCheckpoint(val);
          });
          const scopeCellsOut = {};
          const allCellsOut = {};
          committedClosureCells.forEach((rec, ck) => {
            const serVal = serializeClosureEntryForCheckpoint(rec.value);
            if (rec.isScopeRoot) {
              scopeCellsOut[ck] = serVal;
            }
            allCellsOut[ck] = {
              value: serVal,
              isScopeRoot: Boolean(rec.isScopeRoot),
              isConst: Boolean(rec.isConst),
              isParam: Boolean(rec.isParam),
            };
          });
          return JSONStringify({
            ok: true,
            committedState: statesOut,
            derivedState: derivedOut,
            stateInitCounts: initCountsOut,
            committedClosureState: {
              nextObjId: nextClosureObjId,
              nextCellSeq: nextLocalCellSeq,
              nextFnInstId: nextClosureFnInstId,
              objects: closureObjectsOut,
              scopeRoots: scopeRootsOut,
              scopeCells: scopeCellsOut,
              cells: allCellsOut,
            },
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
          committedClosureObjects.clear();
          closureProxiesById.clear();
          scopeRootBindings.clear();
          committedClosureCells.clear();
          closureCellHandles.clear();
          closureBuilders.clear();
          restoredClosureFnsByInstId.clear();
          mergedCellIdsByFnDefForMutant.clear();
          seenObjRefOnRestoreForMutant.clear();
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
