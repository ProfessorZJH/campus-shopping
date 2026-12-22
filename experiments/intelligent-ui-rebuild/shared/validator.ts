import {
  ALLOWED_COMPONENT_SET,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  FORBIDDEN_PROP_KEYS,
  LIMITS,
  PROTOCOL_VERSION,
  type AllowedComponentName,
  type AsyncResourcePatch,
  type EventDispatch,
  type ProgramUpdate,
  type SafePropValue,
  type SecurityErrorCode,
  type VNode,
} from './protocol.ts';

export interface ValidationFailure {
  ok: false;
  code: SecurityErrorCode;
  reason: string;
  path?: string;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

const UNSAFE_URL_RE = /^\s*(?:(?:javascript|vbscript)\s*:|data\s*:\s*text\/html\b)/i;
const RAW_EVENT_PROP_RE = /^on[A-Z]/;

export function utf8ByteLength(input: string): number {
  return new TextEncoder().encode(input).byteLength;
}

export function validateWireMessageSize(raw: string, maxBytes: number = LIMITS.maxWireBytes): ValidationResult<number> {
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

function validateSafePropValue(
  value: unknown,
  path: string,
  depth: number,
): ValidationResult<SafePropValue> {
  if (depth > 8) {
    return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Nested prop depth exceeded at ${path}`, path };
  }
  if (value === null || value === undefined) {
    return { ok: true, value: null };
  }
  if (typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Non-finite number at ${path}`, path };
    }
    return { ok: true, value };
  }
  if (typeof value === 'string') {
    if (value.length > LIMITS.maxStringLen) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `String length ${value.length} exceeds ${LIMITS.maxStringLen} at ${path}`,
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
    if (value.length > LIMITS.maxArrayItems) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Array length ${value.length} exceeds ${LIMITS.maxArrayItems} at ${path}`,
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
    if (entries.length > LIMITS.maxPropsPerNode) {
      return {
        ok: false,
        code: 'INVALID_PROP_VALUE',
        reason: `Object key count ${entries.length} exceeds ${LIMITS.maxPropsPerNode} at ${path}`,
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
    if (depth > LIMITS.maxDepth) {
      return {
        ok: false,
        code: 'MAX_DEPTH_EXCEEDED',
        reason: `Render tree depth exceeded ${LIMITS.maxDepth} at ${path}`,
        path,
      };
    }
    counter.nodes += 1;
    if (counter.nodes > LIMITS.maxNodes) {
      return {
        ok: false,
        code: 'MAX_NODES_EXCEEDED',
        reason: `Render tree node count exceeded ${LIMITS.maxNodes}`,
        path,
      };
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      return { ok: false, code: 'UNKNOWN_COMPONENT', reason: `Invalid node object at ${path}`, path };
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
    const id = typeof rec.id === 'string' && rec.id.length > 0 && rec.id.length <= 160 ? rec.id : '';
    if (!id) {
      return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Missing or invalid node id at ${path}`, path };
    }

    const allowedProps = COMPONENT_ALLOWED_PROPS[component];
    const allowedEvents = COMPONENT_ALLOWED_EVENTS[component];
    const safeProps: Record<string, SafePropValue> = {};

    if (rec.props !== undefined) {
      if (!rec.props || typeof rec.props !== 'object' || Array.isArray(rec.props)) {
        return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Invalid props container at ${path}`, path };
      }
      const propEntries = Object.entries(rec.props as Record<string, unknown>);
      if (propEntries.length > LIMITS.maxPropsPerNode) {
        return {
          ok: false,
          code: 'INVALID_PROP_VALUE',
          reason: `Prop count ${propEntries.length} exceeds ${LIMITS.maxPropsPerNode} at ${path}`,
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
        const valRes = validateSafePropValue(v, `${path}.props.${k}`, 0);
        if (!valRes.ok) return valRes;
        safeProps[k] = valRes.value;
      }
    }

    let safeEvents: Record<string, string> | undefined;
    if (rec.events !== undefined) {
      if (!rec.events || typeof rec.events !== 'object' || Array.isArray(rec.events)) {
        return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Invalid events container at ${path}`, path };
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
        if (typeof evtId !== 'string' || evtId.length === 0 || evtId.length > 200) {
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
        return { ok: false, code: 'INVALID_PROP_VALUE', reason: `Children must be an array at ${path}`, path };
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

const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function computeContentHash(content: string): string {
  // Deterministic 64-bit FNV-1a hex digest (runtime-agnostic across Node and Web Worker)
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${content.length}`;
}

export function validateMessageId(messageId: unknown): ValidationResult<string> {
  if (typeof messageId !== 'string' || !MESSAGE_ID_RE.test(messageId)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Invalid messageId "${String(messageId)}": must match ${MESSAGE_ID_RE.source}`,
    };
  }
  return { ok: true, value: messageId };
}

export function validateProgramUpdateEnvelope(update: unknown): ValidationResult<ProgramUpdate> {
  if (!update || typeof update !== 'object') {
    return { ok: false, code: 'INVALID_PROTOCOL_ENVELOPE', reason: 'ProgramUpdate must be an object' };
  }
  const rec = update as Partial<ProgramUpdate>;
  if (rec.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Unsupported protocolVersion "${String(rec.protocolVersion)}"; expected "${PROTOCOL_VERSION}"`,
    };
  }
  const msgCheck = validateMessageId(rec.messageId);
  if (!msgCheck.ok) return msgCheck;
  if (
    typeof rec.programVersion !== 'number' ||
    !Number.isInteger(rec.programVersion) ||
    rec.programVersion < 1
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `programVersion must be a positive integer >= 1; got ${String(rec.programVersion)}`,
    };
  }
  if (typeof rec.code !== 'string') {
    return { ok: false, code: 'INVALID_PROTOCOL_ENVELOPE', reason: 'ProgramUpdate.code must be a string' };
  }
  return { ok: true, value: update as ProgramUpdate };
}

export function validateAsyncResourcePatchEnvelope(
  patch: unknown,
): ValidationResult<AsyncResourcePatch & { resourceVersion: number }> {
  if (!patch || typeof patch !== 'object') {
    return { ok: false, code: 'INVALID_PROTOCOL_ENVELOPE', reason: 'AsyncResourcePatch must be an object' };
  }
  const rec = patch as Partial<AsyncResourcePatch>;
  if (rec.protocolVersion !== undefined && rec.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Unsupported protocolVersion "${String(rec.protocolVersion)}"`,
    };
  }
  const msgCheck = validateMessageId(rec.messageId);
  if (!msgCheck.ok) return msgCheck;
  if (typeof rec.resourceId !== 'string' || !MESSAGE_ID_RE.test(rec.resourceId)) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Invalid resourceId "${String(rec.resourceId)}"`,
    };
  }
  const resourceVersion = rec.resourceVersion ?? 1;
  if (!Number.isInteger(resourceVersion) || resourceVersion < 1) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `resourceVersion must be a positive integer >= 1; got ${String(rec.resourceVersion)}`,
    };
  }
  if (
    rec.minProgramVersion !== undefined &&
    (!Number.isInteger(rec.minProgramVersion) || rec.minProgramVersion < 1)
  ) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `minProgramVersion must be a positive integer >= 1; got ${String(rec.minProgramVersion)}`,
    };
  }
  if (rec.status !== 'loading' && rec.status !== 'ready' && rec.status !== 'error') {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Invalid async resource status "${String(rec.status)}"`,
    };
  }
  if (rec.data !== undefined) {
    const dataCheck = validateSafePropValue(rec.data, 'asyncResource.data', 0);
    if (!dataCheck.ok) return dataCheck;
  }
  return { ok: true, value: { ...(rec as AsyncResourcePatch), resourceVersion } };
}

export function validateEventDispatch(
  dispatch: EventDispatch,
  activeProgramVersion: number,
  activeEventIds: ReadonlySet<string>,
): ValidationResult<EventDispatch> {
  if (!dispatch || typeof dispatch !== 'object') {
    return { ok: false, code: 'INVALID_PROTOCOL_ENVELOPE', reason: 'EventDispatch must be an object' };
  }
  const msgCheck = validateMessageId(dispatch.messageId);
  if (!msgCheck.ok) return msgCheck;
  if (!Number.isInteger(dispatch.programVersion) || dispatch.programVersion < 1) {
    return {
      ok: false,
      code: 'INVALID_PROTOCOL_ENVELOPE',
      reason: `Event programVersion must be a positive integer; got ${String(dispatch.programVersion)}`,
    };
  }
  if (typeof dispatch.eventId !== 'string' || dispatch.eventId.length === 0) {
    return { ok: false, code: 'UNKNOWN_EVENT_ID', reason: 'Empty or non-string eventId' };
  }
  if (dispatch.programVersion !== activeProgramVersion) {
    return {
      ok: false,
      code: 'REVOKED_EVENT_VERSION',
      reason: `Event belongs to revoked programVersion ${dispatch.programVersion}; active version is ${activeProgramVersion}`,
    };
  }
  if (!activeEventIds.has(dispatch.eventId)) {
    return {
      ok: false,
      code: 'UNKNOWN_EVENT_ID',
      reason: `Event ID "${dispatch.eventId}" is not registered in active programVersion ${activeProgramVersion}`,
    };
  }
  if (dispatch.payload !== undefined) {
    const payloadRes = validateSafePropValue(dispatch.payload, 'event.payload', 0);
    if (!payloadRes.ok) return payloadRes;
  }
  return { ok: true, value: dispatch };
}
