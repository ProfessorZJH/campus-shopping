/**
 * Runtime Protocol & Security Boundary Validator for `iui-ui-patch/1.0` (Phase 04 Sections 7 & 17).
 *
 * Enforces:
 *   1. Pure plain-JSON structure (rejects DOM nodes, Vue/React instances, functions, Symbols,
 *      custom prototypes, circular references, `NaN`, `±Infinity`, `__proto__`/`constructor`/`prototype`).
 *   2. Explicit resource & boundary limits (UI depth, max nodes per batch/snapshot, max operations per
 *      batch, max prop keys/depth, max string length, max serialized batch bytes).
 *   3. Zero HTML/script injection (`innerHTML`, `outerHTML`, `v-html`, `dangerouslySetInnerHTML`,
 *      `srcdoc`, `srcDocRaw`, and `javascript:` / `vbscript:` / `data:text/html` URIs).
 *   4. Commerce Zero-Write Authority invariant: every `draftIntent` MUST strictly maintain
 *      `authoritativeWriteAllowed === false` and `requiresUserConfirmation === true`.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import { isValidIdentitySegment } from '@campus-shopping/intelligent-ui-compiler';

import {
  UI_PATCH_PROTOCOL_VERSION,
  computeUiPatchBatchHash,
  type SerializedUiNodeSnapshot,
  type UiPatchBatch,
  type UiPatchOperation,
} from './uiPatchProtocol.js';

export interface UiPatchBoundaryLimits {
  readonly maxUiDepth: number;
  readonly maxNodesPerTree: number;
  readonly maxOperationsPerBatch: number;
  readonly maxPropObjectDepth: number;
  readonly maxPropsPerNode: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  readonly maxBatchBytes: number;
}

export const DEFAULT_UI_PATCH_BOUNDARY_LIMITS: UiPatchBoundaryLimits = Object.freeze({
  maxUiDepth: 18,
  maxNodesPerTree: 2048,
  maxOperationsPerBatch: 4096,
  maxPropObjectDepth: 16,
  maxPropsPerNode: 64,
  maxArrayLength: 512,
  maxStringLength: 16384,
  maxBatchBytes: 1048576,
});

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const FORBIDDEN_HTML_PROP_KEYS = new Set([
  'innerHTML',
  'outerHTML',
  'dangerouslySetInnerHTML',
  'v-html',
  'srcdoc',
  'srcDocRaw',
]);

const URL_LIKE_PROP_RE = /(?:url|href|src|uri|action)$/i;
const DANGEROUS_URI_SCHEME_RE = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/i;

export type UiPatchValidationResult =
  | { readonly valid: true; readonly batch: UiPatchBatch }
  | { readonly valid: false; readonly reason: string; readonly path: string };

function isPlainJsonObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) {
    return false;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  if (Object.getOwnPropertySymbols(val).length > 0) {
    return false;
  }
  // Reject accessor properties (getters/setters) that could execute arbitrary code on read
  const descs = Object.getOwnPropertyDescriptors(val);
  for (const k of Object.keys(descs)) {
    const d = descs[k];
    if (typeof d.get === 'function' || typeof d.set === 'function') {
      return false;
    }
  }
  return true;
}

function validatePureJsonValue(
  val: unknown,
  limits: UiPatchBoundaryLimits,
  path: string,
  depth: number,
  seen: Set<object>,
  checkPropSecurity: boolean,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly path: string } {
  if (val === null || typeof val === 'boolean') {
    return { ok: true };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      return { ok: false, reason: `Non-finite number (${String(val)}) is forbidden`, path };
    }
    return { ok: true };
  }
  if (typeof val === 'string') {
    if (val.length > limits.maxStringLength) {
      return {
        ok: false,
        reason: `String length (${val.length}) exceeds maxStringLength (${limits.maxStringLength})`,
        path,
      };
    }
    return { ok: true };
  }
  if (typeof val === 'function' || typeof val === 'symbol' || typeof val === 'bigint' || val === undefined) {
    return {
      ok: false,
      reason: `Non-JSON value of type "${typeof val}" is forbidden in UI Patch Protocol`,
      path,
    };
  }
  if (depth > limits.maxPropObjectDepth) {
    return {
      ok: false,
      reason: `Object nesting depth (${depth}) exceeds maxPropObjectDepth (${limits.maxPropObjectDepth})`,
      path,
    };
  }
  if (typeof val === 'object') {
    if (seen.has(val)) {
      return { ok: false, reason: 'Circular reference detected in UI Patch payload', path };
    }
    if (Array.isArray(val)) {
      if (Object.getOwnPropertySymbols(val).length > 0) {
        return { ok: false, reason: 'Symbol keys on Array are forbidden', path };
      }
      if (val.length > limits.maxArrayLength) {
        return {
          ok: false,
          reason: `Array length (${val.length}) exceeds maxArrayLength (${limits.maxArrayLength})`,
          path,
        };
      }
      seen.add(val);
      for (let i = 0; i < val.length; i += 1) {
        const sub = validatePureJsonValue(
          val[i],
          limits,
          `${path}[${i}]`,
          depth + 1,
          seen,
          checkPropSecurity,
        );
        if (!sub.ok) return sub;
      }
      seen.delete(val);
      return { ok: true };
    }

    if (!isPlainJsonObject(val)) {
      return {
        ok: false,
        reason: 'Non-plain object prototype or accessor property detected (DOM/Vue/React/handle forbidden)',
        path,
      };
    }
    // Reject Vue VNode / React Element markers even on plain-prototype objects
    if ('__v_isVNode' in val || '__v_isRef' in val || '$$typeof' in val || '_owner' in val) {
      return {
        ok: false,
        reason: 'Framework VNode/Ref marker (__v_isVNode / $$typeof) forbidden in UI Patch payload',
        path,
      };
    }

    const keys = Object.keys(val);
    if (keys.length > limits.maxPropsPerNode && checkPropSecurity) {
      return {
        ok: false,
        reason: `Property count (${keys.length}) exceeds maxPropsPerNode (${limits.maxPropsPerNode})`,
        path,
      };
    }
    seen.add(val);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (FORBIDDEN_PROTO_KEYS.has(k)) {
        return { ok: false, reason: `Forbidden prototype-pollution key "${k}"`, path: `${path}.${k}` };
      }
      if (checkPropSecurity && FORBIDDEN_HTML_PROP_KEYS.has(k)) {
        return { ok: false, reason: `Forbidden raw HTML injection prop "${k}"`, path: `${path}.${k}` };
      }
      const childVal = val[k];
      if (checkPropSecurity && typeof childVal === 'string' && URL_LIKE_PROP_RE.test(k)) {
        if (DANGEROUS_URI_SCHEME_RE.test(childVal)) {
          return {
            ok: false,
            reason: `Forbidden executable URI scheme in prop "${k}"`,
            path: `${path}.${k}`,
          };
        }
      }
      const sub = validatePureJsonValue(
        childVal,
        limits,
        `${path}.${k}`,
        depth + 1,
        seen,
        checkPropSecurity,
      );
      if (!sub.ok) return sub;
    }
    seen.delete(val);
    return { ok: true };
  }

  return { ok: false, reason: 'Unsupported value type', path };
}

function validateSerializedNodeSnapshot(
  node: unknown,
  limits: UiPatchBoundaryLimits,
  path: string,
  uiDepth: number,
  counter: { nodes: number },
  seen: Set<object>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly path: string } {
  if (!isPlainJsonObject(node)) {
    return { ok: false, reason: 'SerializedUiNodeSnapshot must be a plain JSON object', path };
  }
  if (seen.has(node)) {
    return { ok: false, reason: 'Circular reference in SerializedUiNodeSnapshot tree', path };
  }
  if (uiDepth > limits.maxUiDepth) {
    return {
      ok: false,
      reason: `UI snapshot depth (${uiDepth}) exceeds maxUiDepth (${limits.maxUiDepth})`,
      path,
    };
  }
  counter.nodes += 1;
  if (counter.nodes > limits.maxNodesPerTree) {
    return {
      ok: false,
      reason: `UI snapshot node count (${counter.nodes}) exceeds maxNodesPerTree (${limits.maxNodesPerTree})`,
      path,
    };
  }
  if (typeof node.scopedNodeId !== 'string' || node.scopedNodeId.length === 0) {
    return { ok: false, reason: 'Invalid scopedNodeId', path: `${path}.scopedNodeId` };
  }
  if (typeof node.rendererInstanceId !== 'string' || node.rendererInstanceId.length === 0) {
    return { ok: false, reason: 'Invalid rendererInstanceId', path: `${path}.rendererInstanceId` };
  }
  if (typeof node.mountedGeneration !== 'number' || !Number.isInteger(node.mountedGeneration) || node.mountedGeneration < 1) {
    return { ok: false, reason: 'Invalid mountedGeneration', path: `${path}.mountedGeneration` };
  }
  if (node.componentType === 'HtmlSandbox') {
    return {
      ok: false,
      reason: 'Disabled componentType "HtmlSandbox" is forbidden in Phase 04 UI Patch Protocol',
      path: `${path}.componentType`,
    };
  }

  const propsCheck = validatePureJsonValue(node.props, limits, `${path}.props`, 0, new Set(), true);
  if (!propsCheck.ok) return propsCheck;

  if (node.textContent !== undefined) {
    const txtCheck = validatePureJsonValue(
      node.textContent,
      limits,
      `${path}.textContent`,
      0,
      new Set(),
      false,
    );
    if (!txtCheck.ok) return txtCheck;
  }

  const eventsCheck = validatePureJsonValue(node.events, limits, `${path}.events`, 0, new Set(), false);
  if (!eventsCheck.ok) return eventsCheck;

  if (!Array.isArray(node.children)) {
    return { ok: false, reason: 'node.children must be an array', path: `${path}.children` };
  }
  seen.add(node);
  const childDepth = node.nodeKind === 'fragment' ? uiDepth : uiDepth + 1;
  for (let i = 0; i < node.children.length; i += 1) {
    const sub = validateSerializedNodeSnapshot(
      node.children[i],
      limits,
      `${path}.children[${i}]`,
      childDepth,
      counter,
      seen,
    );
    if (!sub.ok) return sub;
  }
  seen.delete(node);
  return { ok: true };
}

export function validateUiPatchBatch(
  candidate: unknown,
  limits: UiPatchBoundaryLimits = DEFAULT_UI_PATCH_BOUNDARY_LIMITS,
): UiPatchValidationResult {
  if (!isPlainJsonObject(candidate)) {
    return {
      valid: false,
      reason: 'UiPatchBatch must be a plain JSON object',
      path: '$',
    };
  }

  // Overall pure-JSON & cycle check first
  const structural = validatePureJsonValue(
    candidate,
    {
      ...limits,
      maxPropObjectDepth: limits.maxUiDepth * 3 + limits.maxPropObjectDepth + 8,
      maxArrayLength: Math.max(limits.maxOperationsPerBatch, limits.maxNodesPerTree, limits.maxArrayLength),
    },
    '$',
    0,
    new Set(),
    false,
  );
  if (!structural.ok) {
    return { valid: false, reason: structural.reason, path: structural.path };
  }

  const serializedLen = new TextEncoder().encode(JSON.stringify(candidate)).byteLength;
  if (serializedLen > limits.maxBatchBytes) {
    return {
      valid: false,
      reason: `Serialized UiPatchBatch size (${serializedLen} B) exceeds maxBatchBytes (${limits.maxBatchBytes} B)`,
      path: '$',
    };
  }

  if (candidate.protocolVersion !== UI_PATCH_PROTOCOL_VERSION) {
    return {
      valid: false,
      reason: `Unsupported UI Patch protocolVersion "${String(candidate.protocolVersion)}" (expected "${UI_PATCH_PROTOCOL_VERSION}")`,
      path: '$.protocolVersion',
    };
  }

  if (
    candidate.deliveryKind !== 'INCREMENTAL_PATCH' &&
    candidate.deliveryKind !== 'FULL_SNAPSHOT_RECOVERY'
  ) {
    return { valid: false, reason: 'Invalid deliveryKind', path: '$.deliveryKind' };
  }

  if (typeof candidate.sessionId !== 'string' || !isValidIdentitySegment(candidate.sessionId)) {
    return { valid: false, reason: 'Invalid sessionId', path: '$.sessionId' };
  }
  if (typeof candidate.messageId !== 'string' || !isValidIdentitySegment(candidate.messageId)) {
    return { valid: false, reason: 'Invalid messageId', path: '$.messageId' };
  }
  if (typeof candidate.logicalMessageId !== 'string' || candidate.logicalMessageId.length === 0) {
    return { valid: false, reason: 'Invalid logicalMessageId', path: '$.logicalMessageId' };
  }

  const sid = candidate.stateIdentity;
  if (!isPlainJsonObject(sid)) {
    return { valid: false, reason: 'Missing or invalid stateIdentity', path: '$.stateIdentity' };
  }
  if (
    (sid.tenantId !== null && !isValidIdentitySegment(sid.tenantId)) ||
    !isValidIdentitySegment(sid.conversationId) ||
    !isValidIdentitySegment(sid.messageId) ||
    !isValidIdentitySegment(sid.instanceId) ||
    typeof sid.stateNamespace !== 'string' ||
    sid.stateNamespace.length === 0 ||
    sid.stateNamespace.length > 320
  ) {
    return { valid: false, reason: 'Invalid 5-tuple StateIdentity segment', path: '$.stateIdentity' };
  }

  if (
    typeof candidate.baseRevision !== 'number' ||
    !Number.isInteger(candidate.baseRevision) ||
    candidate.baseRevision < 0 ||
    typeof candidate.targetRevision !== 'number' ||
    !Number.isInteger(candidate.targetRevision) ||
    candidate.targetRevision <= candidate.baseRevision
  ) {
    return {
      valid: false,
      reason: `Invalid revision range baseRevision=${String(candidate.baseRevision)} -> targetRevision=${String(candidate.targetRevision)}`,
      path: '$.targetRevision',
    };
  }

  if (!Array.isArray(candidate.operations)) {
    return { valid: false, reason: 'operations must be an array', path: '$.operations' };
  }
  if (candidate.operations.length > limits.maxOperationsPerBatch) {
    return {
      valid: false,
      reason: `Operation count (${candidate.operations.length}) exceeds maxOperationsPerBatch (${limits.maxOperationsPerBatch})`,
      path: '$.operations',
    };
  }

  const nodeCounter = { nodes: 0 };
  for (let i = 0; i < candidate.operations.length; i += 1) {
    const op = candidate.operations[i] as Record<string, unknown>;
    if (!isPlainJsonObject(op) || typeof op.op !== 'string') {
      return { valid: false, reason: 'Invalid patch operation entry', path: `$.operations[${i}]` };
    }
    switch (op.op as UiPatchOperation['op']) {
      case 'MOUNT_NODE':
      case 'INSERT_NODE': {
        const sub = validateSerializedNodeSnapshot(
          op.node as SerializedUiNodeSnapshot,
          limits,
          `$.operations[${i}].node`,
          1,
          nodeCounter,
          new Set(),
        );
        if (!sub.ok) return { valid: false, reason: sub.reason, path: sub.path };
        break;
      }
      case 'REPLACE_NODE': {
        const sub = validateSerializedNodeSnapshot(
          op.newNode as SerializedUiNodeSnapshot,
          limits,
          `$.operations[${i}].newNode`,
          1,
          nodeCounter,
          new Set(),
        );
        if (!sub.ok) return { valid: false, reason: sub.reason, path: sub.path };
        break;
      }
      case 'UPDATE_PROPS': {
        const pCheck = validatePureJsonValue(
          op.props,
          limits,
          `$.operations[${i}].props`,
          0,
          new Set(),
          true,
        );
        if (!pCheck.ok) return { valid: false, reason: pCheck.reason, path: pCheck.path };
        break;
      }
      case 'UPDATE_TEXT': {
        if (typeof op.textContent !== 'string' || op.textContent.length > limits.maxStringLength) {
          return {
            valid: false,
            reason: 'Invalid or oversize textContent in UPDATE_TEXT',
            path: `$.operations[${i}].textContent`,
          };
        }
        break;
      }
      case 'REMOVE_NODE':
      case 'MOVE_NODE':
      case 'REMOVE_PROPS':
      case 'UPDATE_EVENTS':
      case 'REMOVE_EVENTS':
      case 'REORDER_CHILDREN':
      case 'TRANSITION_COMPLETION':
      case 'DISPOSE_TREE':
        break;
      default:
        return {
          valid: false,
          reason: `Unknown UI Patch operation "${String(op.op)}"`,
          path: `$.operations[${i}].op`,
        };
    }
  }

  if (candidate.deliveryKind === 'FULL_SNAPSHOT_RECOVERY') {
    if (!isPlainJsonObject(candidate.fullSnapshot) || !Array.isArray(candidate.fullSnapshot.roots)) {
      return {
        valid: false,
        reason: 'FULL_SNAPSHOT_RECOVERY requires fullSnapshot.roots array',
        path: '$.fullSnapshot',
      };
    }
    const snapCounter = { nodes: 0 };
    for (let i = 0; i < candidate.fullSnapshot.roots.length; i += 1) {
      const sub = validateSerializedNodeSnapshot(
        candidate.fullSnapshot.roots[i],
        limits,
        `$.fullSnapshot.roots[${i}]`,
        1,
        snapCounter,
        new Set(),
      );
      if (!sub.ok) return { valid: false, reason: sub.reason, path: sub.path };
    }
  }

  // Commerce Zero-Write Security Boundary check (Section 17)
  if (!Array.isArray(candidate.draftIntents)) {
    return { valid: false, reason: 'draftIntents must be an array', path: '$.draftIntents' };
  }
  for (let i = 0; i < candidate.draftIntents.length; i += 1) {
    const di = candidate.draftIntents[i];
    if (
      !isPlainJsonObject(di) ||
      di.authoritativeWriteAllowed !== false ||
      di.requiresUserConfirmation !== true
    ) {
      return {
        valid: false,
        reason: 'Commerce authority violation: draftIntent attempted authoritativeWriteAllowed !== false or requiresUserConfirmation !== true',
        path: `$.draftIntents[${i}]`,
      };
    }
  }

  const typedBatch = candidate as unknown as UiPatchBatch;
  const expectedHash = computeUiPatchBatchHash({
    protocolVersion: typedBatch.protocolVersion,
    deliveryKind: typedBatch.deliveryKind,
    sessionId: typedBatch.sessionId,
    stateIdentity: typedBatch.stateIdentity,
    baseRevision: typedBatch.baseRevision,
    targetRevision: typedBatch.targetRevision,
    programRevision: typedBatch.programRevision,
    runtimeRevision: typedBatch.runtimeRevision,
    operations: typedBatch.operations,
    fullSnapshot: typedBatch.fullSnapshot,
  });
  if (typedBatch.batchHash !== expectedHash) {
    return {
      valid: false,
      reason: `Batch integrity hash mismatch (expected ${expectedHash}, received ${String(typedBatch.batchHash)})`,
      path: '$.batchHash',
    };
  }

  return { valid: true, batch: typedBatch };
}
