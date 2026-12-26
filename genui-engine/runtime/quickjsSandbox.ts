/**
 * Phase 03 Formal Isolated Execution Runtime (`QuickJsSandboxHost`).
 *
 * Key properties:
 * - One isolated `QuickJSRuntime` + `QuickJSContext` per 5-field `StateIdentity`
 * - Zero host DOM / `window` / `document` / `fetch` / Cookie / `localStorage` / `IndexedDB`
 * - Frozen `Object.prototype` / `Array.prototype` inside every realm
 * - Deterministic CPU interrupt handler, hard memory limit, hard stack limit
 * - Atomic two-phase commit (`stage -> host validate -> commit/abort`) so failures NEVER
 *   corrupt state or commit half-rendered trees
 * - Event & async resource patches reuse the ALREADY-compiled program function (`reusedCompiledProgram: true`, zero `evalCode`)
 * - Full state snapshot export/restore enabling Worker crash recovery & idle hibernation
 * - Strict `maxEventsPerMessage` cap + `maxRecoveryRetries` safety
 */

import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import {
  buildPatchEnvelope,
  checkProtocolCompatibility,
  computeContentHash,
  computeTreeHash,
  createRuntimeError,
  CURRENT_PROTOCOL_VERSION,
  diffTrees,
  isSameStateIdentity,
  isolateKeyOf,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  validateAsyncResourcePatch,
  validateEventDispatch,
  validateProgramUpdate,
  validateRenderTree,
  validateStateIdentity,
  validateWireMessageSize,
  type AsyncResourcePatch,
  type CapabilityResult,
  type EventDispatch,
  type ExecutionStats,
  type ProgramUpdate,
  type RenderInstruction,
  type RenderPatchEnvelope,
  type RuntimeError,
  type RuntimeErrorCode,
  type RuntimeLimits,
  type SafePropValue,
  type StateIdentity,
  type VersionGapPolicy,
  type VNode,
} from '../protocol/index.ts';

export type CapabilityHandler = (args: SafePropValue) => SafePropValue;
export type SandboxResult<T> = { ok: true; value: T } | { ok: false; error: RuntimeError };

export interface SerializedResourceVersion {
  readonly resourceId: string;
  readonly version: number;
  readonly status: string;
}

export interface IsolateStateCheckpoint {
  readonly identity: StateIdentity;
  readonly programVersion: number;
  readonly programCodeHash: string;
  readonly lastEventSequence: number;
  readonly resourceVersions: readonly SerializedResourceVersion[];
  readonly stateJson: string;
  readonly resourcesJson: string;
  readonly checkpointHash: string;
}

export function computeCheckpointHash(cp: Omit<IsolateStateCheckpoint, 'checkpointHash'>): string {
  return computeContentHash(
    JSON.stringify({
      id: isolateKeyOf(cp.identity),
      ver: cp.programVersion,
      codeHash: cp.programCodeHash,
      seq: cp.lastEventSequence,
      resVer: cp.resourceVersions,
      state: cp.stateJson,
      resources: cp.resourcesJson,
    }),
  );
}

let cachedModulePromise: Promise<QuickJSWASMModule> | null = null;

export async function getQuickJsModule(): Promise<QuickJSWASMModule> {
  if (!cachedModulePromise) {
    cachedModulePromise = newQuickJSWASMModuleFromVariant(variant);
  }
  return cachedModulePromise;
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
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
  var __authority = Object.freeze({ itemsBySku: Object.freeze({}), items: Object.freeze([]), citationsByDocId: Object.freeze({}), defaultSkuIds: Object.freeze([]), selectableSkuIds: Object.freeze([]), proposalQuantities: Object.freeze({}), budgetMaxCent: null, headcount: null, proposalId: null, proposalStatus: "PENDING" });
  var __proposalDraft = null;
  var __proposalBudgetCent;
  var __handlers = Object.create(null);
  var __activeEventIds = [];
  var __activeVersion = 0;
  var __activeCompleted = false;
  var __currentProgram = null;
  var __staged = null;
  var __scopeStack = [];
  var __containerStack = [];
  var __renderSeenIds = Object.create(null);
  var __renderSeenHooks = Object.create(null);
  var __visitedStateKeys = Object.create(null);
  var __SCOPED_STATE_PREFIX = "scope::";

  function __txt(v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
    return String(v);
  }

  function __key(blockId, comp, explicitKey, fallbackPath) {
    // Combine explicit/inherited key with AST fallbackPath so multiple sibling nodes
    // sharing a keyed parent (e.g. Ping & Delete buttons inside <Row key={fid}>)
    // NEVER collide on node.id or overwrite each other's event handlers.
    // Unkeyed static nodes (explicitKey === null) keep the exact legacy format.
    var hasExplicit = explicitKey !== undefined && explicitKey !== null;
    var k = hasExplicit ? String(explicitKey) + "@" + fallbackPath : fallbackPath;
    var prefix = __scopeStack.length > 0 ? __scopeStack[__scopeStack.length - 1] + "/" : "";
    var baseId = prefix + blockId + ":" + comp + ":" + k;
    if (__hasOwn.call(__renderSeenIds, baseId)) {
      var dupSeq = __renderSeenIds[baseId] + 1;
      __renderSeenIds[baseId] = dupSeq;
      return baseId + "#" + dupSeq;
    }
    __renderSeenIds[baseId] = 0;
    return baseId;
  }

  function __withContainer(segOrKey, isKeyed, fn) {
    // Track native layout container ancestry (Stack/Row/Grid/Fragment) separately so
    // unkeyed primitive nodeIds remain unchanged while local component instance scopes
    // stay strictly isolated per parent container (even with identical sibling keys).
    var seg = isKeyed ? "k:" + __jsonStringify(String(segOrKey)) : String(segOrKey);
    __containerStack.push(seg);
    try {
      return fn();
    } finally {
      __containerStack.pop();
    }
  }

  function __scopeKey(blockId, comp, explicitKey) {
    // Stable instance scope = enclosing local component scope + parent container path + key.
    // Keys only need uniqueness among siblings of the same parent (never globally).
    var compPrefix = __scopeStack.length > 0 ? __scopeStack[__scopeStack.length - 1] + "/" : "";
    var containerPrefix = __containerStack.length > 0 ? "c:" + __containerStack.join("/") + "/" : "";
    var baseId = compPrefix + containerPrefix + blockId + ":" + comp + ":" + String(explicitKey);
    if (__hasOwn.call(__renderSeenIds, baseId)) {
      var dupSeq = __renderSeenIds[baseId] + 1;
      __renderSeenIds[baseId] = dupSeq;
      return baseId + "#" + dupSeq;
    }
    __renderSeenIds[baseId] = 0;
    return baseId;
  }

  function __withScope(scopeId, fn) {
    var savedContainers = __containerStack;
    __containerStack = [];
    __scopeStack.push(String(scopeId));
    try {
      return fn();
    } finally {
      __scopeStack.pop();
      __containerStack = savedContainers;
    }
  }

  function __currentScope() {
    return __scopeStack.length > 0 ? __scopeStack[__scopeStack.length - 1] : null;
  }

  function __scopedStateKey(scopeId, hookKey) {
    return __SCOPED_STATE_PREFIX + __jsonStringify(String(scopeId)) + "::" + String(hookKey);
  }

  function __useState(key, initThunk) {
    var activeScope = __currentScope();
    // Top-level :::js state stays at its exact legacy key (shared message state).
    // Local component state is isolated by full instance scope path + stable key + hook identity.
    var baseKey = activeScope !== null ? __scopedStateKey(activeScope, key) : key;
    var resolvedKey = baseKey;
    if (__hasOwn.call(__renderSeenHooks, baseKey)) {
      var callSeq = __renderSeenHooks[baseKey] + 1;
      __renderSeenHooks[baseKey] = callSeq;
      resolvedKey = baseKey + "#call" + callSeq;
    } else {
      __renderSeenHooks[baseKey] = 0;
    }
    __visitedStateKeys[resolvedKey] = true;
    if (!__hasOwn.call(__state, resolvedKey)) {
      __state[resolvedKey] = typeof initThunk === "function" ? initThunk() : initThunk;
    }
    var setter = function (nextVal) {
      if (typeof nextVal === "function") {
        __state[resolvedKey] = nextVal(__state[resolvedKey]);
      } else {
        __state[resolvedKey] = nextVal;
      }
    };
    return [__state[resolvedKey], setter];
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

  function __deepFreeze(obj, seen) {
    if (!obj || typeof obj !== "object") return obj;
    if (seen.indexOf(obj) !== -1) return obj;
    seen.push(obj);
    var keys = __objectKeys(obj);
    for (var i = 0; i < keys.length; i++) {
      __deepFreeze(obj[keys[i]], seen);
    }
    return Object.freeze(obj);
  }

  function __normalizeProposalDraft(items) {
    if (!__isArray(items)) return null;
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < items.length && out.length < 20; i++) {
      var it = items[i];
      if (!it || typeof it !== "object") continue;
      var skuId = typeof it.skuId === "string" ? it.skuId.trim() : "";
      var qty = Math.floor(Number(it.quantity));
      if (!skuId || !Number.isFinite(qty) || qty < 1) continue;
      if (qty > 99) qty = 99;
      if (__hasOwn.call(seen, skuId)) continue;
      var catalogMap = __authority && __authority.itemsBySku ? __authority.itemsBySku : null;
      if (catalogMap && __objectKeys(catalogMap).length > 0 && !__hasOwn.call(catalogMap, skuId)) {
        continue;
      }
      seen[skuId] = true;
      out.push({ skuId: skuId, quantity: qty });
    }
    return out;
  }

  function __normalizeProposalBudgetCent(opts) {
    if (!opts || typeof opts !== "object") return undefined;
    if (!__hasOwn.call(opts, "budgetCent")) return undefined;
    var raw = opts.budgetCent;
    if (raw === null) return null;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
    var intVal = Math.floor(raw);
    if (intVal !== raw || intVal <= 0) return undefined;
    return intVal;
  }

  var __FORBIDDEN_FN_KEYS = Object.freeze({
    __proto__: true,
    prototype: true,
    constructor: true
  });

  function __extractValue(item, keyOrSelector, idx) {
    if (typeof keyOrSelector === "function") {
      return keyOrSelector(item, idx);
    }
    if (typeof keyOrSelector === "string") {
      if (__hasOwn.call(__FORBIDDEN_FN_KEYS, keyOrSelector)) return undefined;
      return item && typeof item === "object" ? item[keyOrSelector] : undefined;
    }
    return item;
  }

  function __fnRound(value, decimals) {
    var v = Number(value);
    if (!Number.isFinite(v)) return 0;
    var d = decimals === undefined ? 2 : Math.floor(Number(decimals));
    if (!Number.isFinite(d) || d < 0) d = 0;
    if (d > 8) d = 8;
    var factor = Math.pow(10, d);
    var sign = v < 0 ? -1 : 1;
    var res = sign * Math.round((Math.abs(v) + 1e-12) * factor) / factor;
    return res === 0 ? 0 : res;
  }

  var __sandboxFn = Object.freeze({
    clamp: function clamp(value, min, max) {
      var lo = Number(min);
      var hi = Number(max);
      if (!Number.isFinite(lo)) lo = 0;
      if (!Number.isFinite(hi)) hi = lo;
      if (lo > hi) {
        var tmp = lo;
        lo = hi;
        hi = tmp;
      }
      var v = Number(value);
      if (!Number.isFinite(v)) return lo;
      if (v < lo) return lo;
      if (v > hi) return hi;
      return v;
    },
    percent: function percent(part, total, decimals) {
      var p = Number(part);
      var t = Number(total);
      if (!Number.isFinite(p) || !Number.isFinite(t) || t <= 0) return 0;
      return __fnRound((p / t) * 100, decimals === undefined ? 0 : decimals);
    },
    round: __fnRound,
    formatYuan: function formatYuan(cent, opts) {
      var n = Number(cent);
      if (!Number.isFinite(n)) n = 0;
      var neg = n < 0;
      var absYuan = (Math.abs(n) / 100).toFixed(2);
      if (neg) return "-¥" + absYuan;
      if (opts && typeof opts === "object" && opts.signed === true && n > 0) {
        return "+¥" + absYuan;
      }
      return "¥" + absYuan;
    },
    sum: function sum(items, keyOrSelector) {
      if (!__isArray(items)) return 0;
      var total = 0;
      for (var i = 0; i < items.length; i++) {
        var n = Number(__extractValue(items[i], keyOrSelector, i));
        if (Number.isFinite(n)) total += n;
      }
      return total;
    },
    stats: function stats(items, keyOrSelector) {
      if (!__isArray(items)) {
        return { count: 0, sum: 0, avg: 0, min: 0, max: 0 };
      }
      var count = 0;
      var total = 0;
      var minVal = Infinity;
      var maxVal = -Infinity;
      for (var i = 0; i < items.length; i++) {
        var n = Number(__extractValue(items[i], keyOrSelector, i));
        if (!Number.isFinite(n)) continue;
        count += 1;
        total += n;
        if (n < minVal) minVal = n;
        if (n > maxVal) maxVal = n;
      }
      if (count === 0) {
        return { count: 0, sum: 0, avg: 0, min: 0, max: 0 };
      }
      return {
        count: count,
        sum: total,
        avg: total / count,
        min: minVal,
        max: maxVal
      };
    },
    groupBy: function groupBy(items, keyOrSelector) {
      var out = {};
      if (!__isArray(items)) return out;
      for (var i = 0; i < items.length; i++) {
        var rawKey = __extractValue(items[i], keyOrSelector, i);
        var key = rawKey === null || rawKey === undefined ? "其他" : String(rawKey);
        if (__hasOwn.call(__FORBIDDEN_FN_KEYS, key)) continue;
        if (!__hasOwn.call(out, key)) out[key] = [];
        out[key].push(items[i]);
      }
      return out;
    },
    sortBy: function sortBy(items, keyOrSelector, order) {
      if (!__isArray(items)) return [];
      var dir = order === "desc" ? -1 : 1;
      var wrapped = [];
      for (var i = 0; i < items.length; i++) {
        wrapped.push({
          item: items[i],
          key: __extractValue(items[i], keyOrSelector, i),
          idx: i
        });
      }
      wrapped.sort(function (a, b) {
        var ka = a.key;
        var kb = b.key;
        var aEmpty = ka === null || ka === undefined || (typeof ka === "number" && !Number.isFinite(ka));
        var bEmpty = kb === null || kb === undefined || (typeof kb === "number" && !Number.isFinite(kb));
        if (aEmpty && bEmpty) return a.idx - b.idx;
        if (aEmpty) return 1;
        if (bEmpty) return -1;
        if (typeof ka === "number" && typeof kb === "number") {
          if (ka !== kb) return (ka - kb) * dir;
          return a.idx - b.idx;
        }
        var sa = String(ka);
        var sb = String(kb);
        if (sa < sb) return -1 * dir;
        if (sa > sb) return 1 * dir;
        return a.idx - b.idx;
      });
      var result = [];
      for (var j = 0; j < wrapped.length; j++) result.push(wrapped[j].item);
      return result;
    }
  });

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
          if (props[k] !== undefined) safeProps[k] = props[k];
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

    function getCatalog() {
      return __authority;
    }

    function getItem(skuId) {
      var key = String(skuId || "");
      return __authority && __authority.itemsBySku && __hasOwn.call(__authority.itemsBySku, key)
        ? __authority.itemsBySku[key]
        : null;
    }

    function syncProposalDraft(items, opts) {
      __proposalDraft = __normalizeProposalDraft(items);
      var normalizedBudget = __normalizeProposalBudgetCent(opts);
      if (normalizedBudget !== undefined) {
        __proposalBudgetCent = normalizedBudget;
      }
      return __proposalDraft;
    }

    return Object.freeze({
      __useState: __useState,
      __h: __h,
      __evt: __evt,
      __key: __key,
      __scopeKey: __scopeKey,
      __withContainer: __withContainer,
      __txt: __txt,
      __withScope: __withScope,
      invokeCapability: invokeCapability,
      getResource: getResource,
      __CATALOG__: __authority,
      getCatalog: getCatalog,
      getItem: getItem,
      syncProposalDraft: syncProposalDraft,
      Fn: __sandboxFn
    });
  }

  function __restoreStateFromJson(jsonStr) {
    var parsed = __jsonParse(jsonStr);
    var fresh = Object.create(null);
    var keys = __objectKeys(parsed);
    for (var i = 0; i < keys.length; i++) fresh[keys[i]] = parsed[keys[i]];
    __state = fresh;
  }

  function __restoreResourcesFromJson(jsonStr) {
    var parsed = __jsonParse(jsonStr);
    var fresh = Object.create(null);
    var keys = __objectKeys(parsed);
    for (var i = 0; i < keys.length; i++) fresh[keys[i]] = parsed[keys[i]];
    __resources = fresh;
  }

  function __stageRender(targetVersion, programFn, savedStateJson, savedResourcesJson, isCompleteProgram) {
    __scopeStack = [];
    __containerStack = [];
    __renderSeenIds = Object.create(null);
    __renderSeenHooks = Object.create(null);
    __visitedStateKeys = Object.create(null);
    var shouldPrune = Boolean(isCompleteProgram);
    var nextHandlers = Object.create(null);
    var nextEventIds = [];
    var nextWarnings = [];
    var rt = __makeRuntimeForPass(targetVersion, nextHandlers, nextEventIds, nextWarnings);
    try {
      var tree = programFn(rt);
      // Only prune unvisited instance-scoped state keys on COMPLETE programs so
      // temporarily incomplete streaming frames never discard live component state.
      if (shouldPrune) {
        var existingKeys = __objectKeys(__state);
        for (var kIdx = 0; kIdx < existingKeys.length; kIdx++) {
          var sk = existingKeys[kIdx];
          if (sk.indexOf(__SCOPED_STATE_PREFIX) === 0 && !__hasOwn.call(__visitedStateKeys, sk)) {
            delete __state[sk];
          }
        }
      }
      var snapshotPayload = {
        tree: tree,
        activeEventIds: nextEventIds,
        stateKeys: __objectKeys(__state),
        warnings: nextWarnings,
        proposalDraft: __proposalDraft
      };
      if (__proposalBudgetCent !== undefined) {
        snapshotPayload.proposalBudgetCent = __proposalBudgetCent;
      }
      var snapshot = __jsonStringify(snapshotPayload);
      __staged = {
        version: targetVersion,
        completed: shouldPrune,
        programFn: programFn,
        handlers: nextHandlers,
        eventIds: nextEventIds,
        savedStateJson: savedStateJson,
        savedResourcesJson: savedResourcesJson
      };
      return snapshot;
    } catch (err) {
      __scopeStack = [];
      __containerStack = [];
      __restoreStateFromJson(savedStateJson);
      if (savedResourcesJson !== null) __restoreResourcesFromJson(savedResourcesJson);
      __staged = null;
      throw err;
    }
  }

  Object.freeze(Object.prototype);
  Object.freeze(Array.prototype);

  return Object.freeze({
    stageProgram: function (version, programFn, isCompleteProgram) {
      if (typeof version !== "number" || version <= __activeVersion) {
        throw new Error("VERSION_REGRESSION: cannot stage version " + version + " over active " + __activeVersion);
      }
      if (typeof programFn !== "function") {
        throw new Error("RUNTIME_ERROR: compiled program did not evaluate to a function");
      }
      return __stageRender(version, programFn, __jsonStringify(__state), null, isCompleteProgram === true);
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
        __handlers[eventId](payload);
      } catch (err) {
        __restoreStateFromJson(savedStateJson);
        throw err;
      }
      return __stageRender(__activeVersion, __currentProgram, savedStateJson, null, __activeCompleted);
    },
    stageResourcePatch: function (patchJson) {
      var patch = __jsonParse(patchJson);
      var savedStateJson = __jsonStringify(__state);
      var savedResourcesJson = __jsonStringify(__resources);
      __resources[String(patch.resourceId)] = patch;
      if (typeof __currentProgram !== "function") {
        __staged = {
          version: __activeVersion,
          completed: __activeCompleted,
          programFn: null,
          handlers: __handlers,
          eventIds: __activeEventIds,
          savedStateJson: savedStateJson,
          savedResourcesJson: savedResourcesJson
        };
        return null;
      }
      return __stageRender(__activeVersion, __currentProgram, savedStateJson, savedResourcesJson, __activeCompleted);
    },
    seedCheckpoint: function (stateJson, resourcesJson) {
      if (typeof stateJson === "string") __restoreStateFromJson(stateJson);
      if (typeof resourcesJson === "string") __restoreResourcesFromJson(resourcesJson);
      return true;
    },
    setAuthority: function (authorityJson) {
      if (typeof authorityJson !== "string" || !authorityJson) return false;
      var parsed = __jsonParse(authorityJson);
      if (!parsed || typeof parsed !== "object") return false;
      if (!parsed.itemsBySku || typeof parsed.itemsBySku !== "object") parsed.itemsBySku = {};
      if (!__isArray(parsed.items)) {
        var keys = __objectKeys(parsed.itemsBySku);
        var list = [];
        for (var i = 0; i < keys.length; i++) list.push(parsed.itemsBySku[keys[i]]);
        parsed.items = list;
      }
      if (!parsed.citationsByDocId || typeof parsed.citationsByDocId !== "object") parsed.citationsByDocId = {};
      __authority = __deepFreeze(parsed, []);
      return true;
    },
    stageAuthorityRerender: function () {
      if (typeof __currentProgram !== "function") return null;
      return __stageRender(__activeVersion, __currentProgram, __jsonStringify(__state), null, __activeCompleted);
    },
    commitStaged: function () {
      if (!__staged) return false;
      if (__staged.programFn !== null) {
        __activeVersion = __staged.version;
        __activeCompleted = Boolean(__staged.completed);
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
      if (__staged.savedResourcesJson !== null) __restoreResourcesFromJson(__staged.savedResourcesJson);
      __staged = null;
      return true;
    },
    dumpState: function () {
      return __jsonStringify(__state);
    },
    dumpResources: function () {
      return __jsonStringify(__resources);
    }
  });
})();
`;

interface RawSandboxSnapshot {
  tree: unknown;
  activeEventIds: string[];
  stateKeys: string[];
  warnings: string[];
  proposalDraft?: Array<{ skuId: string; quantity: number }> | null;
  proposalBudgetCent?: number | null;
}

interface AppliedResourceRecord {
  version: number;
  status: string;
}

interface MessageIsolate {
  key: string;
  identity: StateIdentity;
  runtime: QuickJSRuntime;
  vm: QuickJSContext;
  hostBridge: QuickJSHandle;
  limits: Required<RuntimeLimits>;
  deadlineMs: number;
  activeVersion: number;
  activeCodeHash: string | null;
  activeEventIds: Set<string>;
  lastEventSequence: number;
  renderSequence: number;
  lastTree: VNode | null;
  lastTreeHash: string | null;
  lastCommittedInstruction: RenderInstruction | null;
  resourceVersions: Map<string, AppliedResourceRecord>;
  disposed: boolean;
}

function classifyQuickJsError(message: string): RuntimeErrorCode {
  if (/interrupted/i.test(message)) return 'EXECUTION_TIMEOUT';
  if (/out of memory|memory limit/i.test(message)) return 'MEMORY_LIMIT_EXCEEDED';
  if (/VERSION_REGRESSION/.test(message)) return 'VERSION_REGRESSION';
  if (/REVOKED_EVENT_VERSION/.test(message)) return 'REVOKED_EVENT_VERSION';
  if (/UNKNOWN_EVENT_ID/.test(message)) return 'UNKNOWN_EVENT_ID';
  return 'RUNTIME_ERROR';
}

function buildBoundedSkippedVersions(fromExclusive: number, toExclusive: number, maxItems = 64): { list: number[]; total: number } {
  const total = Math.max(0, toExclusive - fromExclusive - 1);
  const list: number[] = [];
  const cap = Math.min(total, maxItems);
  for (let i = 1; i <= cap; i++) list.push(fromExclusive + i);
  return { list, total };
}

export class QuickJsSandboxHost {
  private readonly mod: QuickJSWASMModule;
  private readonly defaultLimits: Required<RuntimeLimits>;
  private readonly isolates = new Map<string, MessageIsolate>();
  private readonly disposedKeys = new Set<string>();
  private readonly capabilities = new Map<string, CapabilityHandler>();
  public cumulativeIsolatesCreated = 0;

  private constructor(mod: QuickJSWASMModule, defaultLimits?: RuntimeLimits) {
    this.mod = mod;
    this.defaultLimits = {
      memoryLimitBytes: defaultLimits?.memoryLimitBytes ?? PROTOCOL_LIMITS.defaultMemoryLimitBytes,
      stackSizeBytes: defaultLimits?.stackSizeBytes ?? PROTOCOL_LIMITS.defaultStackSizeBytes,
      cpuBudgetMs: defaultLimits?.cpuBudgetMs ?? PROTOCOL_LIMITS.defaultCpuBudgetMs,
      versionGapPolicy: (defaultLimits?.versionGapPolicy ?? 'allow_monotonic_with_warning') as VersionGapPolicy,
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

  listActiveIsolateKeys(): string[] {
    return Array.from(this.isolates.keys());
  }

  get activeIsolateCount(): number {
    return this.isolates.size;
  }

  isDisposed(identity: StateIdentity): boolean {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) return false;
    return this.disposedKeys.has(isolateKeyOf(idCheck.value));
  }

  private getOrCreateIsolate(identity: StateIdentity, overrides?: RuntimeLimits): MessageIsolate {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      throw new Error(`${idCheck.code}: ${idCheck.reason}`);
    }
    const canonicalIdentity = Object.freeze(idCheck.value);
    const key = isolateKeyOf(canonicalIdentity);
    const existing = this.isolates.get(key);
    if (existing && !existing.disposed) {
      if (!isSameStateIdentity(existing.identity, canonicalIdentity)) {
        throw new Error(`MESSAGE_ISOLATION_VIOLATION: StateIdentity collision detected for key "${key}".`);
      }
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
          decision = { allowed: true, name: capName, result: handler(parsedArgs) };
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
    const bootRes = vm.evalCode(SANDBOX_BOOTSTRAP_JS, 'genui-bootstrap.js');
    deadlineMs = Number.POSITIVE_INFINITY;
    if (bootRes.error) {
      const dumped = vm.dump(bootRes.error);
      bootRes.error.dispose();
      vm.dispose();
      runtime.dispose();
      throw new Error(`Sandbox bootstrap failed: ${String(dumped)}`);
    }

    const isolate: MessageIsolate = {
      key,
      identity: canonicalIdentity,
      runtime,
      vm,
      hostBridge: bootRes.value,
      limits,
      deadlineMs: Number.POSITIVE_INFINITY,
      activeVersion: 0,
      activeCodeHash: null,
      activeEventIds: new Set<string>(),
      lastEventSequence: 0,
      renderSequence: 0,
      lastTree: null,
      lastTreeHash: null,
      lastCommittedInstruction: null,
      resourceVersions: new Map<string, AppliedResourceRecord>(),
      disposed: false,
    };

    runtime.setInterruptHandler(() => Date.now() > isolate.deadlineMs);
    this.isolates.set(key, isolate);
    this.cumulativeIsolatesCreated += 1;
    return isolate;
  }

  private callLifecycle(isolate: MessageIsolate, method: 'commitStaged' | 'abortStaged'): void {
    if (isolate.disposed) return;
    const fn = isolate.vm.getProp(isolate.hostBridge, method);
    isolate.deadlineMs = Date.now() + 100;
    const res = isolate.vm.callFunction(fn, isolate.hostBridge);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    fn.dispose();
    if (res.error) res.error.dispose();
    else res.value.dispose();
  }

  private validateAndCommit(
    isolate: MessageIsolate,
    rawJson: string,
    programVersion: number,
    evalMs: number,
    renderMs: number,
    mode: ExecutionStats['mode'],
    reusedCompiledProgram: boolean,
    codeHash: string | null,
    extraWarnings: string[] = [],
    skippedVersions?: number[],
  ): SandboxResult<RenderInstruction> {
    const valStart = nowMs();
    const sizeCheck = validateWireMessageSize(rawJson);
    if (!sizeCheck.ok) {
      this.callLifecycle(isolate, 'abortStaged');
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: sizeCheck.code,
          message: sizeCheck.reason,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        }),
      };
    }

    let parsed: RawSandboxSnapshot;
    try {
      parsed = JSON.parse(rawJson) as RawSandboxSnapshot;
    } catch (err) {
      this.callLifecycle(isolate, 'abortStaged');
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'RUNTIME_ERROR',
          message: `Invalid JSON snapshot from sandbox: ${err instanceof Error ? err.message : String(err)}`,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        }),
      };
    }

    const activeEventIds = Array.isArray(parsed.activeEventIds) ? parsed.activeEventIds : [];
    if (activeEventIds.length > PROTOCOL_LIMITS.maxEventsPerMessage) {
      this.callLifecycle(isolate, 'abortStaged');
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'INVALID_PROP_VALUE',
          message: `Event count ${activeEventIds.length} exceeds max ${PROTOCOL_LIMITS.maxEventsPerMessage}.`,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        }),
      };
    }

    const treeRes = validateRenderTree(parsed.tree);
    if (!treeRes.ok) {
      this.callLifecycle(isolate, 'abortStaged');
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: treeRes.code,
          message: treeRes.reason,
          programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: isolate.activeVersion > 0,
        }),
      };
    }

    this.callLifecycle(isolate, 'commitStaged');

    const validTree = treeRes.value;
    const rawDraft = Array.isArray(parsed.proposalDraft) ? parsed.proposalDraft : null;
    const proposalDraft = rawDraft
      ? rawDraft
          .filter((d) => d && typeof d.skuId === 'string' && d.skuId.length > 0 && Number.isFinite(Number(d.quantity)))
          .slice(0, 20)
          .map((d) => ({ skuId: d.skuId.trim(), quantity: Math.max(1, Math.min(99, Math.floor(Number(d.quantity)))) }))
      : null;
    const rawBudgetCent = parsed.proposalBudgetCent;
    const proposalBudgetCent =
      rawBudgetCent === null
        ? null
        : typeof rawBudgetCent === 'number' &&
            Number.isFinite(rawBudgetCent) &&
            Number.isInteger(rawBudgetCent) &&
            rawBudgetCent > 0
          ? rawBudgetCent
          : undefined;
    const baseTree = isolate.lastTree;
    const baseRenderSequence = isolate.renderSequence;
    const baseTreeHash = isolate.lastTreeHash;
    const { patches, stats } = diffTrees(baseTree, validTree);
    const treeHash = computeTreeHash(validTree);
    const patchMode = baseTree === null || mode === 'snapshot_restored' ? 'snapshot' : 'patch';
    const validateMs = Number((nowMs() - valStart).toFixed(3));
    const totalExecMs = Number((evalMs + renderMs + validateMs).toFixed(3));

    isolate.lastTree = validTree;
    isolate.lastTreeHash = treeHash;
    isolate.activeVersion = programVersion;
    isolate.renderSequence += 1;
    if (codeHash !== null) isolate.activeCodeHash = codeHash;
    isolate.activeEventIds = new Set(activeEventIds);

    const instruction: RenderInstruction = {
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: isolate.identity,
      programVersion,
      renderSequence: isolate.renderSequence,
      baseRenderSequence: patchMode === 'snapshot' ? 0 : baseRenderSequence,
      patchMode,
      baseTreeHash: patchMode === 'snapshot' ? null : baseTreeHash,
      treeHash,
      idempotentReplay: false,
      ...(skippedVersions && skippedVersions.length > 0 ? { skippedVersions } : {}),
      tree: validTree,
      activeEventIds: Array.from(isolate.activeEventIds),
      patches,
      reconcileStats: stats,
      executionMs: totalExecMs,
      executionStats: {
        mode,
        evalMs: Number(evalMs.toFixed(3)),
        renderMs: Number(renderMs.toFixed(3)),
        validateMs,
        reusedCompiledProgram,
      },
      stateKeys: Array.isArray(parsed.stateKeys) ? parsed.stateKeys : [],
      warnings: [...(Array.isArray(parsed.warnings) ? parsed.warnings : []), ...extraWarnings],
      proposalDraft,
      ...(proposalBudgetCent !== undefined ? { proposalBudgetCent } : {}),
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
      message = dumped && typeof dumped === 'object' && 'message' in dumped
        ? String((dumped as { message: unknown }).message)
        : String(dumped);
    } catch {
      message = 'Sandbox execution aborted (OOM or interrupt)';
    } finally {
      errHandle.dispose();
    }

    const code = classifyQuickJsError(message);
    const activeBefore = isolate.activeVersion;
    let preservedLastValid = activeBefore > 0;
    if (code === 'EXECUTION_TIMEOUT' || code === 'MEMORY_LIMIT_EXCEEDED') {
      // Only this poisoned isolate is disposed & tombstoned; sibling isolates remain intact.
      this.dispose(isolate.identity);
      preservedLastValid = false;
    }
    return {
      ok: false,
      error: createRuntimeError({
        identity: isolate.identity,
        errorCode: code,
        message,
        programVersion,
        activeProgramVersion: activeBefore,
        preservedLastValid,
      }),
    };
  }

  loadProgram(update: ProgramUpdate, limitsOverride?: RuntimeLimits): SandboxResult<RenderInstruction> {
    const valid = validateProgramUpdate(update);
    if (!valid.ok) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: update.identity,
          errorCode: valid.code,
          message: valid.reason,
          programVersion: update.programVersion,
        }),
      };
    }
    const compat = checkProtocolCompatibility(update.protocolVersion, CURRENT_PROTOCOL_VERSION);
    if (!compat.compatible) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: update.identity,
          errorCode: 'INCOMPATIBLE_PROTOCOL_VERSION',
          message: compat.reason,
        }),
      };
    }
    const idCheck = validateStateIdentity(valid.value.identity);
    if (!idCheck.ok) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: update.identity,
          errorCode: idCheck.code,
          message: idCheck.reason,
          programVersion: update.programVersion,
        }),
      };
    }
    const canonicalIdentity = Object.freeze(idCheck.value);
    const key = isolateKeyOf(canonicalIdentity);
    if (this.disposedKeys.has(key)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonicalIdentity,
          errorCode: 'MESSAGE_DISPOSED',
          message: `Isolate "${key}" was disposed (tombstone) and cannot accept program updates.`,
          programVersion: update.programVersion,
          preservedLastValid: false,
        }),
      };
    }

    const existing = this.isolates.get(key);
    if (existing && !isSameStateIdentity(existing.identity, canonicalIdentity)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonicalIdentity,
          errorCode: 'MESSAGE_ISOLATION_VIOLATION',
          message: 'Incoming ProgramUpdate StateIdentity does not match active isolate identity.',
          programVersion: update.programVersion,
          preservedLastValid: false,
        }),
      };
    }

    const gapPolicy = limitsOverride?.versionGapPolicy ?? existing?.limits.versionGapPolicy ?? this.defaultLimits.versionGapPolicy;
    const extraWarnings: string[] = [];
    let skippedVersions: number[] | undefined;

    if (existing && !existing.disposed && existing.activeVersion > 0) {
      if (update.programVersion < existing.activeVersion) {
        return {
          ok: false,
          error: createRuntimeError({
            identity: canonicalIdentity,
            errorCode: 'VERSION_REGRESSION',
            message: `Rejected stale program v${update.programVersion} < active v${existing.activeVersion}.`,
            programVersion: update.programVersion,
            activeProgramVersion: existing.activeVersion,
            preservedLastValid: true,
          }),
        };
      }
      if (update.programVersion === existing.activeVersion) {
        if (existing.activeCodeHash === update.codeHash && existing.lastCommittedInstruction) {
          return {
            ok: true,
            value: {
              ...existing.lastCommittedInstruction,
              idempotentReplay: true,
              executionStats: {
                mode: 'idempotent_skip',
                evalMs: 0,
                renderMs: 0,
                validateMs: 0,
                reusedCompiledProgram: true,
              },
            },
          };
        }
        return {
          ok: false,
          error: createRuntimeError({
            identity: canonicalIdentity,
            errorCode: 'VERSION_CONTENT_CONFLICT',
            message: `Program v${update.programVersion} conflicts with already-committed codeHash.`,
            programVersion: update.programVersion,
            activeProgramVersion: existing.activeVersion,
            preservedLastValid: true,
          }),
        };
      }
      if (update.programVersion > existing.activeVersion + 1) {
        const { list, total } = buildBoundedSkippedVersions(existing.activeVersion, update.programVersion);
        if (gapPolicy === 'strict_sequential') {
          return {
            ok: false,
            error: createRuntimeError({
              identity: canonicalIdentity,
              errorCode: 'VERSION_GAP_REJECTED',
              message: `Version gap rejected under strict_sequential: v${existing.activeVersion} -> v${update.programVersion} (missing ${total}).`,
              programVersion: update.programVersion,
              activeProgramVersion: existing.activeVersion,
              preservedLastValid: true,
            }),
          };
        }
        skippedVersions = list;
        extraWarnings.push(`VERSION_GAP_SKIPPED: v${existing.activeVersion} -> v${update.programVersion} (skipped ${total})`);
      }
    } else if (update.programVersion > 1) {
      const { list, total } = buildBoundedSkippedVersions(0, update.programVersion);
      if (gapPolicy === 'strict_sequential') {
        return {
          ok: false,
          error: createRuntimeError({
            identity: canonicalIdentity,
            errorCode: 'VERSION_GAP_REJECTED',
            message: `Initial program version must be v1 under strict_sequential; got v${update.programVersion}.`,
            programVersion: update.programVersion,
            activeProgramVersion: 0,
            preservedLastValid: false,
          }),
        };
      }
      skippedVersions = list;
      extraWarnings.push(`VERSION_GAP_SKIPPED: initial load started at v${update.programVersion} (skipped ${total})`);
    }

    const isolate = this.getOrCreateIsolate(canonicalIdentity, limitsOverride);

    if (update.authority && typeof update.authority === 'object') {
      this.applyAuthorityToIsolate(isolate, update.authority);
    }

    const evalStart = nowMs();
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const evalProg = isolate.vm.evalCode(update.code, `genui-${canonicalIdentity.messageId}-v${update.programVersion}.js`);
    if (evalProg.error) {
      isolate.deadlineMs = Number.POSITIVE_INFINITY;
      return this.handleIsolateError(isolate, evalProg.error, update.programVersion);
    }
    const evalMs = nowMs() - evalStart;

    const renderStart = nowMs();
    const progFn = evalProg.value;
    const stageFn = isolate.vm.getProp(isolate.hostBridge, 'stageProgram');
    const verHandle = isolate.vm.newNumber(update.programVersion);
    const completedHandle = update.completed === true ? isolate.vm.true : isolate.vm.false;

    const callRes = isolate.vm.callFunction(stageFn, isolate.hostBridge, verHandle, progFn, completedHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    verHandle.dispose();
    progFn.dispose();
    stageFn.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, update.programVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const renderMs = nowMs() - renderStart;

    return this.validateAndCommit(
      isolate,
      rawJson,
      update.programVersion,
      evalMs,
      renderMs,
      'full_eval',
      false,
      update.codeHash,
      extraWarnings,
      skippedVersions,
    );
  }

  /**
   * Restores a hibernated or crash-recovered isolate from a previously exported JSON
   * checkpoint and its last committed `ProgramUpdate`. Never resurrects disposed tombstones.
   */
  restoreFromCheckpoint(
    checkpoint: IsolateStateCheckpoint,
    program: ProgramUpdate,
    limitsOverride?: RuntimeLimits,
    options?: { minRenderSequence?: number },
  ): SandboxResult<RenderInstruction> {
    const idCheck = validateStateIdentity(checkpoint.identity);
    if (!idCheck.ok) {
      return {
        ok: false,
        error: createRuntimeError({ identity: checkpoint.identity, errorCode: idCheck.code, message: idCheck.reason }),
      };
    }
    const canonical = Object.freeze(idCheck.value);
    if (!isSameStateIdentity(canonical, program.identity)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'MESSAGE_ISOLATION_VIOLATION',
          message: 'Checkpoint identity does not match ProgramUpdate identity.',
        }),
      };
    }
    if (
      typeof checkpoint.programVersion !== 'number' ||
      !Number.isInteger(checkpoint.programVersion) ||
      checkpoint.programVersion !== program.programVersion
    ) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'VERSION_CONTENT_CONFLICT',
          message: `Checkpoint programVersion (${checkpoint.programVersion}) does not match program v${program.programVersion}.`,
        }),
      };
    }
    if (typeof checkpoint.programCodeHash !== 'string' || checkpoint.programCodeHash !== program.codeHash) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'VERSION_CONTENT_CONFLICT',
          message: 'Checkpoint programCodeHash does not match ProgramUpdate codeHash.',
        }),
      };
    }
    if (
      typeof checkpoint.lastEventSequence !== 'number' ||
      !Number.isInteger(checkpoint.lastEventSequence) ||
      checkpoint.lastEventSequence < 0
    ) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'INVALID_PROTOCOL_ENVELOPE',
          message: 'Checkpoint lastEventSequence must be a non-negative integer.',
        }),
      };
    }
    if (!Array.isArray(checkpoint.resourceVersions)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'INVALID_PROTOCOL_ENVELOPE',
          message: 'Checkpoint resourceVersions must be an array.',
        }),
      };
    }
    for (const rv of checkpoint.resourceVersions) {
      if (
        !rv ||
        typeof rv.resourceId !== 'string' ||
        rv.resourceId.length === 0 ||
        typeof rv.version !== 'number' ||
        !Number.isInteger(rv.version) ||
        rv.version < 1 ||
        typeof rv.status !== 'string'
      ) {
        return {
          ok: false,
          error: createRuntimeError({
            identity: canonical,
            errorCode: 'INVALID_PROTOCOL_ENVELOPE',
            message: 'Checkpoint contains malformed resourceVersions entry.',
          }),
        };
      }
    }
    const expectedHash = computeCheckpointHash({
      identity: canonical,
      programVersion: checkpoint.programVersion,
      programCodeHash: checkpoint.programCodeHash,
      lastEventSequence: checkpoint.lastEventSequence,
      resourceVersions: checkpoint.resourceVersions,
      stateJson: checkpoint.stateJson,
      resourcesJson: checkpoint.resourcesJson,
    });
    if (checkpoint.checkpointHash !== expectedHash) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'VERSION_CONTENT_CONFLICT',
          message: 'Checkpoint integrity hash mismatch.',
        }),
      };
    }
    const key = isolateKeyOf(canonical);
    if (this.disposedKeys.has(key)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: canonical,
          errorCode: 'MESSAGE_DISPOSED',
          message: `Isolate "${key}" was disposed and cannot be restored.`,
        }),
      };
    }

    const isolate = this.getOrCreateIsolate(canonical, limitsOverride);
    if (options?.minRenderSequence && options.minRenderSequence > isolate.renderSequence) {
      isolate.renderSequence = options.minRenderSequence;
    }
    const seedFn = isolate.vm.getProp(isolate.hostBridge, 'seedCheckpoint');
    const sHandle = isolate.vm.newString(checkpoint.stateJson || '{}');
    const rHandle = isolate.vm.newString(checkpoint.resourcesJson || '{}');
    isolate.deadlineMs = Date.now() + 100;
    const seedRes = isolate.vm.callFunction(seedFn, isolate.hostBridge, sHandle, rHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    rHandle.dispose();
    sHandle.dispose();
    seedFn.dispose();
    if (seedRes.error) return this.handleIsolateError(isolate, seedRes.error, program.programVersion);
    seedRes.value.dispose();

    const loaded = this.loadProgram(program, limitsOverride);
    if (!loaded.ok) return loaded;

    // Restore event sequence & async resource version watermarks to prevent replay/regression!
    isolate.lastEventSequence = checkpoint.lastEventSequence;
    isolate.resourceVersions = new Map(
      checkpoint.resourceVersions.map((rv) => [rv.resourceId, { version: rv.version, status: rv.status }]),
    );

    const restoredInstruction: RenderInstruction = {
      ...loaded.value,
      baseRenderSequence: 0,
      patchMode: 'snapshot',
      baseTreeHash: null,
      executionStats: {
        ...(loaded.value.executionStats ?? { evalMs: 0, renderMs: 0, validateMs: 0, reusedCompiledProgram: false }),
        mode: 'snapshot_restored',
      },
    };
    isolate.lastCommittedInstruction = restoredInstruction;

    return {
      ok: true,
      value: restoredInstruction,
    };
  }

  getSnapshotEnvelope(identity: StateIdentity): SandboxResult<RenderPatchEnvelope> {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      return {
        ok: false,
        error: createRuntimeError({ identity, errorCode: idCheck.code, message: idCheck.reason }),
      };
    }
    const isolate = this.isolates.get(isolateKeyOf(idCheck.value));
    if (!isolate || isolate.disposed || !isolate.lastCommittedInstruction || !isSameStateIdentity(isolate.identity, idCheck.value)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: idCheck.value,
          errorCode: 'MESSAGE_ISOLATION_VIOLATION',
          message: `No active snapshot available for StateIdentity "${isolateKeyOf(idCheck.value)}".`,
        }),
      };
    }
    return {
      ok: true,
      value: buildPatchEnvelope(isolate.lastCommittedInstruction, { forceSnapshot: true }),
    };
  }

  exportCheckpoint(identity: StateIdentity): IsolateStateCheckpoint | null {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) return null;
    const isolate = this.isolates.get(isolateKeyOf(idCheck.value));
    if (!isolate || isolate.disposed || !isSameStateIdentity(isolate.identity, idCheck.value)) return null;

    const callDump = (name: string): string => {
      const fn = isolate.vm.getProp(isolate.hostBridge, name);
      isolate.deadlineMs = Date.now() + 100;
      const res = isolate.vm.callFunction(fn, isolate.hostBridge);
      isolate.deadlineMs = Number.POSITIVE_INFINITY;
      fn.dispose();
      if (res.error) {
        res.error.dispose();
        return '{}';
      }
      const str = isolate.vm.getString(res.value);
      res.value.dispose();
      return str;
    };

    const resourceVersions: SerializedResourceVersion[] = Array.from(isolate.resourceVersions.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([resourceId, rec]) => ({ resourceId, version: rec.version, status: rec.status }));

    const base: Omit<IsolateStateCheckpoint, 'checkpointHash'> = {
      identity: isolate.identity,
      programVersion: isolate.activeVersion,
      programCodeHash: isolate.activeCodeHash ?? '',
      lastEventSequence: isolate.lastEventSequence,
      resourceVersions,
      stateJson: callDump('dumpState'),
      resourcesJson: callDump('dumpResources'),
    };
    return {
      ...base,
      checkpointHash: computeCheckpointHash(base),
    };
  }

  dispatchEvent(dispatch: EventDispatch): SandboxResult<RenderInstruction> {
    const valid = validateEventDispatch(dispatch);
    if (!valid.ok) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: dispatch.identity,
          errorCode: valid.code,
          message: valid.reason,
          programVersion: dispatch.programVersion,
        }),
      };
    }

    const key = isolateKeyOf(valid.value.identity);
    if (this.disposedKeys.has(key)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: valid.value.identity,
          errorCode: 'MESSAGE_DISPOSED',
          message: `Isolate "${key}" was disposed and cannot accept events.`,
          programVersion: valid.value.programVersion,
          preservedLastValid: false,
        }),
      };
    }

    const isolate = this.isolates.get(key);
    if (!isolate || isolate.disposed || isolate.activeVersion < 1 || !isSameStateIdentity(isolate.identity, valid.value.identity)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: valid.value.identity,
          errorCode: 'MESSAGE_ISOLATION_VIOLATION',
          message: `No active isolate matches StateIdentity "${key}".`,
          programVersion: valid.value.programVersion,
          preservedLastValid: false,
        }),
      };
    }

    if (valid.value.eventSequence <= isolate.lastEventSequence) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'EVENT_SEQUENCE_REGRESSION',
          message: `Rejected out-of-order eventSequence ${valid.value.eventSequence} <= last ${isolate.lastEventSequence}.`,
          programVersion: valid.value.programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: true,
        }),
      };
    }

    if (valid.value.programVersion !== isolate.activeVersion) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'REVOKED_EVENT_VERSION',
          message: `Event bound to revoked program v${valid.value.programVersion}; active is v${isolate.activeVersion}.`,
          programVersion: valid.value.programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: true,
        }),
      };
    }

    if (!isolate.activeEventIds.has(valid.value.eventId)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'UNKNOWN_EVENT_ID',
          message: `Unknown eventId "${valid.value.eventId}" for v${isolate.activeVersion}.`,
          programVersion: valid.value.programVersion,
          activeProgramVersion: isolate.activeVersion,
          preservedLastValid: true,
        }),
      };
    }

    // Reuses ALREADY-compiled program function inside QuickJS — ZERO evalCode!
    const t0 = nowMs();
    const stageFn = isolate.vm.getProp(isolate.hostBridge, 'stageEvent');
    const verHandle = isolate.vm.newNumber(valid.value.programVersion);
    const evtHandle = isolate.vm.newString(valid.value.eventId);
    const payloadHandle =
      valid.value.payload === undefined
        ? isolate.vm.undefined
        : isolate.vm.newString(JSON.stringify(valid.value.payload));

    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const callRes = isolate.vm.callFunction(stageFn, isolate.hostBridge, verHandle, evtHandle, payloadHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;

    if (valid.value.payload !== undefined) payloadHandle.dispose();
    evtHandle.dispose();
    verHandle.dispose();
    stageFn.dispose();

    if (callRes.error) {
      return this.handleIsolateError(isolate, callRes.error, isolate.activeVersion);
    }

    const rawJson = isolate.vm.getString(callRes.value);
    callRes.value.dispose();
    const renderMs = nowMs() - t0;

    const committed = this.validateAndCommit(
      isolate,
      rawJson,
      isolate.activeVersion,
      0,
      renderMs,
      'cached_event_rerender',
      true,
      null,
    );
    if (committed.ok) {
      isolate.lastEventSequence = valid.value.eventSequence;
    }
    return committed;
  }

  patchAsyncResource(patch: AsyncResourcePatch): SandboxResult<RenderInstruction | null> {
    const valid = validateAsyncResourcePatch(patch);
    if (!valid.ok) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: patch.identity,
          errorCode: valid.code,
          message: valid.reason,
        }),
      };
    }

    const key = isolateKeyOf(valid.value.identity);
    if (this.disposedKeys.has(key)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: valid.value.identity,
          errorCode: 'MESSAGE_DISPOSED',
          message: `Isolate "${key}" was disposed and cannot accept async resources.`,
        }),
      };
    }

    const isolate = this.isolates.get(key);
    if (!isolate || isolate.disposed || !isSameStateIdentity(isolate.identity, valid.value.identity)) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: valid.value.identity,
          errorCode: 'MESSAGE_ISOLATION_VIOLATION',
          message: `No active isolate matches StateIdentity "${key}".`,
        }),
      };
    }

    const prev = isolate.resourceVersions.get(valid.value.resourceId);
    if (prev && valid.value.resourceVersion < prev.version) {
      return {
        ok: false,
        error: createRuntimeError({
          identity: isolate.identity,
          errorCode: 'STALE_ASYNC_RESOURCE',
          message: `Stale resource "${valid.value.resourceId}" v${valid.value.resourceVersion} < v${prev.version}.`,
          preservedLastValid: isolate.activeVersion > 0,
        }),
      };
    }

    const t0 = nowMs();
    const stageFn = isolate.vm.getProp(isolate.hostBridge, 'stageResourcePatch');
    const jsonHandle = isolate.vm.newString(JSON.stringify(valid.value));
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const res = isolate.vm.callFunction(stageFn, isolate.hostBridge, jsonHandle);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    jsonHandle.dispose();
    stageFn.dispose();

    if (res.error) return this.handleIsolateError(isolate, res.error, isolate.activeVersion);

    if (isolate.vm.typeof(res.value) === 'null' || isolate.vm.typeof(res.value) === 'undefined') {
      res.value.dispose();
      this.callLifecycle(isolate, 'commitStaged');
      isolate.resourceVersions.set(valid.value.resourceId, { version: valid.value.resourceVersion, status: valid.value.status });
      return { ok: true, value: null };
    }

    const rawJson = isolate.vm.getString(res.value);
    res.value.dispose();
    const committed = this.validateAndCommit(
      isolate,
      rawJson,
      isolate.activeVersion,
      0,
      nowMs() - t0,
      'cached_event_rerender',
      true,
      null,
    );
    if (committed.ok) {
      isolate.resourceVersions.set(valid.value.resourceId, { version: valid.value.resourceVersion, status: valid.value.status });
    }
    return committed;
  }

  evalRawForSecurityTest(identity: StateIdentity, rawCode: string, limitsOverride?: RuntimeLimits): SandboxResult<unknown> {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      return {
        ok: false,
        error: createRuntimeError({ identity, errorCode: idCheck.code, message: idCheck.reason }),
      };
    }
    const key = isolateKeyOf(idCheck.value);
    if (this.disposedKeys.has(key)) {
      return {
        ok: false,
        error: createRuntimeError({ identity: idCheck.value, errorCode: 'MESSAGE_DISPOSED', message: `Isolate "${key}" disposed.` }),
      };
    }
    const isolate = this.getOrCreateIsolate(idCheck.value, limitsOverride);
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const res = isolate.vm.evalCode(rawCode, `security-probe-${idCheck.value.messageId}.js`);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    if (res.error) return this.handleIsolateError(isolate, res.error, isolate.activeVersion);
    const val = isolate.vm.dump(res.value);
    res.value.dispose();
    return { ok: true, value: val };
  }

  getStateSnapshot(identity: StateIdentity): Record<string, unknown> {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) return {};
    const isolate = this.isolates.get(isolateKeyOf(idCheck.value));
    if (!isolate || isolate.disposed || !isSameStateIdentity(isolate.identity, idCheck.value)) return {};
    const dumpFn = isolate.vm.getProp(isolate.hostBridge, 'dumpState');
    isolate.deadlineMs = Date.now() + 100;
    const res = isolate.vm.callFunction(dumpFn, isolate.hostBridge);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    dumpFn.dispose();
    if (res.error) {
      res.error.dispose();
      return {};
    }
    const raw = isolate.vm.getString(res.value);
    res.value.dispose();
    return JSON.parse(raw) as Record<string, unknown>;
  }

  /**
   * Temporarily releases an isolate's QuickJS runtime/context handles during LRU hibernation
   * WITHOUT writing a permanent tombstone, allowing transparent checkpoint restore later.
   */
  hibernate(identity: StateIdentity): IsolateStateCheckpoint | null {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) return null;
    const key = isolateKeyOf(idCheck.value);
    const isolate = this.isolates.get(key);
    if (!isolate || isolate.disposed || !isSameStateIdentity(isolate.identity, idCheck.value)) return null;
    const cp = this.exportCheckpoint(idCheck.value);
    isolate.disposed = true;
    this.isolates.delete(key);
    try {
      isolate.hostBridge.dispose();
    } catch {
      // ignore
    }
    try {
      isolate.vm.dispose();
    } catch {
      // ignore
    }
    try {
      isolate.runtime.dispose();
    } catch {
      // ignore
    }
    return cp;
  }

  dispose(identity: StateIdentity): boolean {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) return false;
    const canonicalIdentity = idCheck.value;
    const key = isolateKeyOf(canonicalIdentity);
    const isolate = this.isolates.get(key);
    if (isolate && !isSameStateIdentity(isolate.identity, canonicalIdentity)) {
      return false;
    }
    this.disposedKeys.add(key);
    if (!isolate || isolate.disposed) return false;
    isolate.disposed = true;
    this.isolates.delete(key);
    try {
      isolate.hostBridge.dispose();
    } catch {
      // ignore if poisoned
    }
    try {
      isolate.vm.dispose();
    } catch {
      // ignore
    }
    try {
      isolate.runtime.dispose();
    } catch {
      // ignore
    }
    return true;
  }

  private applyAuthorityToIsolate(isolate: MessageIsolate, authority: unknown): void {
    const fn = isolate.vm.getProp(isolate.hostBridge, 'setAuthority');
    const arg = isolate.vm.newString(JSON.stringify(authority));
    const res = isolate.vm.callFunction(fn, isolate.hostBridge, arg);
    arg.dispose();
    fn.dispose();
    if (res.error) res.error.dispose();
    else res.value.dispose();
  }

  setAuthority(identity: StateIdentity, authority: unknown): SandboxResult<RenderInstruction | null> {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      return {
        ok: false,
        error: createRuntimeError({ identity, errorCode: idCheck.code, message: idCheck.reason }),
      };
    }
    const key = isolateKeyOf(idCheck.value);
    const isolate = this.isolates.get(key);
    if (!isolate || isolate.disposed) {
      return { ok: true, value: null };
    }
    this.applyAuthorityToIsolate(isolate, authority);
    if (isolate.activeVersion <= 0) {
      return { ok: true, value: null };
    }
    isolate.deadlineMs = Date.now() + isolate.limits.cpuBudgetMs;
    const fn = isolate.vm.getProp(isolate.hostBridge, 'stageAuthorityRerender');
    const res = isolate.vm.callFunction(fn, isolate.hostBridge);
    isolate.deadlineMs = Number.POSITIVE_INFINITY;
    fn.dispose();
    if (res.error) return this.handleIsolateError(isolate, res.error, isolate.activeVersion);
    if (isolate.vm.typeof(res.value) === 'undefined' || res.value === isolate.vm.null) {
      res.value.dispose();
      return { ok: true, value: null };
    }
    const rawJson = isolate.vm.getString(res.value);
    res.value.dispose();
    return this.validateAndCommit(isolate, rawJson, isolate.activeVersion, 0, 0, 'cached_event_rerender', true, null);
  }

  disposeAll(): void {
    for (const [, iso] of Array.from(this.isolates.entries())) {
      this.dispose(iso.identity);
    }
  }
}
