/**
 * Platform-Agnostic Zero-Node `StateIdentity`, 64-bit FNV-1a Hash & `BlockPatchEnvelope`
 * Integrity Verifier (`envelopeIntegrity.ts`).
 *
 * Runs identically in Browser Dedicated Web Workers and Node.js with ZERO `node:*` or `Buffer` imports.
 */

import type { BlockPatchEnvelope, StateIdentity } from '@campus-shopping/intelligent-ui-compiler';

export const IDENTITY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isValidIdentitySegment(value: unknown): value is string {
  return typeof value === 'string' && IDENTITY_SEGMENT_RE.test(value);
}

export function createRuntimeStateIdentity(input: {
  readonly tenantId?: string | null;
  readonly conversationId: string;
  readonly messageId: string;
  readonly instanceId?: string;
  readonly stateNamespace?: string;
}): StateIdentity {
  const tenantId = input.tenantId ?? null;
  const instanceId = input.instanceId ?? 'doc';
  if (!isValidIdentitySegment(input.conversationId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid conversationId "${String(input.conversationId)}"`);
  }
  if (!isValidIdentitySegment(input.messageId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid messageId "${String(input.messageId)}"`);
  }
  if (!isValidIdentitySegment(instanceId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid instanceId "${String(input.instanceId)}"`);
  }
  if (tenantId !== null && !isValidIdentitySegment(tenantId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid tenantId "${String(tenantId)}"`);
  }
  const stateNamespace =
    input.stateNamespace ?? `${input.conversationId}::${input.messageId}::${instanceId}`;
  if (stateNamespace.length === 0 || stateNamespace.length > 320) {
    throw new Error('INVALID_STATE_IDENTITY: invalid stateNamespace length');
  }
  return Object.freeze({
    tenantId,
    conversationId: input.conversationId,
    messageId: input.messageId,
    instanceId,
    stateNamespace,
  });
}

export function runtimeIsolateKeyOf(identity: StateIdentity): string {
  return JSON.stringify([
    identity.tenantId,
    identity.conversationId,
    identity.messageId,
    identity.instanceId,
    identity.stateNamespace,
  ]);
}

export function isSameRuntimeStateIdentity(a: StateIdentity, b: StateIdentity): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.instanceId === b.instanceId &&
    a.stateNamespace === b.stateNamespace
  );
}

/**
 * Exact match with Phase 02 `computeDeterministicHash` (`packages/intelligent-ui-compiler/src/identity/stateIdentity.ts`).
 */
export function computeDeterministicFnv1a64(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `fnv1a64:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Exact match with Phase 02 `computeEnvelopeHash` (`packages/intelligent-ui-compiler/src/patch/patchEmitter.ts`).
 */
export function computePatchEnvelopeHash(
  payload: Omit<BlockPatchEnvelope, 'envelopeHash' | 'metricsReference'>,
): string {
  return computeDeterministicFnv1a64(
    JSON.stringify({
      pv: payload.protocolVersion,
      lv: payload.languageVersion,
      mid: payload.messageId,
      sid: payload.sessionId,
      id: payload.stateIdentity,
      seq: payload.sequence,
      base: payload.baseRevision,
      rev: payload.revision,
      ops: payload.operations,
      prog: payload.programDelta,
      diag: payload.diagnosticsDelta,
      res: payload.resourcePrefetchDelta,
      term: payload.termination,
    }),
  );
}
