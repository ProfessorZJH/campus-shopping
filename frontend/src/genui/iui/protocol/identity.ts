/**
 * StateIdentity — Formal isolation & state-anchoring identity tuple.
 *
 * Guarantees strict separation across:
 * 1. conversations (`conversationId`)
 * 2. messages (`messageId`)
 * 3. mounted runtime instances (`instanceId`, preventing stale events after recreate/remount)
 * 4. optional multi-tenant boundaries (`tenantId`)
 * 5. semantic state keys (`stateNamespace` + `var:<name>`)
 *
 * NOTE (Attribution): `StateIdentity` is our engineering design for Phase 01,
 * NOT claimed to be an OpenAI internal data structure.
 */

export const IDENTITY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface StateIdentity {
  readonly tenantId?: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly instanceId: string;
  readonly stateNamespace: string;
}

export function isValidIdentitySegment(value: unknown): value is string {
  return typeof value === 'string' && IDENTITY_SEGMENT_RE.test(value);
}

export function buildDefaultStateNamespace(
  conversationId: string,
  messageId: string,
  instanceId: string,
): string {
  return `${conversationId}::${messageId}::${instanceId}`;
}

export function createStateIdentity(input: {
  conversationId: string;
  messageId: string;
  instanceId?: string;
  tenantId?: string;
  stateNamespace?: string;
}): StateIdentity {
  const instanceId = input.instanceId ?? 'inst-1';
  if (!isValidIdentitySegment(input.conversationId)) {
    throw new Error(
      `INVALID_STATE_IDENTITY: invalid conversationId "${String(input.conversationId)}"`,
    );
  }
  if (!isValidIdentitySegment(input.messageId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid messageId "${String(input.messageId)}"`);
  }
  if (!isValidIdentitySegment(instanceId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid instanceId "${String(instanceId)}"`);
  }
  if (input.tenantId !== undefined && !isValidIdentitySegment(input.tenantId)) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid tenantId "${String(input.tenantId)}"`);
  }
  const stateNamespace =
    input.stateNamespace ??
    buildDefaultStateNamespace(input.conversationId, input.messageId, instanceId);
  if (
    typeof stateNamespace !== 'string' ||
    stateNamespace.length === 0 ||
    stateNamespace.length > 320
  ) {
    throw new Error(`INVALID_STATE_IDENTITY: invalid stateNamespace`);
  }
  const out: StateIdentity =
    input.tenantId !== undefined
      ? {
          tenantId: input.tenantId,
          conversationId: input.conversationId,
          messageId: input.messageId,
          instanceId,
          stateNamespace,
        }
      : {
          conversationId: input.conversationId,
          messageId: input.messageId,
          instanceId,
          stateNamespace,
        };
  return Object.freeze(out);
}

/**
 * Returns an unambiguous, collision-free structured isolate key covering ALL five
 * `StateIdentity` dimensions (`tenantId`, `conversationId`, `messageId`, `instanceId`,
 * `stateNamespace`). Missing `tenantId` (`undefined`) is encoded as `null` and therefore
 * never collides with a real `tenantId: "default"`.
 */
export function isolateKeyOf(identity: StateIdentity): string {
  return JSON.stringify([
    identity.tenantId === undefined ? null : identity.tenantId,
    identity.conversationId,
    identity.messageId,
    identity.instanceId,
    identity.stateNamespace,
  ]);
}

export function isSameStateIdentity(a: StateIdentity, b: StateIdentity): boolean {
  return isolateKeyOf(a) === isolateKeyOf(b);
}

export function isSameMessage(a: StateIdentity, b: StateIdentity): boolean {
  return (
    (a.tenantId === undefined ? null : a.tenantId) ===
      (b.tenantId === undefined ? null : b.tenantId) &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId
  );
}

/** Semantic state key helper anchored to declared variable name rather than call order. */
export function buildSemanticStateKey(variableName: string, disambiguator?: number): string {
  const base = `var:${variableName}`;
  return disambiguator && disambiguator > 0 ? `${base}#${disambiguator}` : base;
}

export const SCOPED_STATE_KEY_PREFIX = 'scope::';

/**
 * Instance-scoped state key combining a component instance scope path (with stable key)
 * and the hook's declared state identity. Uses JSON-encoded scopeId so user keys containing
 * `::` or `/` can never collide or spoof another instance's state slot.
 */
export function buildScopedStateKey(scopeId: string, hookKey: string): string {
  return `${SCOPED_STATE_KEY_PREFIX}${JSON.stringify(scopeId)}::${hookKey}`;
}

export function isScopedStateKey(key: string): boolean {
  return key.startsWith(SCOPED_STATE_KEY_PREFIX);
}

/** Stable component node identity anchored to blockId + component + semantic key. */
export function buildNodeIdentity(blockId: string, component: string, semanticKey: string): string {
  return `${blockId}:${component}:${semanticKey}`;
}
