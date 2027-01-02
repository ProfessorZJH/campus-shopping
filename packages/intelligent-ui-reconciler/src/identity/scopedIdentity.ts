/**
 * Hierarchical Node Identity, Five-Domain Identity Separation & Bijective Key Encoding (Phase 04 Section 4).
 *
 * Explicitly separates and prevents mixing of five distinct identity domains:
 *   1. `CompilerNodeId`: AST / `EvaluatedUiNode.nodeId` emitted by Compiler & Runtime.
 *   2. `ScopedNodeId`: Reconciler's canonical hierarchical logical node identity (`Map<ScopedNodeId, NodeEntry>`).
 *   3. `RuntimeStateSlotIdentity`: 5-tuple `StateIdentity` (`tenantId`, `conversationId`, `messageId`,
 *      `instanceId`, `stateNamespace`) + `stateDeclarationId` (`state::<scopeId>::<name>`).
 *   4. `RendererInstanceId`: Monotonic platform-neutral native component instance token (`ri::...`),
 *      preserved across in-place prop updates and sibling moves, rotated on `Replace` or delete+reinsert.
 *   5. External native / DOM object references: strictly confined to platform adapters; NEVER enter
 *      Reconciler structures or `iui-ui-patch/1.0` payloads.
 *
 * Complexity:
 *   - `encodeBijectiveSegment` / `decodeBijectiveSegment`: O(|s|) time and space, 1-to-1 injective/bijective.
 *   - `validateAndNormalizeLocalKey`: O(|k|) time, O(|k|) space.
 *   - `buildScopedNodeId`: O(|parent| + |type| + |key|) time, zero exponential nesting growth.
 *
 * Invariants:
 *   - Never builds composite IDs via unescaped string concatenation.
 *   - Distinguishes typed keys with identical stringifications (`1` -> `n:1` vs `"1"` -> `s:1` vs `"n:1"` -> `s:n%3A1`).
 *   - Supports `/`, `:`, `::`, `.`, spaces, CJK, multi-codepoint Emoji, and combining Unicode marks without collision.
 *   - Rejects illegal key types (`boolean`, `object`, `array`, `function`, `symbol`, `NaN`, `±Infinity`),
 *     NUL (`\u0000`), unpaired UTF-16 surrogates, and overlong keys (`> maxKeyLength`).
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import {
  buildDerivedDeclarationId,
  buildHierarchicalNodeId,
  buildResourceDeclarationId,
  buildStateDeclarationId,
  computeDeterministicHash,
  createStateIdentity,
  isSameStateIdentity,
  isValidIdentitySegment,
  isolateKeyOf,
  type StateIdentity,
} from '@campus-shopping/intelligent-ui-compiler';
import type { EvaluatedUiNode } from '@campus-shopping/intelligent-ui-runtime';

import type { ReconcilerFaultInjectionHooks } from '../testing/mutationHooks.js';

export {
  buildDerivedDeclarationId,
  buildHierarchicalNodeId,
  buildResourceDeclarationId,
  buildStateDeclarationId,
  computeDeterministicHash,
  createStateIdentity,
  isSameStateIdentity,
  isValidIdentitySegment,
  isolateKeyOf,
  type StateIdentity,
};

/** Domain 1: Compiler / Runtime evaluated node identifier (`EvaluatedUiNode.nodeId`). */
export type CompilerNodeId = string;

/** Domain 2: Reconciler logical hierarchical node identity used as O(1) Map key. */
export type ScopedNodeId = string;

/** Domain 3: Runtime state slot identity combining 5-tuple StateIdentity + stateDeclarationId. */
export interface RuntimeStateSlotIdentity {
  readonly stateIdentity: StateIdentity;
  readonly stateDeclarationId: string;
}

/** Domain 4: Platform-neutral native renderer widget instance identifier. */
export type RendererInstanceId = string;

export const DEFAULT_MAX_LOCAL_KEY_LENGTH = 512;
export const ROOT_SCOPED_PARENT_ID: ScopedNodeId = '$root';

export type NormalizedLocalKey =
  | {
      readonly kind: 'none';
      readonly rawValue: null;
      readonly encodedToken: null;
    }
  | {
      readonly kind: 'string';
      readonly rawValue: string;
      readonly encodedToken: string;
    }
  | {
      readonly kind: 'number';
      readonly rawValue: number;
      readonly encodedToken: string;
    };

export type KeyValidationResult =
  | {
      readonly valid: true;
      readonly key: NormalizedLocalKey;
    }
  | {
      readonly valid: false;
      readonly reason: string;
    };

const NO_LOCAL_KEY: NormalizedLocalKey = Object.freeze({
  kind: 'none',
  rawValue: null,
  encodedToken: null,
});

export function hasUnpairedUtf16Surrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Bijective percent-encoding escaping `%`, `/`, `:`, `|`, `#`, `$`, whitespace/control delimiters
 * so composite hierarchical IDs never suffer delimiter injection or exponential escaping depth.
 */
export function encodeBijectiveSegment(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    const code = raw.charCodeAt(i);
    if (ch === '%') out += '%25';
    else if (ch === '/') out += '%2F';
    else if (ch === ':') out += '%3A';
    else if (ch === '|') out += '%7C';
    else if (ch === '#') out += '%23';
    else if (ch === '$') out += '%24';
    else if (ch === ' ') out += '%20';
    else if (code < 0x20 || code === 0x7f) {
      out += `%${code.toString(16).toUpperCase().padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function decodeBijectiveSegment(encoded: string): string {
  let out = '';
  for (let i = 0; i < encoded.length; i += 1) {
    const ch = encoded.charAt(i);
    if (ch === '%') {
      if (i + 2 >= encoded.length) {
        throw new Error(`Malformed bijective segment escape at index ${i}`);
      }
      const hex = encoded.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) {
        throw new Error(`Invalid hex escape "%${hex}" in bijective segment`);
      }
      out += String.fromCharCode(Number.parseInt(hex, 16));
      i += 2;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Validates and normalizes an explicit JSX/Reconciler `localKey` according to Phase 01 rules.
 * Accepts `null`/`undefined` (no key), valid UTF-8 scalar `string` (`0..maxKeyLength`, no NUL or
 * lone surrogates), and finite `number` (`-0` canonicalized to `0`).
 * Explicitly rejects `boolean`, `object`, `array`, `function`, `symbol`, `bigint`, `NaN`, `±Infinity`,
 * NUL bytes, unpaired surrogates, and overlong keys (`> maxKeyLength`).
 */
export function validateAndNormalizeLocalKey(
  rawKey: unknown,
  explicitKeyType?: 'string' | 'number' | null,
  maxKeyLength: number = DEFAULT_MAX_LOCAL_KEY_LENGTH,
): KeyValidationResult {
  if (rawKey === null || rawKey === undefined) {
    return { valid: true, key: NO_LOCAL_KEY };
  }

  if (typeof rawKey === 'number') {
    if (!Number.isFinite(rawKey)) {
      return {
        valid: false,
        reason: `Non-finite numeric key (${String(rawKey)}) is forbidden`,
      };
    }
    const canonicalNum = Object.is(rawKey, -0) ? 0 : rawKey;
    return {
      valid: true,
      key: Object.freeze({
        kind: 'number',
        rawValue: canonicalNum,
        encodedToken: `n:${String(canonicalNum)}`,
      }),
    };
  }

  if (typeof rawKey === 'string') {
    if (explicitKeyType === 'number') {
      const parsed = Number(rawKey);
      if (!Number.isFinite(parsed) || rawKey.trim() === '') {
        return {
          valid: false,
          reason: `Numeric-typed localKey "${rawKey}" is not a valid finite number`,
        };
      }
      const canonicalNum = Object.is(parsed, -0) ? 0 : parsed;
      return {
        valid: true,
        key: Object.freeze({
          kind: 'number',
          rawValue: canonicalNum,
          encodedToken: `n:${String(canonicalNum)}`,
        }),
      };
    }

    if (rawKey.length > maxKeyLength) {
      return {
        valid: false,
        reason: `Key length (${rawKey.length}) exceeds maxLocalKeyLength (${maxKeyLength})`,
      };
    }
    if (rawKey.includes('\u0000')) {
      return {
        valid: false,
        reason: 'Key contains forbidden NUL (U+0000) character',
      };
    }
    if (hasUnpairedUtf16Surrogate(rawKey)) {
      return {
        valid: false,
        reason: 'Key contains unpaired UTF-16 surrogate code unit',
      };
    }
    return {
      valid: true,
      key: Object.freeze({
        kind: 'string',
        rawValue: rawKey,
        encodedToken: `s:${encodeBijectiveSegment(rawKey)}`,
      }),
    };
  }

  return {
    valid: false,
    reason: `Illegal key type "${typeof rawKey}": key must be string, finite number, or null`,
  };
}

/**
 * Extracts a deterministic structural origin qualifier from `compilerNodeId` for unkeyed nodes so
 * unkeyed dynamic outputs from distinct `{expr}` slots or distinct parents never collide while
 * preserving stable slot position across re-evaluations of the same expression.
 */
export function extractUnkeyedOriginSlot(
  node: EvaluatedUiNode,
  unkeyedOrdinalInParent: number,
): string {
  const cid = node.nodeId;
  const exprMatch = /\/Expr:(\d+)\/(?:[^/]+)$/.exec(cid);
  if (exprMatch) {
    return `expr#${exprMatch[1]}@${unkeyedOrdinalInParent}`;
  }
  if (node.nodeKind === 'text' && cid.includes('/dynText:')) {
    return `dyntxt@${unkeyedOrdinalInParent}`;
  }
  if (node.nodeKind === 'fragment' && cid.includes('/dynFrag:')) {
    return `dynfrag@${unkeyedOrdinalInParent}`;
  }
  return `pos@${unkeyedOrdinalInParent}`;
}

export function isCompatibleNodeType(
  prevNodeKind: EvaluatedUiNode['nodeKind'],
  prevComponentType: string | null,
  nextNodeKind: EvaluatedUiNode['nodeKind'],
  nextComponentType: string | null,
  faultHooks?: ReconcilerFaultInjectionHooks,
): boolean {
  if (faultHooks?.forceReuseIncompatibleType) {
    return true;
  }
  return prevNodeKind === nextNodeKind && prevComponentType === nextComponentType;
}

export function buildScopedNodeId(params: {
  readonly parentScopedNodeId: ScopedNodeId;
  readonly nodeKind: EvaluatedUiNode['nodeKind'];
  readonly componentType: string | null;
  readonly normalizedKey: NormalizedLocalKey;
  readonly unkeyedOriginSlot: string;
  readonly childIndexInParent: number;
  readonly duplicateOrdinal?: number | null;
  readonly faultHooks?: ReconcilerFaultInjectionHooks;
}): ScopedNodeId {
  const hooks = params.faultHooks;

  // Fault injection hooks isolated solely for Section 16 mutant verification
  if (hooks?.indexByGlobalKeyOnly && params.normalizedKey.kind !== 'none') {
    return `globalKey|${params.normalizedKey.encodedToken}`;
  }

  let effectiveParent = params.parentScopedNodeId;
  if (hooks?.ignoreParentScope) {
    effectiveParent = ROOT_SCOPED_PARENT_ID;
  } else if (hooks?.stripParentFromDynamicText && params.nodeKind === 'text') {
    effectiveParent = `${ROOT_SCOPED_PARENT_ID}/dynTextFlat:${params.childIndexInParent}`;
  } else if (hooks?.stripParentFromFragment && params.nodeKind === 'fragment') {
    effectiveParent = `${ROOT_SCOPED_PARENT_ID}/dynFragFlat:${params.childIndexInParent}`;
  }

  const typeSeg = encodeBijectiveSegment(params.componentType ?? params.nodeKind);
  let keyToken: string;
  if (hooks?.useArrayIndexInsteadOfKey) {
    keyToken = `u:idx@${params.childIndexInParent}`;
  } else if (params.normalizedKey.kind !== 'none') {
    keyToken = params.normalizedKey.encodedToken;
  } else {
    keyToken = `u:${encodeBijectiveSegment(params.unkeyedOriginSlot)}`;
  }

  const dupSuffix =
    params.duplicateOrdinal !== undefined && params.duplicateOrdinal !== null && params.duplicateOrdinal > 0
      ? `:dup:${params.duplicateOrdinal}`
      : '';

  return `${effectiveParent}/${params.nodeKind}:${typeSeg}:${keyToken}${dupSuffix}`;
}

/**
 * Canonical collision-free serialization for a Runtime State Slot combining 5-tuple StateIdentity
 * and stateDeclarationId (`state::<scopeId>::<name>`).
 */
export function buildRuntimeStateSlotKey(slot: RuntimeStateSlotIdentity): string {
  return JSON.stringify([
    slot.stateIdentity.tenantId,
    slot.stateIdentity.conversationId,
    slot.stateIdentity.messageId,
    slot.stateIdentity.instanceId,
    slot.stateIdentity.stateNamespace,
    slot.stateDeclarationId,
  ]);
}

export function createRendererInstanceId(
  sessionId: string,
  mountedGeneration: number,
  instanceSeq: number,
): RendererInstanceId {
  return `ri::${encodeBijectiveSegment(sessionId)}::g${mountedGeneration}::n${instanceSeq}`;
}
