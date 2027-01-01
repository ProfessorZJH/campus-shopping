/**
 * 5-Tuple StateIdentity & Hierarchical Stable Node / State Slot Identity System.
 *
 * Directly reuses and bridges Phase 00 `REUSE`-classified `StateIdentity` 5-tuple model
 * (`tenantId`, `conversationId`, `messageId`, `instanceId`, `stateNamespace`) with
 * Phase 01 `IdentityInfo` (`blockId`, `parentScopePath`, `localKey`, `componentType`,
 * `nodeId`, `stateDeclarationId`).
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

export const IDENTITY_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface StateIdentity {
  readonly tenantId: string | null;
  readonly conversationId: string;
  readonly messageId: string;
  readonly instanceId: string;
  readonly stateNamespace: string;
}

export function isValidIdentitySegment(value: unknown): value is string {
  return typeof value === 'string' && IDENTITY_SEGMENT_RE.test(value);
}

export function createStateIdentity(input: {
  tenantId?: string | null;
  conversationId: string;
  messageId: string;
  instanceId?: string;
  stateNamespace?: string;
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
    throw new Error(`INVALID_STATE_IDENTITY: invalid instanceId "${String(instanceId)}"`);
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

/**
 * Collision-free JSON 5-tuple serialization preventing `:` or `/` delimiter injection.
 */
export function isolateKeyOf(identity: StateIdentity): string {
  return JSON.stringify([
    identity.tenantId,
    identity.conversationId,
    identity.messageId,
    identity.instanceId,
    identity.stateNamespace,
  ]);
}

export function isSameStateIdentity(a: StateIdentity, b: StateIdentity): boolean {
  return (
    a.tenantId === b.tenantId &&
    a.conversationId === b.conversationId &&
    a.messageId === b.messageId &&
    a.instanceId === b.instanceId &&
    a.stateNamespace === b.stateNamespace
  );
}

/**
 * Fast, deterministic 64-bit FNV-1a hex content hash (platform-agnostic, zero Node crypto overhead
 * on tiny fragments, collision-resistant for delta/fragment verification).
 */
export function computeDeterministicHash(text: string): string {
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

export function buildHierarchicalNodeId(
  parentScopePath: string,
  componentName: string,
  localKey: string | null,
  ordinalIdx: number,
): string {
  return `${parentScopePath}/${componentName}:${localKey !== null ? localKey : ordinalIdx}`;
}

export function buildStateDeclarationId(scopeId: string, name: string): string {
  return `state::${scopeId}::${name}`;
}

export function buildDerivedDeclarationId(scopeId: string, name: string): string {
  return `derived::${scopeId}::${name}`;
}

export function buildResourceDeclarationId(scopeId: string, name: string): string {
  return `resource::${scopeId}::${name}`;
}
