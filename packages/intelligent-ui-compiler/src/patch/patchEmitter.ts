/**
 * Monotonic BlockPatchEnvelope v1.0 Builder & Diagnostic Delta Tracker.
 *
 * Guarantees:
 * - Strict sequence monotonicity (`1, 2, 3, ...`) and causal `baseRevision -> revision` chaining.
 * - Deterministic `envelopeHash` computed over envelope header, operations, programDelta,
 *   diagnosticsDelta, and resourcePrefetchDelta.
 * - Emits ONLY newly added/updated operations, fragments, diagnostics, and resource prefetches;
 *   never retransmits historical committed AST subtrees or historical JS fragments.
 */

import os from 'node:os';
import { computeDeterministicHash, type StateIdentity } from '../identity/stateIdentity.js';
import type { AttributeNode, Diagnostic, SourceSpan, StreamTermination } from '../types/ast.js';
import {
  PATCH_PROTOCOL_VERSION,
  type BlockPatchEnvelope,
  type DiagnosticsDelta,
  type IndexedDiagnostic,
  type NodeDiagnosticBinding,
  type PatchOperation,
  type ProgramDelta,
  type ResourcePrefetchDeltaEntry,
} from '../types/patch.js';
import type {
  ComponentInstruction,
  DerivedDeclarationDescriptor,
  EventFunctionDescriptor,
  ProgramDependency,
  ProgramFragment,
  ResourceTargetBindingDelta,
  RuntimePropValidationRequirement,
  SourceMapping,
  StateDeclarationDescriptor,
} from '../types/program.js';
import type { SerializedEnvelope } from '../types/session.js';

const EMPTY_READONLY_ARR: readonly never[] = Object.freeze([]);
const EMPTY_DIAG_JSON = '{"added":[],"retiredIds":[],"nodeBindings":[]}';
const EMPTY_PROG_JSON =
  '{"commitFragments":[],"retireFragmentIds":[],"stateDeclarations":[],"derivedDeclarations":[],"eventDescriptors":[],"componentInstructions":[],"dependencies":[],"runtimeValidations":[],"sourceMappings":[]}';
const PROG_JSON_HEAD =
  '{"commitFragments":[],"retireFragmentIds":[],"stateDeclarations":[],"derivedDeclarations":[],"eventDescriptors":[],"componentInstructions":';
const PROG_JSON_MID = ',"dependencies":[],"runtimeValidations":[],"sourceMappings":';
const STREAMING_TERM_OBJ: Readonly<{ state: StreamTermination; isFinal: boolean }> = Object.freeze({
  state: 'STREAMING',
  isFinal: false,
});
const STREAMING_TERM_JSON = '{"state":"STREAMING","isFinal":false}';

const FNV_REG = new Int32Array(3);
const HEX_BYTE: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, '0'),
);
const IS_LITTLE_ENDIAN = os.endianness() === 'LE';

interface InternalFastWriteBuffer extends Buffer {
  latin1Write(str: string, offset: number, length: number): number;
  ucs2Write(str: string, offset: number, length: number): number;
  latin1Slice(start: number, end: number): string;
  ucs2Slice(start: number, end: number): string;
}

let arenaBuf = Buffer.allocUnsafe(1024 * 1024) as InternalFastWriteBuffer;
let arenaU16 = new Uint16Array(
  arenaBuf.buffer,
  arenaBuf.byteOffset,
  arenaBuf.byteLength >>> 1,
);
let arenaLatin1Buf = Buffer.allocUnsafe(512 * 1024) as InternalFastWriteBuffer;

function ensureArenaU16(minCodeUnits: number): void {
  if (minCodeUnits <= arenaU16.length) return;
  const nextUnits = Math.max(minCodeUnits + 65536, arenaU16.length * 2);
  const nextBuf = Buffer.allocUnsafe(nextUnits << 1) as InternalFastWriteBuffer;
  const nextU16 = new Uint16Array(nextBuf.buffer, nextBuf.byteOffset, nextUnits);
  nextU16.set(arenaU16, 0);
  arenaBuf = nextBuf;
  arenaU16 = nextU16;
}

function u16Const(ascii: string): Uint16Array {
  const out = new Uint16Array(ascii.length);
  for (let i = 0; i < ascii.length; i += 1) {
    out[i] = ascii.charCodeAt(i);
  }
  return out;
}

const K_EMPTY_ARR = u16Const('[]');
const K_NULL = u16Const('null');
const K_TRUE = u16Const('true');
const K_FALSE = u16Const('false');
const K_EMPTY_DIAG = u16Const(EMPTY_DIAG_JSON);
const K_EMPTY_PROG = u16Const(EMPTY_PROG_JSON);
const K_PROG_HEAD = u16Const(PROG_JSON_HEAD);
const K_PROG_MID = u16Const(PROG_JSON_MID);
const K_STREAMING_TERM = u16Const(STREAMING_TERM_JSON);

const K_WIRE_BASE_REV = u16Const(',"baseRevision":');
const K_WIRE_REV = u16Const(',"revision":');
const K_WIRE_OPS = u16Const(',"operations":');
const K_WIRE_PROG = u16Const(',"programDelta":');
const K_WIRE_DIAG = u16Const(',"diagnosticsDelta":');
const K_WIRE_RES = u16Const(',"resourcePrefetchDelta":');
const K_WIRE_TERM = u16Const(',"termination":');
const K_WIRE_HASH = u16Const(',"envelopeHash":"');
const K_WIRE_MREF_0 = u16Const('","metricsReference":{"sequence":');
const K_WIRE_MREF_1 = u16Const(',"inputBytesTotal":');
const K_WIRE_MREF_2 = u16Const(',"deltaInputBytes":');
const K_WIRE_MREF_3 = u16Const(',"operationCount":');
const K_WIRE_MREF_4 = u16Const(',"patchComputeMs":');
const K_WIRE_END = u16Const('}}');

const K_SPAN_0 = u16Const('{"startByte":');
const K_SPAN_1 = u16Const(',"endByte":');
const K_SPAN_2 = u16Const(',"startLine":');
const K_SPAN_3 = u16Const(',"startColumn":');
const K_SPAN_4 = u16Const(',"endLine":');
const K_SPAN_5 = u16Const(',"endColumn":');

const K_SM_0 = u16Const('{"targetId":');
const K_SM_1 = u16Const(',"targetKind":"');
const K_SM_2 = u16Const('","sourceSpan":');
const K_SM_3 = u16Const(',"openingTagSpan":');

const K_CI_0 = u16Const('{"nodeId":');
const K_CI_1 = u16Const(',"blockId":');
const K_CI_2 = u16Const(',"scopeId":"');
const K_CI_3 = u16Const('","parentNodeId":');
const K_CI_4 = u16Const(',"ordinalIndex":');
const K_CI_5 = u16Const(',"instructionKind":"');
const K_CI_6 = u16Const('","componentType":');
const K_CI_7 = u16Const(',"localKey":');
const K_CI_8 = u16Const(',"props":');
const K_CI_9 = u16Const(',"events":[],"childNodeIds":');
const K_CI_10 = u16Const(',"syntheticAutoClosed":');
const K_CI_11 = u16Const(',"completionStatus":"');
const K_CI_12 = u16Const('","executionEligibility":"');
const K_CI_13 = u16Const('","sourceSpan":');

const K_PROP_STATIC_0 = u16Const('{"kind":"static_literal","propName":');
const K_PROP_STATIC_1 = u16Const(',"value":');
const K_PROP_STATIC_2 = u16Const(',"staticTypeStatus":"');

const K_ATTR_0 = u16Const('{"type":"Attribute","name":');
const K_ATTR_1 = u16Const(',"valueKind":"');
const K_ATTR_LIT = u16Const(',"literalValue":');
const K_ATTR_STS = u16Const(',"staticTypeStatus":"');
const K_ATTR_2 = u16Const(',"sourceSpan":');
const K_ATTR_3 = u16Const(',"completionStatus":"');
const K_ATTR_4 = u16Const('","executionEligibility":"');
const K_ATTR_5 = u16Const('","synthetic":');
const K_ATTR_6 = u16Const(',"scope":{"scopeKind":"');
const K_ATTR_7 = u16Const('","scopeId":"');
const K_ATTR_8 = u16Const('","parentScopeId":"');
const K_ATTR_9 = u16Const('"},"identity":{"nodeId":');
const K_ATTR_10 = u16Const(',"blockId":');
const K_ATTR_11 = u16Const(',"parentScopePath":');
const K_ATTR_12 = u16Const(',"localKey":');
const K_ATTR_13 = u16Const(',"componentType":');
const K_ATTR_14 = u16Const(',"stateDeclarationId":');
const K_ATTR_15 = u16Const('},"diagnosticRefs":[]}');

const K_OP_INS_0 = u16Const('{"op":"INSERT_NODE","node":{"nodeId":');
const K_OP_NT_TEXT = u16Const(',"nodeType":"Text","parentNodeId":');
const K_OP_NT_ELEM = u16Const(',"nodeType":"JSXElement","parentNodeId":');
const K_OP_IDX = u16Const(',"index":');
const K_OP_BID = u16Const(',"blockId":');
const K_OP_SK = u16Const(',"scopeKind":"');
const K_OP_SID = u16Const('","scopeId":"');
const K_OP_PSID = u16Const('","parentScopeId":');
const K_OP_PSP = u16Const(',"parentScopePath":');
const K_OP_LK = u16Const(',"localKey":');
const K_OP_TEXT_MID = u16Const(',"componentName":null,"synthetic":');
const K_OP_CN = u16Const(',"componentName":"');
const K_OP_SC = u16Const('","selfClosing":');
const K_OP_SYN = u16Const(',"synthetic":');
const K_OP_SAC = u16Const(',"syntheticAutoClosed":');
const K_OP_CS = u16Const(',"completionStatus":"');
const K_OP_EE = u16Const('","executionEligibility":"');
const K_OP_SS = u16Const('","sourceSpan":');
const K_OP_INIT_TEXT = u16Const(',"initialText":');
const K_OP_ATTRS = u16Const(',"attributes":');
const K_OP_EVENTS_END = u16Const(',"events":[]}}');

const K_OP_APP_0 = u16Const('{"op":"APPEND_TEXT","nodeId":');
const K_OP_APP_1 = u16Const(',"deltaText":');
const K_OP_APP_2 = u16Const(',"sourceSpan":');

const K_OP_CC_0 = u16Const('{"op":"CONFIRM_CLOSE","nodeId":');
const K_OP_CC_SC = u16Const(',"selfClosing":');
const K_OP_CC_CS = u16Const(',"completionStatus":"');

const K_OP_UCB_0 = u16Const('{"op":"UPDATE_COMMIT_BOUNDARY","totalBytes":');
const K_OP_UCB_1 = u16Const(',"hasBom":');
const K_OP_UCB_2 = u16Const(',"lineEndingStyle":"');
const K_OP_UCB_3 = u16Const('","documentSpan":');
const K_OP_UCB_4 = u16Const(',"documentCompletionStatus":"');
const K_OP_UCB_5 = u16Const('","documentExecutionEligibility":"');
const K_OP_UCB_6 = u16Const('","newlyDeclaredDocumentSymbols":[],"committedByteOffset":');
const K_OP_UCB_7 = u16Const(',"newlyCommittedNodeIds":[],"pendingTailStartByte":');
const K_OP_UCB_8 = u16Const(',"pendingTailKind":"');

const K_OP_SC_0 = u16Const('{"op":"STREAM_COMPLETE","reason":"EOF_NORMAL","totalBytes":');
const K_OP_SC_1 = u16Const(',"finalDocumentStatus":"');
const K_OP_SC_2 = u16Const('","finalExecutionEligibility":"');

const ENUM_U16_MAP = new Map<string, Uint16Array>(
  [
    'COMMITTED',
    'PREVIEWABLE',
    'PENDING',
    'RECOVERABLE',
    'REJECTED',
    'ELIGIBLE',
    'ELIGIBLE_STATIC_ONLY',
    'NOT_APPLICABLE',
    'DEFERRED_INCOMPLETE',
    'BLOCKED_INVALID',
    'STATIC_VALID',
    'STATIC_INVALID',
    'element',
    'text',
    'fragment',
    'markdown',
    'error',
    'component',
    'jsx_local',
    'document',
    'block',
    'string',
    'boolean_shorthand',
    'jsx_0',
    'doc',
    'Stack',
    'Card',
    'Text',
    'Button',
    'Badge',
    'Slider',
    'LF',
    'CRLF',
    'NONE',
    'JSX_UNCLOSED_ELEMENT',
    'JSX_TEXT_OPEN',
  ].map((tok) => [tok, u16Const(tok)]),
);

function writeConst(pos: number, c: Uint16Array): number {
  arenaU16.set(c, pos);
  return pos + c.length;
}

function writeBool(pos: number, b: boolean): number {
  const c = b ? K_TRUE : K_FALSE;
  arenaU16.set(c, pos);
  return pos + c.length;
}

function writeEnumOrRawStr(pos: number, s: string): number {
  const cached = ENUM_U16_MAP.get(s);
  if (cached !== undefined) {
    arenaU16.set(cached, pos);
    return pos + cached.length;
  }
  return writeRawUnescapedStr(pos, s);
}

function writeRawUnescapedStr(pos: number, s: string): number {
  const len = s.length;
  if (len === 0) return pos;
  ensureArenaU16(pos + len + 64);
  if (IS_LITTLE_ENDIAN && len >= 48) {
    arenaBuf.ucs2Write(s, pos << 1, len << 1);
    return pos + len;
  }
  const u16 = arenaU16;
  for (let i = 0; i < len; i += 1) {
    u16[pos + i] = s.charCodeAt(i);
  }
  return pos + len;
}

function writeNonNegInt(pos: number, n: number): number {
  if ((n | 0) !== n || n < 0) {
    return writeRawUnescapedStr(pos, String(n));
  }
  const u16 = arenaU16;
  if (n < 10) {
    u16[pos] = 48 + n;
    return pos + 1;
  }
  if (n < 100) {
    const d1 = (n / 10) | 0;
    u16[pos] = 48 + d1;
    u16[pos + 1] = 48 + (n - d1 * 10);
    return pos + 2;
  }
  if (n < 1000) {
    const d2 = (n / 100) | 0;
    const rem = n - d2 * 100;
    const d1 = (rem / 10) | 0;
    u16[pos] = 48 + d2;
    u16[pos + 1] = 48 + d1;
    u16[pos + 2] = 48 + (rem - d1 * 10);
    return pos + 3;
  }
  let tmp = n;
  let digits = 0;
  while (tmp > 0) {
    tmp = (tmp / 10) | 0;
    digits += 1;
  }
  const end = pos + digits;
  let cur = end;
  tmp = n;
  while (tmp > 0) {
    const q = (tmp / 10) | 0;
    cur -= 1;
    u16[cur] = 48 + (tmp - q * 10);
    tmp = q;
  }
  return end;
}

function writeQuotedJsonStr(pos: number, s: string): number {
  const len = s.length;
  ensureArenaU16(pos + len + 64);
  const quoteStart = pos;
  let cur = pos;
  arenaU16[cur++] = 34; // "
  if (IS_LITTLE_ENDIAN && len >= 48) {
    arenaBuf.ucs2Write(s, cur << 1, len << 1);
    const u16 = arenaU16;
    for (let i = 0; i < len; i += 1) {
      const c = u16[cur + i];
      if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
        return writeRawUnescapedStr(quoteStart, JSON.stringify(s));
      }
    }
    cur += len;
    u16[cur++] = 34;
    return cur;
  }
  const u16 = arenaU16;
  for (let i = 0; i < len; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 34 || c === 92 || (c >= 0xd800 && c <= 0xdfff)) {
      return writeRawUnescapedStr(quoteStart, JSON.stringify(s));
    }
    u16[cur++] = c;
  }
  u16[cur++] = 34;
  return cur;
}

function writeNullableQuotedStr(pos: number, s: string | null): number {
  if (s === null) return writeConst(pos, K_NULL);
  return writeQuotedJsonStr(pos, s);
}

function writeKnownSafeNullableStr(pos: number, s: string | null): number {
  if (s === null) return writeConst(pos, K_NULL);
  ensureArenaU16(pos + s.length + 16);
  arenaU16[pos++] = 34;
  pos = writeEnumOrRawStr(pos, s);
  arenaU16[pos++] = 34;
  return pos;
}

function writeSpanToArena(pos: number, sp: SourceSpan): number {
  pos = writeConst(pos, K_SPAN_0);
  pos = writeNonNegInt(pos, sp.startByte);
  pos = writeConst(pos, K_SPAN_1);
  pos = writeNonNegInt(pos, sp.endByte);
  pos = writeConst(pos, K_SPAN_2);
  pos = writeNonNegInt(pos, sp.startLine);
  pos = writeConst(pos, K_SPAN_3);
  pos = writeNonNegInt(pos, sp.startColumn);
  pos = writeConst(pos, K_SPAN_4);
  pos = writeNonNegInt(pos, sp.endLine);
  pos = writeConst(pos, K_SPAN_5);
  pos = writeNonNegInt(pos, sp.endColumn);
  arenaU16[pos++] = 125; // }
  return pos;
}

function writeSourceMappingsToArena(pos: number, arr: readonly SourceMapping[]): number {
  const n = arr.length;
  if (n === 0) return writeConst(pos, K_EMPTY_ARR);
  ensureArenaU16(pos + 32);
  arenaU16[pos++] = 91; // [
  for (let i = 0; i < n; i += 1) {
    ensureArenaU16(pos + 512);
    if (i > 0) arenaU16[pos++] = 44; // ,
    const m = arr[i];
    pos = writeConst(pos, K_SM_0);
    pos = writeQuotedJsonStr(pos, m.targetId);
    pos = writeConst(pos, K_SM_1);
    pos = writeEnumOrRawStr(pos, m.targetKind);
    pos = writeConst(pos, K_SM_2);
    pos = writeSpanToArena(pos, m.sourceSpan);
    if (m.openingTagSpan !== undefined) {
      pos = writeConst(pos, K_SM_3);
      pos = writeSpanToArena(pos, m.openingTagSpan);
    }
    arenaU16[pos++] = 125; // }
  }
  arenaU16[pos++] = 93; // ]
  return pos;
}

function writeComponentInstructionsToArena(
  pos: number,
  arr: readonly ComponentInstruction[],
): number {
  const n = arr.length;
  if (n === 0) return writeConst(pos, K_EMPTY_ARR);
  ensureArenaU16(pos + 32);
  arenaU16[pos++] = 91; // [
  for (let i = 0; i < n; i += 1) {
    ensureArenaU16(pos + 1024);
    if (i > 0) arenaU16[pos++] = 44; // ,
    const c = arr[i];
    if (c.errorCode !== undefined || c.events.length > 0) {
      pos = writeRawUnescapedStr(pos, JSON.stringify(c));
      continue;
    }
    pos = writeConst(pos, K_CI_0);
    pos = writeQuotedJsonStr(pos, c.nodeId);
    pos = writeConst(pos, K_CI_1);
    pos = writeKnownSafeNullableStr(pos, c.blockId);
    pos = writeConst(pos, K_CI_2);
    pos = writeEnumOrRawStr(pos, c.scopeId);
    pos = writeConst(pos, K_CI_3);
    pos = writeNullableQuotedStr(pos, c.parentNodeId);
    pos = writeConst(pos, K_CI_4);
    pos = writeNonNegInt(pos, c.ordinalIndex);
    pos = writeConst(pos, K_CI_5);
    pos = writeEnumOrRawStr(pos, c.instructionKind);
    pos = writeConst(pos, K_CI_6);
    pos = writeKnownSafeNullableStr(pos, c.componentType);
    pos = writeConst(pos, K_CI_7);
    pos = writeNullableQuotedStr(pos, c.localKey);
    pos = writeConst(pos, K_CI_8);
    const pLen = c.props.length;
    if (pLen === 0) {
      pos = writeConst(pos, K_EMPTY_ARR);
    } else {
      arenaU16[pos++] = 91;
      for (let j = 0; j < pLen; j += 1) {
        ensureArenaU16(pos + 512);
        if (j > 0) arenaU16[pos++] = 44;
        const p = c.props[j];
        if (p.kind === 'static_literal') {
          pos = writeConst(pos, K_PROP_STATIC_0);
          pos = writeQuotedJsonStr(pos, p.propName);
          pos = writeConst(pos, K_PROP_STATIC_1);
          if (typeof p.value === 'string') {
            pos = writeQuotedJsonStr(pos, p.value);
          } else if (typeof p.value === 'boolean') {
            pos = writeBool(pos, p.value);
          } else if (p.value === null) {
            pos = writeConst(pos, K_NULL);
          } else {
            pos = writeRawUnescapedStr(pos, JSON.stringify(p.value));
          }
          pos = writeConst(pos, K_PROP_STATIC_2);
          pos = writeEnumOrRawStr(pos, p.staticTypeStatus);
          arenaU16[pos++] = 34; // "
          arenaU16[pos++] = 125; // }
        } else {
          pos = writeRawUnescapedStr(pos, JSON.stringify(p));
        }
      }
      arenaU16[pos++] = 93;
    }
    pos = writeConst(pos, K_CI_9);
    const chLen = c.childNodeIds.length;
    if (chLen === 0) {
      pos = writeConst(pos, K_EMPTY_ARR);
    } else {
      arenaU16[pos++] = 91;
      for (let j = 0; j < chLen; j += 1) {
        if (j > 0) arenaU16[pos++] = 44;
        pos = writeQuotedJsonStr(pos, c.childNodeIds[j]);
      }
      arenaU16[pos++] = 93;
    }
    pos = writeConst(pos, K_CI_10);
    pos = writeBool(pos, c.syntheticAutoClosed);
    pos = writeConst(pos, K_CI_11);
    pos = writeEnumOrRawStr(pos, c.completionStatus);
    pos = writeConst(pos, K_CI_12);
    pos = writeEnumOrRawStr(pos, c.executionEligibility);
    pos = writeConst(pos, K_CI_13);
    pos = writeSpanToArena(pos, c.sourceSpan);
    arenaU16[pos++] = 125; // }
  }
  arenaU16[pos++] = 93; // ]
  return pos;
}

function writeAttributeNodeToArena(pos: number, a: AttributeNode): number {
  ensureArenaU16(pos + 1024);
  if (
    a.expression !== undefined ||
    a.diagnosticRefs.length > 0 ||
    (a.valueKind !== 'string' && a.valueKind !== 'boolean_shorthand') ||
    a.scope.parentScopeId === null ||
    a.identity.stateIdentityTemplate !== undefined
  ) {
    return writeRawUnescapedStr(pos, JSON.stringify(a));
  }
  pos = writeConst(pos, K_ATTR_0);
  pos = writeQuotedJsonStr(pos, a.name);
  pos = writeConst(pos, K_ATTR_1);
  pos = writeEnumOrRawStr(pos, a.valueKind);
  arenaU16[pos++] = 34; // "
  if ('literalValue' in a && a.literalValue !== undefined) {
    pos = writeConst(pos, K_ATTR_LIT);
    if (typeof a.literalValue === 'string') {
      pos = writeQuotedJsonStr(pos, a.literalValue);
    } else if (typeof a.literalValue === 'boolean') {
      pos = writeBool(pos, a.literalValue);
    } else if (a.literalValue === null) {
      pos = writeConst(pos, K_NULL);
    } else {
      pos = writeRawUnescapedStr(pos, JSON.stringify(a.literalValue));
    }
  }
  if ('staticTypeStatus' in a && a.staticTypeStatus !== undefined) {
    pos = writeConst(pos, K_ATTR_STS);
    pos = writeEnumOrRawStr(pos, a.staticTypeStatus);
    arenaU16[pos++] = 34; // "
  }
  pos = writeConst(pos, K_ATTR_2);
  pos = writeSpanToArena(pos, a.sourceSpan);
  pos = writeConst(pos, K_ATTR_3);
  pos = writeEnumOrRawStr(pos, a.completionStatus);
  pos = writeConst(pos, K_ATTR_4);
  pos = writeEnumOrRawStr(pos, a.executionEligibility);
  pos = writeConst(pos, K_ATTR_5);
  pos = writeBool(pos, a.synthetic);
  pos = writeConst(pos, K_ATTR_6);
  pos = writeEnumOrRawStr(pos, a.scope.scopeKind);
  pos = writeConst(pos, K_ATTR_7);
  pos = writeEnumOrRawStr(pos, a.scope.scopeId);
  pos = writeConst(pos, K_ATTR_8);
  pos = writeEnumOrRawStr(pos, a.scope.parentScopeId);
  pos = writeConst(pos, K_ATTR_9);
  const id = a.identity;
  pos = writeQuotedJsonStr(pos, id.nodeId);
  pos = writeConst(pos, K_ATTR_10);
  pos = writeKnownSafeNullableStr(pos, id.blockId);
  pos = writeConst(pos, K_ATTR_11);
  pos = writeQuotedJsonStr(pos, id.parentScopePath);
  pos = writeConst(pos, K_ATTR_12);
  pos = writeNullableQuotedStr(pos, id.localKey);
  pos = writeConst(pos, K_ATTR_13);
  pos = writeKnownSafeNullableStr(pos, id.componentType);
  pos = writeConst(pos, K_ATTR_14);
  pos = writeKnownSafeNullableStr(pos, id.stateDeclarationId);
  pos = writeConst(pos, K_ATTR_15);
  return pos;
}

function writePatchOperationItemToArena(pos: number, op: PatchOperation): number {
  ensureArenaU16(pos + 1024);
  switch (op.op) {
    case 'INSERT_NODE': {
      const n = op.node;
      if (
        n.containsFencedCode !== undefined ||
        n.containsInlineCode !== undefined ||
        n.escapedRawHtmlCount !== undefined ||
        n.jsBlockMeta !== undefined ||
        n.expressionMeta !== undefined ||
        n.errorMeta !== undefined ||
        n.pendingMeta !== undefined
      ) {
        return writeRawUnescapedStr(pos, JSON.stringify(op));
      }
      if (
        n.nodeType === 'Text' &&
        n.selfClosing === undefined &&
        n.syntheticAutoClosed === undefined &&
        n.attributes === undefined &&
        n.events === undefined &&
        typeof n.initialText === 'string'
      ) {
        pos = writeConst(pos, K_OP_INS_0);
        pos = writeQuotedJsonStr(pos, n.nodeId);
        pos = writeConst(pos, K_OP_NT_TEXT);
        pos = writeNullableQuotedStr(pos, n.parentNodeId);
        pos = writeConst(pos, K_OP_IDX);
        pos = writeNonNegInt(pos, n.index);
        pos = writeConst(pos, K_OP_BID);
        pos = writeKnownSafeNullableStr(pos, n.blockId);
        pos = writeConst(pos, K_OP_SK);
        pos = writeEnumOrRawStr(pos, n.scopeKind);
        pos = writeConst(pos, K_OP_SID);
        pos = writeEnumOrRawStr(pos, n.scopeId);
        pos = writeConst(pos, K_OP_PSID);
        pos = writeKnownSafeNullableStr(pos, n.parentScopeId);
        pos = writeConst(pos, K_OP_PSP);
        pos = writeQuotedJsonStr(pos, n.parentScopePath);
        pos = writeConst(pos, K_OP_LK);
        pos = writeNullableQuotedStr(pos, n.localKey);
        pos = writeConst(pos, K_OP_TEXT_MID);
        pos = writeBool(pos, n.synthetic);
        pos = writeConst(pos, K_OP_CS);
        pos = writeEnumOrRawStr(pos, n.completionStatus);
        pos = writeConst(pos, K_OP_EE);
        pos = writeEnumOrRawStr(pos, n.executionEligibility);
        pos = writeConst(pos, K_OP_SS);
        pos = writeSpanToArena(pos, n.sourceSpan);
        pos = writeConst(pos, K_OP_INIT_TEXT);
        pos = writeQuotedJsonStr(pos, n.initialText);
        arenaU16[pos++] = 125; // }
        arenaU16[pos++] = 125; // }
        return pos;
      }
      if (
        n.nodeType === 'JSXElement' &&
        n.initialText === undefined &&
        typeof n.selfClosing === 'boolean' &&
        typeof n.syntheticAutoClosed === 'boolean' &&
        n.componentName !== null &&
        Array.isArray(n.attributes) &&
        Array.isArray(n.events) &&
        n.events.length === 0
      ) {
        pos = writeConst(pos, K_OP_INS_0);
        pos = writeQuotedJsonStr(pos, n.nodeId);
        pos = writeConst(pos, K_OP_NT_ELEM);
        pos = writeNullableQuotedStr(pos, n.parentNodeId);
        pos = writeConst(pos, K_OP_IDX);
        pos = writeNonNegInt(pos, n.index);
        pos = writeConst(pos, K_OP_BID);
        pos = writeKnownSafeNullableStr(pos, n.blockId);
        pos = writeConst(pos, K_OP_SK);
        pos = writeEnumOrRawStr(pos, n.scopeKind);
        pos = writeConst(pos, K_OP_SID);
        pos = writeEnumOrRawStr(pos, n.scopeId);
        pos = writeConst(pos, K_OP_PSID);
        pos = writeKnownSafeNullableStr(pos, n.parentScopeId);
        pos = writeConst(pos, K_OP_PSP);
        pos = writeQuotedJsonStr(pos, n.parentScopePath);
        pos = writeConst(pos, K_OP_LK);
        pos = writeNullableQuotedStr(pos, n.localKey);
        pos = writeConst(pos, K_OP_CN);
        pos = writeEnumOrRawStr(pos, n.componentName);
        pos = writeConst(pos, K_OP_SC);
        pos = writeBool(pos, n.selfClosing);
        pos = writeConst(pos, K_OP_SYN);
        pos = writeBool(pos, n.synthetic);
        pos = writeConst(pos, K_OP_SAC);
        pos = writeBool(pos, n.syntheticAutoClosed);
        pos = writeConst(pos, K_OP_CS);
        pos = writeEnumOrRawStr(pos, n.completionStatus);
        pos = writeConst(pos, K_OP_EE);
        pos = writeEnumOrRawStr(pos, n.executionEligibility);
        pos = writeConst(pos, K_OP_SS);
        pos = writeSpanToArena(pos, n.sourceSpan);
        pos = writeConst(pos, K_OP_ATTRS);
        const aLen = n.attributes.length;
        if (aLen === 0) {
          pos = writeConst(pos, K_EMPTY_ARR);
        } else {
          arenaU16[pos++] = 91;
          for (let j = 0; j < aLen; j += 1) {
            if (j > 0) arenaU16[pos++] = 44;
            pos = writeAttributeNodeToArena(pos, n.attributes[j]);
          }
          arenaU16[pos++] = 93;
        }
        pos = writeConst(pos, K_OP_EVENTS_END);
        return pos;
      }
      return writeRawUnescapedStr(pos, JSON.stringify(op));
    }
    case 'APPEND_TEXT': {
      if (
        op.syntheticAutoClosed !== undefined ||
        op.containsFencedCode !== undefined ||
        op.containsInlineCode !== undefined ||
        op.escapedRawHtmlCount !== undefined
      ) {
        return writeRawUnescapedStr(pos, JSON.stringify(op));
      }
      pos = writeConst(pos, K_OP_APP_0);
      pos = writeQuotedJsonStr(pos, op.nodeId);
      pos = writeConst(pos, K_OP_APP_1);
      pos = writeQuotedJsonStr(pos, op.deltaText);
      pos = writeConst(pos, K_OP_APP_2);
      pos = writeSpanToArena(pos, op.sourceSpan);
      if (op.completionStatus !== undefined) {
        pos = writeConst(pos, K_OP_CS);
        pos = writeEnumOrRawStr(pos, op.completionStatus);
        arenaU16[pos++] = 34; // "
      }
      arenaU16[pos++] = 125; // }
      return pos;
    }
    case 'CONFIRM_CLOSE': {
      if (op.jsBlockMeta !== undefined || op.truncateTextToLength !== undefined) {
        return writeRawUnescapedStr(pos, JSON.stringify(op));
      }
      pos = writeConst(pos, K_OP_CC_0);
      pos = writeQuotedJsonStr(pos, op.nodeId);
      if (op.selfClosing !== undefined) {
        pos = writeConst(pos, K_OP_CC_SC);
        pos = writeBool(pos, op.selfClosing);
      }
      pos = writeConst(pos, K_OP_CC_CS);
      pos = writeEnumOrRawStr(pos, op.completionStatus);
      pos = writeConst(pos, K_OP_EE);
      pos = writeEnumOrRawStr(pos, op.executionEligibility);
      pos = writeConst(pos, K_OP_SS);
      pos = writeSpanToArena(pos, op.sourceSpan);
      arenaU16[pos++] = 125; // }
      return pos;
    }
    case 'UPDATE_COMMIT_BOUNDARY': {
      if (
        op.firstFrameMilestones !== undefined ||
        op.newlyDeclaredDocumentSymbols.length > 0 ||
        op.newlyCommittedNodeIds.length > 0
      ) {
        return writeRawUnescapedStr(pos, JSON.stringify(op));
      }
      pos = writeConst(pos, K_OP_UCB_0);
      pos = writeNonNegInt(pos, op.totalBytes);
      pos = writeConst(pos, K_OP_UCB_1);
      pos = writeBool(pos, op.hasBom);
      pos = writeConst(pos, K_OP_UCB_2);
      pos = writeEnumOrRawStr(pos, op.lineEndingStyle);
      pos = writeConst(pos, K_OP_UCB_3);
      pos = writeSpanToArena(pos, op.documentSpan);
      pos = writeConst(pos, K_OP_UCB_4);
      pos = writeEnumOrRawStr(pos, op.documentCompletionStatus);
      pos = writeConst(pos, K_OP_UCB_5);
      pos = writeEnumOrRawStr(pos, op.documentExecutionEligibility);
      pos = writeConst(pos, K_OP_UCB_6);
      pos = writeNonNegInt(pos, op.committedByteOffset);
      pos = writeConst(pos, K_OP_UCB_7);
      pos = writeNonNegInt(pos, op.pendingTailStartByte);
      pos = writeConst(pos, K_OP_UCB_8);
      pos = writeRawUnescapedStr(pos, op.pendingTailKind);
      arenaU16[pos++] = 34; // "
      arenaU16[pos++] = 125; // }
      return pos;
    }
    case 'STREAM_COMPLETE': {
      pos = writeConst(pos, K_OP_SC_0);
      pos = writeNonNegInt(pos, op.totalBytes);
      pos = writeConst(pos, K_OP_SC_1);
      pos = writeRawUnescapedStr(pos, op.finalDocumentStatus);
      pos = writeConst(pos, K_OP_SC_2);
      pos = writeRawUnescapedStr(pos, op.finalExecutionEligibility);
      arenaU16[pos++] = 34; // "
      arenaU16[pos++] = 125; // }
      return pos;
    }
    default:
      return writeRawUnescapedStr(pos, JSON.stringify(op));
  }
}

function writePatchOperationsToArena(pos: number, arr: readonly PatchOperation[]): number {
  const n = arr.length;
  if (n === 0) return writeConst(pos, K_EMPTY_ARR);
  ensureArenaU16(pos + 32);
  arenaU16[pos++] = 91; // [
  for (let i = 0; i < n; i += 1) {
    if (i > 0) arenaU16[pos++] = 44; // ,
    pos = writePatchOperationItemToArena(pos, arr[i]);
  }
  arenaU16[pos++] = 93; // ]
  return pos;
}

/**
 * Monomorphic V8 SeqOneByteString FNV-1a feeder for known ASCII constants & decimal counters.
 */
function feedAsciiToFnv(reg: Int32Array, asciiStr: string): void {
  let h1 = reg[0];
  let h2 = reg[1];
  const basePos = reg[2] | 0;
  const len = asciiStr.length;
  for (let i = 0; i < len; i += 1) {
    const code = asciiStr.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code ^ (((basePos + i) | 0) & 0xff)), 0x01000193);
  }
  reg[0] = h1;
  reg[1] = h2;
  reg[2] = (basePos + len) | 0;
}

function feedArenaSliceToFnvAndCountUtf8(reg: Int32Array, start: number, end: number): number {
  const len = end - start;
  if (len <= 0) return 0;
  const u16 = arenaU16;
  let h1 = reg[0];
  let h2 = reg[1];
  const basePos = reg[2] | 0;
  let extraUtf8 = 0;
  for (let i = 0; i < len; i += 1) {
    const code = u16[start + i];
    if (code > 0x7f) {
      if (code <= 0x7ff) {
        extraUtf8 += 1;
      } else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        i + 1 < len &&
        (u16[start + i + 1] & 0xfc00) === 0xdc00
      ) {
        // Surrogate pair: +0 on high surrogate +2 on low surrogate => +2 extra (4 UTF-8 bytes total)
      } else {
        extraUtf8 += 2;
      }
    }
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code ^ (((basePos + i) | 0) & 0xff)), 0x01000193);
  }
  reg[0] = h1;
  reg[1] = h2;
  reg[2] = (basePos + len) | 0;
  return len + extraUtf8;
}

function feedJsonToFnvAndCountUtf8(reg: Int32Array, str: string): number {
  const end = writeRawUnescapedStr(0, str);
  return feedArenaSliceToFnvAndCountUtf8(reg, 0, end);
}

function materializeWireStringFromArena(endPos: number, utf8Bytes: number): string {
  if (utf8Bytes === endPos) {
    if (endPos > arenaLatin1Buf.byteLength) {
      arenaLatin1Buf = Buffer.allocUnsafe(endPos * 2) as InternalFastWriteBuffer;
    }
    const u16 = arenaU16;
    const u8 = arenaLatin1Buf;
    for (let i = 0; i < endPos; i += 1) {
      u8[i] = u16[i];
    }
    return u8.latin1Slice(0, endPos);
  }
  if (IS_LITTLE_ENDIAN) {
    return arenaBuf.ucs2Slice(0, endPos << 1);
  }
  const chunks: string[] = [];
  for (let i = 0; i < endPos; i += 4096) {
    const sub = arenaU16.subarray(i, Math.min(endPos, i + 4096));
    chunks.push(String.fromCharCode(...sub));
  }
  return chunks.join('');
}

function finalizeFnvHex(reg: Int32Array): string {
  const u0 = reg[0] >>> 0;
  const u1 = reg[1] >>> 0;
  return (
    'fnv1a64:' +
    HEX_BYTE[u0 >>> 24] +
    HEX_BYTE[(u0 >>> 16) & 0xff] +
    HEX_BYTE[(u0 >>> 8) & 0xff] +
    HEX_BYTE[u0 & 0xff] +
    HEX_BYTE[u1 >>> 24] +
    HEX_BYTE[(u1 >>> 16) & 0xff] +
    HEX_BYTE[(u1 >>> 8) & 0xff] +
    HEX_BYTE[u1 & 0xff]
  );
}

export class IncrementalDiagnosticTable {
  private nextId = 1;
  private readonly activeById = new Map<number, { diag: Diagnostic; transient: boolean }>();
  private activeErrorCount = 0;
  private readonly activeCountByCode = new Map<string, number>();
  private pendingAdded: IndexedDiagnostic[] = [];
  private readonly pendingAddedIds = new Set<number>();
  private pendingRetired: number[] = [];
  private pendingNodeBindings = new Map<string, readonly number[]>();
  private readonly nodesWithEmittedDiagnostics = new Set<string>();

  emit(diag: Diagnostic, transient = false): number {
    const id = this.nextId;
    this.nextId += 1;
    this.activeById.set(id, { diag, transient });
    if (diag.severity === 'error') {
      this.activeErrorCount += 1;
    }
    this.activeCountByCode.set(diag.code, (this.activeCountByCode.get(diag.code) ?? 0) + 1);
    this.pendingAdded.push({ id, diagnostic: diag });
    this.pendingAddedIds.add(id);
    return id;
  }

  get(id: number): Diagnostic | undefined {
    return this.activeById.get(id)?.diag;
  }

  isActive(id: number): boolean {
    return this.activeById.has(id);
  }

  retire(id: number): void {
    const entry = this.activeById.get(id);
    if (!entry) return;
    this.activeById.delete(id);
    if (entry.diag.severity === 'error') {
      this.activeErrorCount = Math.max(0, this.activeErrorCount - 1);
    }
    const prevCodeCount = this.activeCountByCode.get(entry.diag.code) ?? 0;
    if (prevCodeCount <= 1) {
      this.activeCountByCode.delete(entry.diag.code);
    } else {
      this.activeCountByCode.set(entry.diag.code, prevCodeCount - 1);
    }
    if (this.pendingAddedIds.has(id)) {
      this.pendingAddedIds.delete(id);
    } else {
      this.pendingRetired.push(id);
    }
  }

  retireMany(ids: readonly number[]): void {
    for (const id of ids) this.retire(id);
  }

  retireWhere(predicate: (diag: Diagnostic) => boolean): void {
    const toRetire: number[] = [];
    for (const [id, rec] of this.activeById.entries()) {
      if (predicate(rec.diag)) {
        toRetire.push(id);
      }
    }
    for (const id of toRetire) {
      this.retire(id);
    }
  }

  bindNodeDiagnostics(nodeId: string, diagIds: readonly number[]): void {
    if (diagIds.length === 0) {
      if (!this.nodesWithEmittedDiagnostics.has(nodeId) && !this.pendingNodeBindings.has(nodeId)) {
        return;
      }
      this.pendingNodeBindings.set(nodeId, EMPTY_READONLY_ARR);
    } else {
      this.pendingNodeBindings.set(nodeId, [...diagIds]);
    }
  }

  flushDelta(): DiagnosticsDelta {
    if (
      this.pendingAdded.length === 0 &&
      this.pendingRetired.length === 0 &&
      this.pendingNodeBindings.size === 0
    ) {
      return {
        added: EMPTY_READONLY_ARR as unknown as IndexedDiagnostic[],
        retiredIds: EMPTY_READONLY_ARR as unknown as number[],
        nodeBindings: EMPTY_READONLY_ARR as unknown as NodeDiagnosticBinding[],
      };
    }

    const nodeBindings: NodeDiagnosticBinding[] = [];
    if (this.pendingNodeBindings.size > 0) {
      for (const [nodeId, diagnosticIds] of this.pendingNodeBindings.entries()) {
        if (diagnosticIds.length === 0) {
          if (this.nodesWithEmittedDiagnostics.delete(nodeId)) {
            nodeBindings.push({ nodeId, diagnosticIds: [] });
          }
        } else {
          const activeIds: number[] = [];
          for (let i = 0; i < diagnosticIds.length; i += 1) {
            const id = diagnosticIds[i];
            if (this.activeById.has(id)) activeIds.push(id);
          }
          if (activeIds.length > 0) {
            this.nodesWithEmittedDiagnostics.add(nodeId);
            nodeBindings.push({ nodeId, diagnosticIds: activeIds });
          } else if (this.nodesWithEmittedDiagnostics.delete(nodeId)) {
            nodeBindings.push({ nodeId, diagnosticIds: [] });
          }
        }
      }
      this.pendingNodeBindings.clear();
    }

    let added: IndexedDiagnostic[];
    if (this.pendingAdded.length === 0) {
      added = [];
    } else {
      added = [];
      for (let i = 0; i < this.pendingAdded.length; i += 1) {
        const item = this.pendingAdded[i];
        if (this.activeById.has(item.id)) {
          added.push(item);
        }
      }
      this.pendingAdded = [];
      this.pendingAddedIds.clear();
    }

    let retiredIds: number[];
    if (this.pendingRetired.length === 0) {
      retiredIds = [];
    } else {
      retiredIds = this.pendingRetired;
      this.pendingRetired = [];
    }

    return {
      added,
      retiredIds,
      nodeBindings,
    };
  }

  /**
   * Compacts active non-retired diagnostics into a 0-based array + ID->index map for explicit AST snapshot export.
   */
  exportCompacted(): { diagnostics: Diagnostic[]; idToIndex: Map<number, number> } {
    const diagnostics: Diagnostic[] = [];
    const idToIndex = new Map<number, number>();
    for (const [id, rec] of this.activeById.entries()) {
      idToIndex.set(id, diagnostics.length);
      diagnostics.push({ ...rec.diag });
    }
    return { diagnostics, idToIndex };
  }

  hasAnyActiveError(): boolean {
    return this.activeErrorCount > 0;
  }

  hasActiveCode(code: string): boolean {
    return (this.activeCountByCode.get(code) ?? 0) > 0;
  }

  clear(): void {
    this.activeById.clear();
    this.activeErrorCount = 0;
    this.activeCountByCode.clear();
    this.pendingAdded = [];
    this.pendingAddedIds.clear();
    this.pendingRetired = [];
    this.pendingNodeBindings.clear();
    this.nodesWithEmittedDiagnostics.clear();
  }
}

export function computeEnvelopeHash(
  payload: Omit<BlockPatchEnvelope, 'envelopeHash' | 'metricsReference'>,
): string {
  return computeDeterministicHash(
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

export class BlockPatchStepCollector {
  operations: PatchOperation[] = [];
  commitFragments: ProgramFragment[] = [];
  retireFragmentIds: string[] = [];
  stateDeclarations: StateDeclarationDescriptor[] = [];
  derivedDeclarations: DerivedDeclarationDescriptor[] = [];
  eventDescriptors: EventFunctionDescriptor[] = [];
  componentInstructions: ComponentInstruction[] = [];
  private readonly componentInstIndexByNodeId = new Map<string, number>();
  dependencies: ProgramDependency[] = [];
  private readonly depKeys = new Set<string>();
  runtimeValidations: RuntimePropValidationRequirement[] = [];
  sourceMappings: SourceMapping[] = [];
  private readonly componentSourceMappingIndexById = new Map<string, number>();
  private readonly nonComponentSourceMappingIndexByKey = new Map<string, number>();
  resourceBindings: ResourceTargetBindingDelta[] = [];
  resourcePrefetchEntries: ResourcePrefetchDeltaEntry[] = [];

  addOp(op: PatchOperation): void {
    this.operations.push(op);
  }

  mergeProgramDelta(delta: {
    readonly fragments: readonly ProgramFragment[];
    readonly stateDeclarations: readonly StateDeclarationDescriptor[];
    readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
    readonly eventDescriptors: readonly EventFunctionDescriptor[];
    readonly componentInstructions: readonly ComponentInstruction[];
    readonly resourceBindings?: readonly ResourceTargetBindingDelta[];
    readonly dependencies: readonly ProgramDependency[];
    readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
    readonly sourceMappings: readonly SourceMapping[];
  }): void {
    if (delta.fragments.length > 0) {
      this.commitFragments.push(...delta.fragments);
    }
    if (delta.stateDeclarations.length > 0) {
      this.stateDeclarations.push(...delta.stateDeclarations);
    }
    if (delta.derivedDeclarations.length > 0) {
      this.derivedDeclarations.push(...delta.derivedDeclarations);
    }
    if (delta.eventDescriptors.length > 0) {
      this.eventDescriptors.push(...delta.eventDescriptors);
    }
    for (let i = 0; i < delta.componentInstructions.length; i += 1) {
      const inst = delta.componentInstructions[i];
      const existingIdx = this.componentInstIndexByNodeId.get(inst.nodeId);
      if (existingIdx !== undefined) {
        this.componentInstructions[existingIdx] = inst;
      } else {
        this.componentInstIndexByNodeId.set(inst.nodeId, this.componentInstructions.length);
        this.componentInstructions.push(inst);
      }
    }
    for (let i = 0; i < delta.dependencies.length; i += 1) {
      const dep = delta.dependencies[i];
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      if (!this.depKeys.has(dk)) {
        this.depKeys.add(dk);
        this.dependencies.push(dep);
      }
    }
    if (delta.runtimeValidations.length > 0) {
      this.runtimeValidations.push(...delta.runtimeValidations);
    }
    for (let i = 0; i < delta.sourceMappings.length; i += 1) {
      const sm = delta.sourceMappings[i];
      if (sm.targetKind === 'component') {
        const existingIdx = this.componentSourceMappingIndexById.get(sm.targetId);
        if (existingIdx !== undefined) {
          const prev = this.sourceMappings[existingIdx];
          this.sourceMappings[existingIdx] =
            sm.openingTagSpan === undefined && prev.openingTagSpan !== undefined
              ? {
                  targetId: sm.targetId,
                  targetKind: sm.targetKind,
                  sourceSpan: sm.sourceSpan,
                  openingTagSpan: prev.openingTagSpan,
                }
              : sm;
        } else {
          this.componentSourceMappingIndexById.set(sm.targetId, this.sourceMappings.length);
          this.sourceMappings.push(sm);
        }
      } else {
        const sk = `${sm.targetKind}::${sm.targetId}`;
        const existingIdx = this.nonComponentSourceMappingIndexByKey.get(sk);
        if (existingIdx !== undefined) {
          this.sourceMappings[existingIdx] = sm;
        } else {
          this.nonComponentSourceMappingIndexByKey.set(sk, this.sourceMappings.length);
          this.sourceMappings.push(sm);
        }
      }
    }
    if (delta.resourceBindings && delta.resourceBindings.length > 0) {
      this.resourceBindings.push(...delta.resourceBindings);
    }
  }

  addComponentInstruction(inst: ComponentInstruction): void {
    const existingIdx = this.componentInstIndexByNodeId.get(inst.nodeId);
    if (existingIdx !== undefined) {
      this.componentInstructions[existingIdx] = inst;
    } else {
      this.componentInstIndexByNodeId.set(inst.nodeId, this.componentInstructions.length);
      this.componentInstructions.push(inst);
    }
  }

  hasMeaningfulChanges(diagDelta: DiagnosticsDelta, isFinal: boolean): boolean {
    return (
      isFinal ||
      this.operations.length > 0 ||
      this.commitFragments.length > 0 ||
      this.componentInstructions.length > 0 ||
      this.sourceMappings.length > 0 ||
      this.resourceBindings.length > 0 ||
      this.resourcePrefetchEntries.length > 0 ||
      diagDelta.added.length > 0 ||
      diagDelta.retiredIds.length > 0 ||
      diagDelta.nodeBindings.length > 0
    );
  }

  clearTrackingIndices(): void {
    if (this.componentInstIndexByNodeId.size > 0) this.componentInstIndexByNodeId.clear();
    if (this.depKeys.size > 0) this.depKeys.clear();
    if (this.componentSourceMappingIndexById.size > 0) {
      this.componentSourceMappingIndexById.clear();
    }
    if (this.nonComponentSourceMappingIndexByKey.size > 0) {
      this.nonComponentSourceMappingIndexByKey.clear();
    }
  }

  reset(): void {
    if (this.operations.length > 0) this.operations = [];
    if (this.commitFragments.length > 0) this.commitFragments = [];
    if (this.retireFragmentIds.length > 0) this.retireFragmentIds = [];
    if (this.stateDeclarations.length > 0) this.stateDeclarations = [];
    if (this.derivedDeclarations.length > 0) this.derivedDeclarations = [];
    if (this.eventDescriptors.length > 0) this.eventDescriptors = [];
    if (this.componentInstructions.length > 0) this.componentInstructions = [];
    if (this.dependencies.length > 0) this.dependencies = [];
    if (this.runtimeValidations.length > 0) this.runtimeValidations = [];
    if (this.sourceMappings.length > 0) this.sourceMappings = [];
    if (this.resourceBindings.length > 0) this.resourceBindings = [];
    if (this.resourcePrefetchEntries.length > 0) this.resourcePrefetchEntries = [];
    this.clearTrackingIndices();
  }
}

export class PatchEnvelopeEmitter {
  private readonly sessionId: string;
  private readonly messageId: string;
  private readonly stateIdentity: StateIdentity;
  private readonly hashPrefixH1: number;
  private readonly hashPrefixH2: number;
  private readonly hashPrefixPos: number;
  private readonly fullEnvelopePrefix: string;
  private readonly fullPrefixU16: Uint16Array;
  private readonly fullPrefixUtf8Bytes: number;
  private sequence = 0;
  private revision = 0;
  private readonly emittedResourceIds = new Set<string>();
  lastBuiltEnvelopeByteLength = 0;
  lastBuiltSerializationMs = 0;

  constructor(opts: { sessionId: string; messageId: string; stateIdentity: StateIdentity }) {
    this.sessionId = opts.sessionId;
    this.messageId = opts.messageId;
    this.stateIdentity = opts.stateIdentity;

    const pvJson = JSON.stringify(PATCH_PROTOCOL_VERSION);
    const lvJson = '"1.0.0"';
    const midJson = JSON.stringify(this.messageId);
    const sidJson = JSON.stringify(this.sessionId);
    const idJson = JSON.stringify(this.stateIdentity);

    const initReg = new Int32Array([0x811c9dc5 | 0, 0xcbf29ce4 | 0, 0]);
    feedAsciiToFnv(initReg, '{"pv":');
    feedJsonToFnvAndCountUtf8(initReg, pvJson);
    feedAsciiToFnv(initReg, ',"lv":"1.0.0","mid":');
    feedJsonToFnvAndCountUtf8(initReg, midJson);
    feedAsciiToFnv(initReg, ',"sid":');
    feedJsonToFnvAndCountUtf8(initReg, sidJson);
    feedAsciiToFnv(initReg, ',"id":');
    feedJsonToFnvAndCountUtf8(initReg, idJson);
    feedAsciiToFnv(initReg, ',"seq":');
    this.hashPrefixH1 = initReg[0];
    this.hashPrefixH2 = initReg[1];
    this.hashPrefixPos = initReg[2];

    this.fullEnvelopePrefix = `{"protocolVersion":${pvJson},"languageVersion":${lvJson},"protocolIdentifier":"iui-lang/1.0","messageId":${midJson},"sessionId":${sidJson},"stateIdentity":${idJson},"sequence":`;
    this.fullPrefixU16 = u16Const(this.fullEnvelopePrefix);
    this.fullPrefixUtf8Bytes = Buffer.byteLength(this.fullEnvelopePrefix, 'utf8');
  }

  get currentRevision(): number {
    return this.revision;
  }

  get currentSequence(): number {
    return this.sequence;
  }

  hasEmittedResource(resourceId: string): boolean {
    return this.emittedResourceIds.has(resourceId);
  }

  markResourceEmitted(resourceId: string): void {
    this.emittedResourceIds.add(resourceId);
  }

  buildEnvelope(opts: {
    collector: BlockPatchStepCollector;
    diagnosticsDelta: DiagnosticsDelta;
    terminationState: StreamTermination;
    isFinal: boolean;
    inputBytesTotal: number;
    deltaInputBytes: number;
    patchComputeMs: number;
  }): BlockPatchEnvelope | null {
    return this.buildWireReadyEnvelope(opts)?.envelope ?? null;
  }

  buildWireReadyEnvelope(opts: {
    collector: BlockPatchStepCollector;
    diagnosticsDelta: DiagnosticsDelta;
    terminationState: StreamTermination;
    isFinal: boolean;
    inputBytesTotal: number;
    deltaInputBytes: number;
    patchComputeMs: number;
  }): {
    readonly envelope: BlockPatchEnvelope;
    readonly serializedEnvelope: SerializedEnvelope;
  } | null {
    const { collector, diagnosticsDelta, isFinal } = opts;
    if (!collector.hasMeaningfulChanges(diagnosticsDelta, isFinal)) {
      collector.reset();
      return null;
    }

    const baseRevision = this.revision;
    this.sequence += 1;
    this.revision += 1;

    const commitFragments =
      collector.commitFragments.length > 0
        ? collector.commitFragments
        : (EMPTY_READONLY_ARR as unknown as ProgramFragment[]);
    const retireFragmentIds =
      collector.retireFragmentIds.length > 0
        ? collector.retireFragmentIds
        : (EMPTY_READONLY_ARR as unknown as string[]);
    const stateDeclarations =
      collector.stateDeclarations.length > 0
        ? collector.stateDeclarations
        : (EMPTY_READONLY_ARR as unknown as StateDeclarationDescriptor[]);
    const derivedDeclarations =
      collector.derivedDeclarations.length > 0
        ? collector.derivedDeclarations
        : (EMPTY_READONLY_ARR as unknown as DerivedDeclarationDescriptor[]);
    const eventDescriptors =
      collector.eventDescriptors.length > 0
        ? collector.eventDescriptors
        : (EMPTY_READONLY_ARR as unknown as EventFunctionDescriptor[]);
    const componentInstructions =
      collector.componentInstructions.length > 0
        ? collector.componentInstructions
        : (EMPTY_READONLY_ARR as unknown as ComponentInstruction[]);
    const dependencies =
      collector.dependencies.length > 0
        ? collector.dependencies
        : (EMPTY_READONLY_ARR as unknown as ProgramDependency[]);
    const runtimeValidations =
      collector.runtimeValidations.length > 0
        ? collector.runtimeValidations
        : (EMPTY_READONLY_ARR as unknown as RuntimePropValidationRequirement[]);
    const sourceMappings =
      collector.sourceMappings.length > 0
        ? collector.sourceMappings
        : (EMPTY_READONLY_ARR as unknown as SourceMapping[]);
    const hasResourceBindings = collector.resourceBindings.length > 0;
    const resourceBindings = hasResourceBindings ? collector.resourceBindings : undefined;

    const programDelta: ProgramDelta = hasResourceBindings
      ? {
          commitFragments,
          retireFragmentIds,
          stateDeclarations,
          derivedDeclarations,
          eventDescriptors,
          componentInstructions,
          dependencies,
          runtimeValidations,
          sourceMappings,
          resourceBindings,
        }
      : {
          commitFragments,
          retireFragmentIds,
          stateDeclarations,
          derivedDeclarations,
          eventDescriptors,
          componentInstructions,
          dependencies,
          runtimeValidations,
          sourceMappings,
        };

    const operations =
      collector.operations.length > 0
        ? collector.operations
        : (EMPTY_READONLY_ARR as unknown as PatchOperation[]);
    const resourcePrefetchDelta =
      collector.resourcePrefetchEntries.length > 0
        ? collector.resourcePrefetchEntries
        : (EMPTY_READONLY_ARR as unknown as ResourcePrefetchDeltaEntry[]);
    const isStreamingNormal = !isFinal && opts.terminationState === 'STREAMING';
    const termination = isStreamingNormal
      ? STREAMING_TERM_OBJ
      : {
          state: opts.terminationState,
          isFinal,
        };

    // Detach arrays transferred into envelope without cloning, then clear populated index maps
    if (collector.operations.length > 0) collector.operations = [];
    if (collector.commitFragments.length > 0) collector.commitFragments = [];
    if (collector.retireFragmentIds.length > 0) collector.retireFragmentIds = [];
    if (collector.stateDeclarations.length > 0) collector.stateDeclarations = [];
    if (collector.derivedDeclarations.length > 0) collector.derivedDeclarations = [];
    if (collector.eventDescriptors.length > 0) collector.eventDescriptors = [];
    if (collector.componentInstructions.length > 0) collector.componentInstructions = [];
    if (collector.dependencies.length > 0) collector.dependencies = [];
    if (collector.runtimeValidations.length > 0) collector.runtimeValidations = [];
    if (collector.sourceMappings.length > 0) collector.sourceMappings = [];
    if (hasResourceBindings) collector.resourceBindings = [];
    if (collector.resourcePrefetchEntries.length > 0) collector.resourcePrefetchEntries = [];
    collector.clearTrackingIndices();

    const tSer0 = performance.now();
    const diagIsEmpty =
      diagnosticsDelta.added.length === 0 &&
      diagnosticsDelta.retiredIds.length === 0 &&
      diagnosticsDelta.nodeBindings.length === 0;
    const seqStr = String(this.sequence);
    const baseStr = String(baseRevision);
    const revStr = String(this.revision);

    const fnvState = FNV_REG;
    fnvState[0] = this.hashPrefixH1;
    fnvState[1] = this.hashPrefixH2;
    fnvState[2] = this.hashPrefixPos;
    feedAsciiToFnv(fnvState, seqStr);
    feedAsciiToFnv(fnvState, ',"base":');
    feedAsciiToFnv(fnvState, baseStr);
    feedAsciiToFnv(fnvState, ',"rev":');
    feedAsciiToFnv(fnvState, revStr);
    feedAsciiToFnv(fnvState, ',"ops":');

    // Write the entire wire JSON frame directly into the contiguous reusable Uint16Array arena
    // with ZERO intermediate JS strings, ZERO parts[] arrays, and ZERO ConsString trees!
    ensureArenaU16(this.fullPrefixU16.length + 512);
    let pos = writeConst(0, this.fullPrefixU16);
    pos = writeNonNegInt(pos, this.sequence);
    pos = writeConst(pos, K_WIRE_BASE_REV);
    pos = writeNonNegInt(pos, baseRevision);
    pos = writeConst(pos, K_WIRE_REV);
    pos = writeNonNegInt(pos, this.revision);
    pos = writeConst(pos, K_WIRE_OPS);

    let opsUtf8Bytes: number;
    if (operations.length === 0) {
      pos = writeConst(pos, K_EMPTY_ARR);
      feedAsciiToFnv(fnvState, '[]');
      opsUtf8Bytes = 2;
    } else {
      const opsStart = pos;
      pos = writePatchOperationsToArena(pos, operations);
      opsUtf8Bytes = feedArenaSliceToFnvAndCountUtf8(fnvState, opsStart, pos);
    }

    feedAsciiToFnv(fnvState, ',"prog":');
    ensureArenaU16(pos + 512);
    pos = writeConst(pos, K_WIRE_PROG);

    let progUtf8Bytes: number;
    const onlyComponentsAndMappings =
      !hasResourceBindings &&
      commitFragments.length === 0 &&
      retireFragmentIds.length === 0 &&
      stateDeclarations.length === 0 &&
      derivedDeclarations.length === 0 &&
      eventDescriptors.length === 0 &&
      dependencies.length === 0 &&
      runtimeValidations.length === 0;
    if (onlyComponentsAndMappings) {
      if (componentInstructions.length === 0 && sourceMappings.length === 0) {
        pos = writeConst(pos, K_EMPTY_PROG);
        feedAsciiToFnv(fnvState, EMPTY_PROG_JSON);
        progUtf8Bytes = EMPTY_PROG_JSON.length;
      } else {
        pos = writeConst(pos, K_PROG_HEAD);
        feedAsciiToFnv(fnvState, PROG_JSON_HEAD);
        let ciBytes: number;
        if (componentInstructions.length === 0) {
          pos = writeConst(pos, K_EMPTY_ARR);
          feedAsciiToFnv(fnvState, '[]');
          ciBytes = 2;
        } else {
          const ciStart = pos;
          pos = writeComponentInstructionsToArena(pos, componentInstructions);
          ciBytes = feedArenaSliceToFnvAndCountUtf8(fnvState, ciStart, pos);
        }
        ensureArenaU16(pos + 256);
        pos = writeConst(pos, K_PROG_MID);
        feedAsciiToFnv(fnvState, PROG_JSON_MID);
        let smBytes: number;
        if (sourceMappings.length === 0) {
          pos = writeConst(pos, K_EMPTY_ARR);
          feedAsciiToFnv(fnvState, '[]');
          smBytes = 2;
        } else {
          const smStart = pos;
          pos = writeSourceMappingsToArena(pos, sourceMappings);
          smBytes = feedArenaSliceToFnvAndCountUtf8(fnvState, smStart, pos);
        }
        arenaU16[pos++] = 125; // }
        feedAsciiToFnv(fnvState, '}');
        progUtf8Bytes = PROG_JSON_HEAD.length + ciBytes + PROG_JSON_MID.length + smBytes + 1;
      }
    } else {
      const progJson = JSON.stringify(programDelta);
      const progStart = pos;
      pos = writeRawUnescapedStr(pos, progJson);
      progUtf8Bytes = feedArenaSliceToFnvAndCountUtf8(fnvState, progStart, pos);
    }

    ensureArenaU16(pos + 512);
    feedAsciiToFnv(fnvState, ',"diag":');
    pos = writeConst(pos, K_WIRE_DIAG);
    let diagUtf8Bytes: number;
    if (diagIsEmpty) {
      pos = writeConst(pos, K_EMPTY_DIAG);
      feedAsciiToFnv(fnvState, EMPTY_DIAG_JSON);
      diagUtf8Bytes = EMPTY_DIAG_JSON.length;
    } else {
      const diagJson = JSON.stringify(diagnosticsDelta);
      const diagStart = pos;
      pos = writeRawUnescapedStr(pos, diagJson);
      diagUtf8Bytes = feedArenaSliceToFnvAndCountUtf8(fnvState, diagStart, pos);
    }

    ensureArenaU16(pos + 256);
    feedAsciiToFnv(fnvState, ',"res":');
    pos = writeConst(pos, K_WIRE_RES);
    let resUtf8Bytes: number;
    if (resourcePrefetchDelta.length === 0) {
      pos = writeConst(pos, K_EMPTY_ARR);
      feedAsciiToFnv(fnvState, '[]');
      resUtf8Bytes = 2;
    } else {
      const resJson = JSON.stringify(resourcePrefetchDelta);
      const resStart = pos;
      pos = writeRawUnescapedStr(pos, resJson);
      resUtf8Bytes = feedArenaSliceToFnvAndCountUtf8(fnvState, resStart, pos);
    }

    ensureArenaU16(pos + 512);
    feedAsciiToFnv(fnvState, ',"term":');
    pos = writeConst(pos, K_WIRE_TERM);
    let termUtf8Bytes: number;
    if (isStreamingNormal) {
      pos = writeConst(pos, K_STREAMING_TERM);
      feedAsciiToFnv(fnvState, STREAMING_TERM_JSON);
      termUtf8Bytes = STREAMING_TERM_JSON.length;
    } else {
      const termJson = JSON.stringify(termination);
      const termStart = pos;
      pos = writeRawUnescapedStr(pos, termJson);
      termUtf8Bytes = feedArenaSliceToFnvAndCountUtf8(fnvState, termStart, pos);
    }
    feedAsciiToFnv(fnvState, '}');

    const envelopeHash = finalizeFnvHex(fnvState);
    const roundedComputeMs = Number(opts.patchComputeMs.toFixed(4));
    const inputTotalStr = String(opts.inputBytesTotal);
    const deltaBytesStr = String(opts.deltaInputBytes);
    const opCountStr = String(operations.length);
    const computeMsStr = String(roundedComputeMs);
    const metricsRefLen =
      87 +
      seqStr.length +
      inputTotalStr.length +
      deltaBytesStr.length +
      opCountStr.length +
      computeMsStr.length;
    const utf8Bytes =
      this.fullPrefixUtf8Bytes +
      157 +
      seqStr.length +
      baseStr.length +
      revStr.length +
      opsUtf8Bytes +
      progUtf8Bytes +
      diagUtf8Bytes +
      resUtf8Bytes +
      termUtf8Bytes +
      envelopeHash.length +
      metricsRefLen;

    ensureArenaU16(pos + 512);
    pos = writeConst(pos, K_WIRE_HASH);
    pos = writeRawUnescapedStr(pos, envelopeHash);
    pos = writeConst(pos, K_WIRE_MREF_0);
    pos = writeNonNegInt(pos, this.sequence);
    pos = writeConst(pos, K_WIRE_MREF_1);
    pos = writeNonNegInt(pos, opts.inputBytesTotal);
    pos = writeConst(pos, K_WIRE_MREF_2);
    pos = writeNonNegInt(pos, opts.deltaInputBytes);
    pos = writeConst(pos, K_WIRE_MREF_3);
    pos = writeNonNegInt(pos, operations.length);
    pos = writeConst(pos, K_WIRE_MREF_4);
    pos = writeRawUnescapedStr(pos, computeMsStr);
    pos = writeConst(pos, K_WIRE_END);

    const wireJson = materializeWireStringFromArena(pos, utf8Bytes);
    this.lastBuiltEnvelopeByteLength = utf8Bytes;
    this.lastBuiltSerializationMs = performance.now() - tSer0;

    const envelope: BlockPatchEnvelope = {
      protocolVersion: PATCH_PROTOCOL_VERSION,
      languageVersion: '1.0.0' as const,
      protocolIdentifier: 'iui-lang/1.0' as const,
      messageId: this.messageId,
      sessionId: this.sessionId,
      stateIdentity: this.stateIdentity,
      sequence: this.sequence,
      baseRevision,
      revision: this.revision,
      operations,
      programDelta,
      diagnosticsDelta,
      resourcePrefetchDelta,
      termination,
      envelopeHash,
      metricsReference: {
        sequence: this.sequence,
        inputBytesTotal: opts.inputBytesTotal,
        deltaInputBytes: opts.deltaInputBytes,
        operationCount: operations.length,
        patchComputeMs: roundedComputeMs,
      },
    };
    const serializedEnvelope: SerializedEnvelope = {
      json: wireJson,
      utf8Bytes,
    };

    return {
      envelope,
      serializedEnvelope,
    };
  }
}
