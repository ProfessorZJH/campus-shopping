/**
 * Strict runtime validators for all 7 Phase 01 GenUI Protocol entities.
 * Zero DOM/Vue/QuickJS dependencies so host, worker, server, and tests share one contract.
 */

import {
  ALLOWED_COMPONENT_SET,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  FORBIDDEN_PROP_KEYS,
  PROTOCOL_LIMITS,
  type AllowedComponentName,
} from './catalog.ts';
import { isValidIdentitySegment, type StateIdentity } from './identity.ts';
import type {
  AsyncResourcePatch,
  EventDispatch,
  PatchOp,
  ProgramUpdate,
  RenderInstruction,
  RenderPatchEnvelope,
  ResponseSource,
  RuntimeError,
  RuntimeErrorCode,
  SafePropValue,
  VNode,
} from './messages.ts';
import {
  checkProtocolCompatibility,
  CURRENT_PROTOCOL_VERSION,
  RESPONSE_FORMAT_VERSION,
  type ProtocolVersion,
} from './version.ts';

export interface ValidationFailure {
  ok: false;
  code: RuntimeErrorCode;
  reason: string;
  path?: string;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

const UNSAFE_URL_RE = /^\s*(?:(?:javascript|vbscript)\s*:|data\s*:\s*text\/html\b)/i;
const UNSAFE_SVG_PAINT_RE =
  /(?:url\s*\(\s*['"]?\s*(?:https?:|data:|javascript:|vbscript:)|expression\s*\(|javascript\s*:)/i;
const RAW_EVENT_PROP_RE = /^on[A-Z]/;

export function utf8ByteLength(input: string): number {
  return new TextEncoder().encode(input).byteLength;
}

export function computeContentHash(content: string): string {
  // Deterministic 64-bit FNV-1a hex digest for idempotency & conflict detection (non-crypto)
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${content.length}`;
}

export function validateWireMessageSize(
  raw: string,
  maxBytes: number = PROTOCOL_LIMITS.maxWireBytes,
): ValidationResult<number> {
  const bytes = utf8ByteLength(raw);
  if (bytes > maxBytes) {
    return {
      ok: false,
      code: 'OVERSIZED_MESSAGE',
      reason: `Message size ${bytes} bytes exceeds hard cap of ${maxBytes} bytes`,
    };
  }
  return { ok: true, value: bytes };
}

function validateVersionField(
  rawVersion: unknown,
  path: string,
  supported: ProtocolVersion = CURRENT_PROTOCOL_VERSION,
  allowFutureMinor = false,
): ValidationResult<string> {
  if (typeof rawVersion !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_VERSION',
      reason: `Missing or non-string protocolVersion at ${path}`,
      path,
    };
  }
  const compat = checkProtocolCompatibility(rawVersion, supported, { allowFutureMinor });
  if (!compat.compatible) {
    return {
      ok: false,
      code:
        compat.level === 'invalid' ? 'INVALID_PROTOCOL_VERSION' : 'INCOMPATIBLE_PROTOCOL_VERSION',
      reason: compat.reason,
      path,
    };
  }
  return { ok: true, value: rawVersion };
}

export function validateStateIdentity(
  raw: unknown,
  path = 'identity',
): ValidationResult<StateIdentity> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid StateIdentity object at ${path}`,
      path,
    };
  }
  const rec = raw as Record<string, unknown>;
  if (!isValidIdentitySegment(rec.conversationId)) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid conversationId at ${path}.conversationId`,
      path: `${path}.conversationId`,
    };
  }
  if (!isValidIdentitySegment(rec.messageId)) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid messageId at ${path}.messageId`,
      path: `${path}.messageId`,
    };
  }
  if (!isValidIdentitySegment(rec.instanceId)) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid instanceId at ${path}.instanceId`,
      path: `${path}.instanceId`,
    };
  }
  if (rec.tenantId !== undefined && !isValidIdentitySegment(rec.tenantId)) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid tenantId at ${path}.tenantId`,
      path: `${path}.tenantId`,
    };
  }
  if (
    typeof rec.stateNamespace !== 'string' ||
    rec.stateNamespace.length === 0 ||
    rec.stateNamespace.length > 320
  ) {
    return {
      ok: false,
      code: 'INVALID_STATE_IDENTITY',
      reason: `Invalid stateNamespace at ${path}.stateNamespace`,
      path: `${path}.stateNamespace`,
    };
  }
  const out: StateIdentity =
    rec.tenantId !== undefined
      ? {
          tenantId: rec.tenantId as string,
          conversationId: rec.conversationId,
          messageId: rec.messageId,
          instanceId: rec.instanceId,
          stateNamespace: rec.stateNamespace,
        }
      : {
          conversationId: rec.conversationId,
          messageId: rec.messageId,
          instanceId: rec.instanceId,
          stateNamespace: rec.stateNamespace,
        };
  return { ok: true, value: out };
}

export function validateSafePropValue(
  value: unknown,
  path: string,
  depth = 0,
  maxStringLen: number = PROTOCOL_LIMITS.maxStringLen,
): ValidationResult<SafePropValue> {
  if (depth > 8) {
    return {
      ok: false,
      code: 'INVALID_PROP_VALUE',
      reason: `Nested prop depth exceeded at ${path}`,
      path,
    };
  }
  if (value === null || value === undefined) {
    return { ok: true, value: null };
  }
  if (typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Non-finite number at ${path}`,
        path,
      };
    }
    return { ok: true, value };
  }
  if (typeof value === 'string') {
    if (value.length > maxStringLen) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `String length ${value.length} exceeds ${maxStringLen} at ${path}`,
        path,
      };
    }
    if (UNSAFE_URL_RE.test(value)) {
      return {
        ok: false,
        code: 'FORBIDDEN_PROP',
        reason: `Unsafe protocol string rejected at ${path}`,
        path,
      };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (value.length > PROTOCOL_LIMITS.maxArrayItems) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Array length ${value.length} exceeds ${PROTOCOL_LIMITS.maxArrayItems} at ${path}`,
        path,
      };
    }
    const out: SafePropValue[] = [];
    for (let i = 0; i < value.length; i++) {
      const itemRes = validateSafePropValue(value[i], `${path}[${i}]`, depth + 1);
      if (!itemRes.ok) return itemRes;
      out.push(itemRes.value);
    }
    return { ok: true, value: out };
  }
  if (typeof value === 'object') {
    const out: Record<string, SafePropValue> = Object.create(null);
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > PROTOCOL_LIMITS.maxPropsPerNode) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Object key count ${entries.length} exceeds ${PROTOCOL_LIMITS.maxPropsPerNode} at ${path}`,
        path,
      };
    }
    for (const [k, v] of entries) {
      if (FORBIDDEN_PROP_KEYS.has(k)) {
        return {
          ok: false,
          code: 'FORBIDDEN_PROP',
          reason: `Forbidden object key "${k}" at ${path}`,
          path: `${path}.${k}`,
        };
      }
      const valRes = validateSafePropValue(v, `${path}.${k}`, depth + 1);
      if (!valRes.ok) return valRes;
      out[k] = valRes.value;
    }
    return { ok: true, value: out };
  }
  return {
    ok: false,
    code: 'INVALID_PROP_VALUE',
    reason: `Unsupported value type "${typeof value}" at ${path}`,
    path,
  };
}

export function validateRenderTree(raw: unknown): ValidationResult<VNode> {
  const counter = { nodes: 0 };

  function visit(node: unknown, depth: number, path: string): ValidationResult<VNode> {
    if (depth > PROTOCOL_LIMITS.maxDepth) {
      return {
        ok: false,
        code: 'MAX_DEPTH_EXCEEDED',
        reason: `Render tree depth exceeded ${PROTOCOL_LIMITS.maxDepth} at ${path}`,
        path,
      };
    }
    counter.nodes += 1;
    if (counter.nodes > PROTOCOL_LIMITS.maxNodes) {
      return {
        ok: false,
        code: 'MAX_NODES_EXCEEDED',
        reason: `Render tree node count exceeded ${PROTOCOL_LIMITS.maxNodes}`,
        path,
      };
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return {
        ok: false,
        code: 'UNKNOWN_COMPONENT',
        reason: `Invalid node object at ${path}`,
        path,
      };
    }
    const rec = node as Record<string, unknown>;
    const comp = rec.component;
    if (typeof comp !== 'string' || !ALLOWED_COMPONENT_SET.has(comp)) {
      return {
        ok: false,
        code: 'UNKNOWN_COMPONENT',
        reason: `Component "${String(comp)}" is not in the allowlist at ${path}`,
        path,
      };
    }
    const component = comp as AllowedComponentName;
    const id =
      typeof rec.id === 'string' && rec.id.length > 0 && rec.id.length <= 200 ? rec.id : '';
    if (!id) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Missing or invalid node id at ${path}`,
        path,
      };
    }

    const allowedProps = COMPONENT_ALLOWED_PROPS[component];
    const allowedEvents = COMPONENT_ALLOWED_EVENTS[component];
    const safeProps: Record<string, SafePropValue> = {};

    if (rec.props !== undefined) {
      if (!rec.props || typeof rec.props !== 'object' || Array.isArray(rec.props)) {
        return {
          ok: false,
          code: 'INVALID_PROP_VALUE',
          reason: `Invalid props container at ${path}`,
          path,
        };
      }
      const propEntries = Object.entries(rec.props as Record<string, unknown>);
      if (propEntries.length > PROTOCOL_LIMITS.maxPropsPerNode) {
        return {
          ok: false,
          code: 'INVALID_PROP_VALUE',
          reason: `Prop count ${propEntries.length} exceeds ${PROTOCOL_LIMITS.maxPropsPerNode} at ${path}`,
          path,
        };
      }
      for (const [k, v] of propEntries) {
        if (FORBIDDEN_PROP_KEYS.has(k) || RAW_EVENT_PROP_RE.test(k)) {
          return {
            ok: false,
            code: 'FORBIDDEN_PROP',
            reason: `Forbidden prop "${k}" on <${component}> at ${path}`,
            path: `${path}.props.${k}`,
          };
        }
        if (!allowedProps.has(k)) {
          return {
            ok: false,
            code: 'FORBIDDEN_PROP',
            reason: `Disallowed prop "${k}" on <${component}> at ${path}`,
            path: `${path}.props.${k}`,
          };
        }
        const valRes = validateSafePropValue(
          v,
          `${path}.props.${k}`,
          0,
          component === 'HtmlSandbox' && k === 'html' ? 32768 : PROTOCOL_LIMITS.maxStringLen,
        );
        if (!valRes.ok) return valRes;
        if (
          (k === 'fill' || k === 'stroke') &&
          typeof valRes.value === 'string' &&
          UNSAFE_SVG_PAINT_RE.test(valRes.value)
        ) {
          return {
            ok: false,
            code: 'FORBIDDEN_PROP',
            reason: `Unsafe SVG paint value on "${k}" at ${path}`,
            path: `${path}.props.${k}`,
          };
        }
        if (
          k === 'transform' &&
          typeof valRes.value === 'string' &&
          /url\s*\(|expression\s*\(|javascript\s*:/i.test(valRes.value)
        ) {
          return {
            ok: false,
            code: 'FORBIDDEN_PROP',
            reason: `Unsafe SVG transform on <${component}> at ${path}`,
            path: `${path}.props.${k}`,
          };
        }
        safeProps[k] = valRes.value;
      }
    }

    let safeEvents: Record<string, string> | undefined;
    if (rec.events !== undefined) {
      if (!rec.events || typeof rec.events !== 'object' || Array.isArray(rec.events)) {
        return {
          ok: false,
          code: 'INVALID_PROP_VALUE',
          reason: `Invalid events container at ${path}`,
          path,
        };
      }
      safeEvents = {};
      for (const [evtName, evtId] of Object.entries(rec.events as Record<string, unknown>)) {
        if (!allowedEvents.has(evtName)) {
          return {
            ok: false,
            code: 'FORBIDDEN_PROP',
            reason: `Event "${evtName}" is not allowed on <${component}> at ${path}`,
            path: `${path}.events.${evtName}`,
          };
        }
        if (typeof evtId !== 'string' || evtId.length === 0 || evtId.length > 240) {
          return {
            ok: false,
            code: 'UNKNOWN_EVENT_ID',
            reason: `Invalid eventId for "${evtName}" at ${path}`,
            path: `${path}.events.${evtName}`,
          };
        }
        safeEvents[evtName] = evtId;
      }
    }

    let safeChildren: VNode[] | undefined;
    if (rec.children !== undefined) {
      if (!Array.isArray(rec.children)) {
        return {
          ok: false,
          code: 'INVALID_PROP_VALUE',
          reason: `Children must be an array at ${path}`,
          path,
        };
      }
      safeChildren = [];
      for (let i = 0; i < rec.children.length; i++) {
        const childRes = visit(rec.children[i], depth + 1, `${path}.children[${i}]`);
        if (!childRes.ok) return childRes;
        safeChildren.push(childRes.value);
      }
    }

    const out: VNode = { id, component, props: safeProps };
    if (safeEvents && Object.keys(safeEvents).length > 0) out.events = safeEvents;
    if (safeChildren && safeChildren.length > 0) out.children = safeChildren;
    return { ok: true, value: out };
  }

  return visit(raw, 0, 'root');
}

export function validateResponseSource(
  raw: unknown,
  options: { allowFutureMinor?: boolean } = {},
): ValidationResult<ResponseSource> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ResponseSource must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(
    rec.protocolVersion,
    'ResponseSource.protocolVersion',
    CURRENT_PROTOCOL_VERSION,
    options.allowFutureMinor,
  );
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'ResponseSource.identity');
  if (!idRes.ok) return idRes;
  if (typeof rec.sourceId !== 'string' || rec.sourceId.length === 0 || rec.sourceId.length > 160) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'Invalid ResponseSource.sourceId',
    };
  }
  if (typeof rec.revision !== 'number' || !Number.isInteger(rec.revision) || rec.revision < 1) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ResponseSource.revision must be a positive integer',
    };
  }
  if (rec.format !== RESPONSE_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Unsupported ResponseSource.format "${String(rec.format)}"`,
    };
  }
  if (typeof rec.content !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ResponseSource.content must be a string',
    };
  }
  if (typeof rec.completed !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ResponseSource.completed must be a boolean',
    };
  }
  const sizeRes = validateWireMessageSize(rec.content, PROTOCOL_LIMITS.maxSourceBytes);
  if (!sizeRes.ok) return sizeRes;
  return { ok: true, value: rec as unknown as ResponseSource };
}

export function validateProgramUpdate(
  raw: unknown,
  options: { allowFutureMinor?: boolean } = {},
): ValidationResult<ProgramUpdate> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(
    rec.protocolVersion,
    'ProgramUpdate.protocolVersion',
    CURRENT_PROTOCOL_VERSION,
    options.allowFutureMinor,
  );
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'ProgramUpdate.identity');
  if (!idRes.ok) return idRes;
  if (
    typeof rec.programVersion !== 'number' ||
    !Number.isInteger(rec.programVersion) ||
    rec.programVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate.programVersion must be a positive integer',
    };
  }
  if (
    typeof rec.sourceRevision !== 'number' ||
    !Number.isInteger(rec.sourceRevision) ||
    rec.sourceRevision < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate.sourceRevision must be a positive integer',
    };
  }
  if (rec.format !== RESPONSE_FORMAT_VERSION) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Unsupported ProgramUpdate.format "${String(rec.format)}"`,
    };
  }
  if (typeof rec.completed !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate.completed must be a boolean',
    };
  }
  if (typeof rec.code !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate.code must be a string',
    };
  }
  const sizeRes = validateWireMessageSize(rec.code, PROTOCOL_LIMITS.maxWireBytes);
  if (!sizeRes.ok) return sizeRes;
  if (typeof rec.codeHash !== 'string' || rec.codeHash.length === 0) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'ProgramUpdate.codeHash must be a non-empty string',
    };
  }
  const expectedHash = computeContentHash(rec.code);
  if (rec.codeHash !== expectedHash) {
    return {
      ok: false,
      code: 'VERSION_CONTENT_CONFLICT',
      reason: 'ProgramUpdate.codeHash does not match code payload',
    };
  }
  return { ok: true, value: rec as unknown as ProgramUpdate };
}

export function validateEventDispatch(
  raw: unknown,
  options: { allowFutureMinor?: boolean } = {},
): ValidationResult<EventDispatch> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'EventDispatch must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(
    rec.protocolVersion,
    'EventDispatch.protocolVersion',
    CURRENT_PROTOCOL_VERSION,
    options.allowFutureMinor,
  );
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'EventDispatch.identity');
  if (!idRes.ok) return idRes;
  if (
    typeof rec.programVersion !== 'number' ||
    !Number.isInteger(rec.programVersion) ||
    rec.programVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'EventDispatch.programVersion must be a positive integer',
    };
  }
  if (typeof rec.eventId !== 'string' || rec.eventId.length === 0 || rec.eventId.length > 240) {
    return {
      ok: false,
      code: 'UNKNOWN_EVENT_ID',
      reason: 'EventDispatch.eventId must be a valid non-empty string',
    };
  }
  if (
    typeof rec.eventSequence !== 'number' ||
    !Number.isInteger(rec.eventSequence) ||
    rec.eventSequence < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'EventDispatch.eventSequence must be a positive integer',
    };
  }
  if (typeof rec.dispatchedAt !== 'number' || !Number.isFinite(rec.dispatchedAt)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'EventDispatch.dispatchedAt must be a finite number',
    };
  }
  let safePayload: SafePropValue | undefined;
  if (rec.payload !== undefined) {
    const payloadRes = validateSafePropValue(rec.payload, 'EventDispatch.payload', 0);
    if (!payloadRes.ok) return payloadRes;
    safePayload = payloadRes.value;
  }
  return {
    ok: true,
    value: {
      protocolVersion: verRes.value as EventDispatch['protocolVersion'],
      identity: idRes.value,
      programVersion: rec.programVersion,
      eventId: rec.eventId,
      eventSequence: rec.eventSequence,
      dispatchedAt: rec.dispatchedAt,
      ...(safePayload !== undefined ? { payload: safePayload } : {}),
    },
  };
}

export function validateRenderInstruction(
  raw: unknown,
  options: { allowFutureMinor?: boolean } = {},
): ValidationResult<RenderInstruction> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderInstruction must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(
    rec.protocolVersion,
    'RenderInstruction.protocolVersion',
    CURRENT_PROTOCOL_VERSION,
    options.allowFutureMinor,
  );
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'RenderInstruction.identity');
  if (!idRes.ok) return idRes;
  if (
    typeof rec.programVersion !== 'number' ||
    !Number.isInteger(rec.programVersion) ||
    rec.programVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderInstruction.programVersion must be a positive integer',
    };
  }
  if (
    typeof rec.renderSequence !== 'number' ||
    !Number.isInteger(rec.renderSequence) ||
    rec.renderSequence < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderInstruction.renderSequence must be a positive integer',
    };
  }
  const treeRes = validateRenderTree(rec.tree);
  if (!treeRes.ok) return treeRes;
  if (
    !Array.isArray(rec.activeEventIds) ||
    !rec.activeEventIds.every((x) => typeof x === 'string')
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderInstruction.activeEventIds must be a string array',
    };
  }
  if (rec.activeEventIds.length > PROTOCOL_LIMITS.maxEventsPerMessage) {
    return {
      ok: false,
      code: 'INVALID_PROP_VALUE',
      reason: `activeEventIds count ${rec.activeEventIds.length} exceeds cap ${PROTOCOL_LIMITS.maxEventsPerMessage}`,
    };
  }
  if (!Array.isArray(rec.patches)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderInstruction.patches must be an array',
    };
  }
  return {
    ok: true,
    value: {
      ...(rec as unknown as RenderInstruction),
      identity: idRes.value,
      tree: treeRes.value,
    },
  };
}

const VALID_PATCH_OPS = new Set([
  'REPLACE_ROOT',
  'UPDATE_PROPS',
  'REPLACE_NODE',
  'INSERT_CHILD',
  'REMOVE_CHILD',
  'REORDER_CHILDREN',
]);

export function validatePatchOp(raw: unknown, path = 'patch'): ValidationResult<PatchOp> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `PatchOp must be an object at ${path}`,
      path,
    };
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.op !== 'string' || !VALID_PATCH_OPS.has(rec.op)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Unsupported PatchOp "${String(rec.op)}" at ${path}`,
      path,
    };
  }
  return { ok: true, value: rec as unknown as PatchOp };
}

export function validateRenderPatchEnvelope(
  raw: unknown,
  options: { allowFutureMinor?: boolean } = {},
): ValidationResult<RenderPatchEnvelope> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(
    rec.protocolVersion,
    'RenderPatchEnvelope.protocolVersion',
    CURRENT_PROTOCOL_VERSION,
    options.allowFutureMinor,
  );
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'RenderPatchEnvelope.identity');
  if (!idRes.ok) return idRes;
  if (rec.kind !== 'snapshot' && rec.kind !== 'patch') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.kind must be snapshot or patch',
    };
  }
  if (
    typeof rec.programVersion !== 'number' ||
    !Number.isInteger(rec.programVersion) ||
    rec.programVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.programVersion must be a positive integer',
    };
  }
  if (
    typeof rec.renderSequence !== 'number' ||
    !Number.isInteger(rec.renderSequence) ||
    rec.renderSequence < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.renderSequence must be a positive integer',
    };
  }
  if (
    typeof rec.baseRenderSequence !== 'number' ||
    !Number.isInteger(rec.baseRenderSequence) ||
    rec.baseRenderSequence < 0
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.baseRenderSequence must be a non-negative integer',
    };
  }
  if (typeof rec.treeHash !== 'string' || rec.treeHash.length === 0) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.treeHash must be a non-empty string',
    };
  }
  if (rec.kind === 'snapshot') {
    const treeRes = validateRenderTree(rec.tree);
    if (!treeRes.ok) return treeRes;
  } else if (rec.tree !== undefined) {
    const treeRes = validateRenderTree(rec.tree);
    if (!treeRes.ok) return treeRes;
  }
  if (
    !Array.isArray(rec.activeEventIds) ||
    !rec.activeEventIds.every((x) => typeof x === 'string')
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.activeEventIds must be a string array',
    };
  }
  if (rec.activeEventIds.length > PROTOCOL_LIMITS.maxEventsPerMessage) {
    return {
      ok: false,
      code: 'INVALID_PROP_VALUE',
      reason: `activeEventIds count ${rec.activeEventIds.length} exceeds cap ${PROTOCOL_LIMITS.maxEventsPerMessage}`,
    };
  }
  if (!Array.isArray(rec.patches)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RenderPatchEnvelope.patches must be an array',
    };
  }
  for (let i = 0; i < rec.patches.length; i++) {
    const pRes = validatePatchOp(rec.patches[i], `RenderPatchEnvelope.patches[${i}]`);
    if (!pRes.ok) return pRes;
  }
  return {
    ok: true,
    value: {
      ...(rec as unknown as RenderPatchEnvelope),
      identity: idRes.value,
    },
  };
}

export function validateAsyncResourcePatch(raw: unknown): ValidationResult<AsyncResourcePatch> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'AsyncResourcePatch must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(rec.protocolVersion, 'AsyncResourcePatch.protocolVersion');
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'AsyncResourcePatch.identity');
  if (!idRes.ok) return idRes;
  if (
    typeof rec.resourceId !== 'string' ||
    rec.resourceId.length === 0 ||
    rec.resourceId.length > 160
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'Invalid AsyncResourcePatch.resourceId',
    };
  }
  if (
    typeof rec.resourceVersion !== 'number' ||
    !Number.isInteger(rec.resourceVersion) ||
    rec.resourceVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'AsyncResourcePatch.resourceVersion must be a positive integer',
    };
  }
  if (rec.status !== 'loading' && rec.status !== 'ready' && rec.status !== 'error') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'Invalid AsyncResourcePatch.status',
    };
  }
  if (rec.data !== undefined) {
    const dataRes = validateSafePropValue(rec.data, 'AsyncResourcePatch.data', 0);
    if (!dataRes.ok) return dataRes;
  }
  return { ok: true, value: rec as unknown as AsyncResourcePatch };
}

export function validateRuntimeError(raw: unknown): ValidationResult<RuntimeError> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError must be an object',
    };
  }
  const rec = raw as Record<string, unknown>;
  const verRes = validateVersionField(rec.protocolVersion, 'RuntimeError.protocolVersion');
  if (!verRes.ok) return verRes;
  const idRes = validateStateIdentity(rec.identity, 'RuntimeError.identity');
  if (!idRes.ok) return idRes;
  if (typeof rec.errorCode !== 'string' || rec.errorCode.length === 0) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError.errorCode must be a non-empty string',
    };
  }
  if (typeof rec.message !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError.message must be a string',
    };
  }
  if (typeof rec.preservedLastValid !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError.preservedLastValid must be a boolean',
    };
  }
  if (typeof rec.retryable !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError.retryable must be a boolean',
    };
  }
  if (typeof rec.timestamp !== 'string' || Number.isNaN(Date.parse(rec.timestamp))) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: 'RuntimeError.timestamp must be a valid ISO timestamp',
    };
  }
  return { ok: true, value: rec as unknown as RuntimeError };
}
