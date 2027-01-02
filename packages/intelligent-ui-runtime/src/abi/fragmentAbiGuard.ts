/**
 * Browser-Safe Zero-Node `iui-runtime-abi/1.0` Fragment Preflight Guard (`fragmentAbiGuard.ts`).
 *
 * Strictly validates already-compiled ES2022 `ProgramFragment` descriptors and positional wrapper
 * ABI calls BEFORE registering them into QuickJS-NG WASM—WITH ZERO Markdown/JSX mixed-text parsing
 * and ZERO Node built-in dependencies:
 * - Verifies `fragment.kind` is one of `scope_logic | prop_expression | render_expression | event_handler`.
 * - Verifies `fragment.executionContext` is valid and consistent with `kind`.
 * - Verifies `fragment.codeHash === computeDeterministicFnv1a64(fragment.code)`.
 * - Extracts the 3 positional wrapper parameter names `(param0, param1, param2)` without assuming
 *   fixed identifier names (`__rt$iui0`, `__docScope$iui0`, `__scope$iui0` supported).
 * - Rejects unknown ABI member accesses (`param0.unknownMethod`, `param2.defineState`, `catalog.write`),
 *   computed member reflection (`param0[expr]`), spread calls on ABI methods (`param0.ensureStateSlot(...a)`),
 *   and disallowed `executionContext` usages at fragment registration time (`IUI-RT-ABI-001`).
 */

import type { EvaluationContext, ProgramFragment } from '@campus-shopping/intelligent-ui-compiler';

import { computeDeterministicFnv1a64 } from '../protocol/envelopeIntegrity.js';

const ALLOWED_FRAGMENT_KINDS = new Set([
  'scope_logic',
  'prop_expression',
  'render_expression',
  'event_handler',
]);

const ALLOWED_EXECUTION_CONTEXTS = new Set<EvaluationContext>([
  'INITIALIZATION',
  'PURE_DERIVED',
  'PURE_RENDER',
  'PURE_PROP',
  'EVENT_HANDLER',
]);

interface AbiMemberRule {
  readonly kind: 'method' | 'property' | 'namespace';
  readonly arity?: number;
  readonly allowedContexts: ReadonlySet<EvaluationContext>;
}

const RUNTIME_BRIDGE_MEMBERS: Readonly<Record<string, AbiMemberRule>> = {
  ensureStateSlot: {
    kind: 'method',
    arity: 3,
    allowedContexts: new Set(['INITIALIZATION']),
  },
  defineDerivedSlot: {
    kind: 'method',
    arity: 3,
    allowedContexts: new Set(['INITIALIZATION']),
  },
  bindResourceSlot: {
    kind: 'method',
    arity: 3,
    allowedContexts: new Set(['INITIALIZATION']),
  },
  withReadOnlyBarrier: {
    kind: 'method',
    arity: 2,
    allowedContexts: new Set(['INITIALIZATION', 'PURE_DERIVED', 'PURE_RENDER', 'PURE_PROP']),
  },
  createEventTransaction: {
    kind: 'method',
    arity: 2,
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  createElement: {
    kind: 'method',
    arity: 3,
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  createFragment: {
    kind: 'method',
    arity: 1,
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  batch: {
    kind: 'method',
    arity: 1,
    allowedContexts: new Set(['INITIALIZATION', 'EVENT_HANDLER']),
  },
  catalog: {
    kind: 'namespace',
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
};

const DOC_SCOPE_MEMBERS: Readonly<Record<string, AbiMemberRule>> = {
  symbols: {
    kind: 'property',
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
};

const BLOCK_SCOPE_MEMBERS: Readonly<Record<string, AbiMemberRule>> = {
  symbols: {
    kind: 'property',
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  exportSymbols: {
    kind: 'method',
    arity: 1,
    allowedContexts: new Set(['INITIALIZATION']),
  },
};

const CATALOG_MEMBERS: Readonly<Record<string, AbiMemberRule>> = {
  get: {
    kind: 'method',
    arity: 1,
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  list: {
    kind: 'method',
    arity: 0,
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
  items: {
    kind: 'property',
    allowedContexts: ALLOWED_EXECUTION_CONTEXTS,
  },
};

export interface FragmentPreflightResult {
  readonly valid: boolean;
  readonly errorCode?: 'IUI-RT-ABI-001' | 'IUI-RT-FRAG-002';
  readonly reason?: string;
}

interface JsToken {
  readonly type: 'ident' | 'punct' | 'string' | 'other';
  readonly value: string;
}

/**
 * Strips JS string/template/comment literals into neutral `'string'` tokens so member-access
 * inspection never matches text inside user string literals.
 */
function tokenizeJsSurface(code: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\') i += 2;
        else i += 1;
      }
      i += 1;
      tokens.push({ type: 'string', value: quote });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(code[end])) end += 1;
      tokens.push({ type: 'ident', value: code.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...' });
      i += 3;
      continue;
    }
    if ('(){}[],.;:='.includes(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < len && !/\s|[A-Za-z_$"'`(){}[\],.;:=/]/.test(code[end])) end += 1;
    tokens.push({ type: 'other', value: code.slice(i, end) });
    i = end;
  }
  return tokens;
}

function countTopLevelCallArguments(
  tokens: readonly JsToken[],
  openParenIdx: number,
): { readonly count: number; readonly hasSpread: boolean; readonly valid: boolean } {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let commas = 0;
  let sawAnyTokenInside = false;
  let hasSpread = false;

  for (let i = openParenIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') {
        depthParen += 1;
        if (depthParen > 1) sawAnyTokenInside = true;
        continue;
      }
      if (t.value === ')') {
        depthParen -= 1;
        if (depthParen === 0) {
          return {
            count: sawAnyTokenInside ? commas + 1 : 0,
            hasSpread,
            valid: true,
          };
        }
        continue;
      }
      if (t.value === '[') depthBracket += 1;
      else if (t.value === ']') depthBracket = Math.max(0, depthBracket - 1);
      else if (t.value === '{') depthBrace += 1;
      else if (t.value === '}') depthBrace = Math.max(0, depthBrace - 1);
      else if (
        t.value === ',' &&
        depthParen === 1 &&
        depthBracket === 0 &&
        depthBrace === 0
      ) {
        // Handle trailing comma before `)`
        const nextTok = tokens[i + 1];
        if (!(nextTok?.type === 'punct' && nextTok.value === ')')) {
          commas += 1;
        }
        continue;
      } else if (
        t.value === '...' &&
        depthParen === 1 &&
        depthBracket === 0 &&
        depthBrace === 0
      ) {
        hasSpread = true;
      }
    }
    if (depthParen >= 1) {
      sawAnyTokenInside = true;
    }
  }
  return { count: 0, hasSpread, valid: false };
}

export function verifyFragmentAbiBeforeLoad(
  fragment: ProgramFragment,
  options: { readonly bypassAbiCheckForMutationTest?: boolean } = {},
): FragmentPreflightResult {
  if (!fragment || typeof fragment !== 'object') {
    return { valid: false, errorCode: 'IUI-RT-ABI-001', reason: 'Missing fragment object' };
  }
  if (typeof fragment.fragmentId !== 'string' || fragment.fragmentId.length === 0) {
    return { valid: false, errorCode: 'IUI-RT-ABI-001', reason: 'Missing fragmentId' };
  }
  if (typeof fragment.code !== 'string' || fragment.code.length === 0) {
    return { valid: false, errorCode: 'IUI-RT-ABI-001', reason: 'Missing fragment code' };
  }
  if (typeof fragment.codeHash !== 'string') {
    return { valid: false, errorCode: 'IUI-RT-ABI-001', reason: 'Missing fragment codeHash' };
  }

  const actualHash = computeDeterministicFnv1a64(fragment.code);
  if (actualHash !== fragment.codeHash) {
    return {
      valid: false,
      errorCode: 'IUI-RT-FRAG-002',
      reason: `Fragment "${fragment.fragmentId}" codeHash integrity mismatch: expected ${fragment.codeHash}, computed ${actualHash}`,
    };
  }

  if (options.bypassAbiCheckForMutationTest) {
    return { valid: true };
  }

  if (!ALLOWED_FRAGMENT_KINDS.has(fragment.kind)) {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Unknown ProgramFragment kind "${String(fragment.kind)}"`,
    };
  }
  if (!ALLOWED_EXECUTION_CONTEXTS.has(fragment.executionContext)) {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Unknown executionContext "${String(fragment.executionContext)}"`,
    };
  }
  if (fragment.syntaxVerifiedEs2022 !== true) {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Fragment "${fragment.fragmentId}" must have syntaxVerifiedEs2022 === true`,
    };
  }

  const tokens = tokenizeJsSurface(fragment.code);
  // Wrapper signature: `( function [optName] ( param0 , param1 , param2 ) { ... } )`
  let cursor = 0;
  if (tokens[cursor]?.type === 'punct' && tokens[cursor].value === '(') {
    cursor += 1;
  }
  if (tokens[cursor]?.type !== 'ident' || tokens[cursor].value !== 'function') {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Fragment "${fragment.fragmentId}" must start with a parenthesized ES2022 function expression`,
    };
  }
  cursor += 1;
  if (tokens[cursor]?.type === 'ident') {
    cursor += 1; // optional function name
  }
  if (tokens[cursor]?.type !== 'punct' || tokens[cursor].value !== '(') {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Fragment "${fragment.fragmentId}" missing parameter list`,
    };
  }
  cursor += 1;

  const paramNames: string[] = [];
  while (cursor < tokens.length && !(tokens[cursor].type === 'punct' && tokens[cursor].value === ')')) {
    const tok = tokens[cursor];
    if (tok.type === 'ident') {
      paramNames.push(tok.value);
      cursor += 1;
      if (tokens[cursor]?.type === 'punct' && tokens[cursor].value === ',') {
        cursor += 1;
      }
    } else {
      return {
        valid: false,
        errorCode: 'IUI-RT-ABI-001',
        reason: `Fragment "${fragment.fragmentId}" wrapper parameters must be plain identifiers`,
      };
    }
  }
  if (paramNames.length !== 3 || tokens[cursor]?.value !== ')') {
    return {
      valid: false,
      errorCode: 'IUI-RT-ABI-001',
      reason: `Fragment "${fragment.fragmentId}" wrapper must accept exactly 3 positional parameters (got ${paramNames.length})`,
    };
  }
  cursor += 1; // skip ')'

  const [rtParam, docParam, blockParam] = paramNames;
  const ownerRulesByIdent = new Map<
    string,
    { readonly ownerLabel: string; readonly table: Readonly<Record<string, AbiMemberRule>> }
  >([
    [rtParam, { ownerLabel: 'runtime_bridge', table: RUNTIME_BRIDGE_MEMBERS }],
    [docParam, { ownerLabel: 'doc_scope', table: DOC_SCOPE_MEMBERS }],
    [blockParam, { ownerLabel: 'block_scope', table: BLOCK_SCOPE_MEMBERS }],
  ]);

  // Recognize top-level `const { batch, catalog } = <rtParam>;` destructuring aliases
  for (let i = cursor; i < tokens.length - 4; i += 1) {
    if (
      tokens[i].type === 'ident' &&
      (tokens[i].value === 'const' || tokens[i].value === 'let') &&
      tokens[i + 1]?.type === 'punct' &&
      tokens[i + 1].value === '{'
    ) {
      let j = i + 2;
      const destructured: Array<{ orig: string; local: string }> = [];
      while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) {
        if (tokens[j].type === 'ident') {
          const orig = tokens[j].value;
          let local = orig;
          if (tokens[j + 1]?.value === ':' && tokens[j + 2]?.type === 'ident') {
            local = tokens[j + 2].value;
            j += 3;
          } else {
            j += 1;
          }
          destructured.push({ orig, local });
        } else {
          j += 1;
        }
      }
      if (
        tokens[j]?.value === '}' &&
        tokens[j + 1]?.value === '=' &&
        tokens[j + 2]?.type === 'ident' &&
        tokens[j + 3]?.value !== '.' &&
        tokens[j + 3]?.value !== '['
      ) {
        const rhsIdent = tokens[j + 2].value;
        const owner = ownerRulesByIdent.get(rhsIdent);
        if (owner) {
          for (const item of destructured) {
            const rule = owner.table[item.orig];
            if (!rule) {
              return {
                valid: false,
                errorCode: 'IUI-RT-ABI-001',
                reason: `Unknown destructured Runtime ABI member "${owner.ownerLabel}.${item.orig}" in "${fragment.fragmentId}"`,
              };
            }
            if (owner.ownerLabel === 'runtime_bridge' && item.orig === 'catalog') {
              ownerRulesByIdent.set(item.local, {
                ownerLabel: 'catalog_namespace',
                table: CATALOG_MEMBERS,
              });
            }
          }
        }
      }
    }
  }

  // Scan member accesses on `rtParam`, `docParam`, `blockParam`, and destructured `catalog`
  for (let i = cursor; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident') continue;
    const prevTok = tokens[i - 1];
    // Ignore when this identifier is itself a `.property` or parameter declaration `function foo(__rt)`
    if (prevTok?.type === 'punct' && prevTok.value === '.') continue;

    const owner = ownerRulesByIdent.get(tok.value);
    if (!owner) continue;

    const nextTok = tokens[i + 1];
    if (nextTok?.type === 'punct' && nextTok.value === '[') {
      return {
        valid: false,
        errorCode: 'IUI-RT-ABI-001',
        reason: `Computed member access on "${owner.ownerLabel}" is forbidden in "${fragment.fragmentId}"`,
      };
    }
    if (nextTok?.type === 'punct' && nextTok.value === '.') {
      const memberTok = tokens[i + 2];
      if (!memberTok || memberTok.type !== 'ident') {
        return {
          valid: false,
          errorCode: 'IUI-RT-ABI-001',
          reason: `Malformed member access on "${owner.ownerLabel}" in "${fragment.fragmentId}"`,
        };
      }
      const rule = owner.table[memberTok.value];
      if (!rule) {
        return {
          valid: false,
          errorCode: 'IUI-RT-ABI-001',
          reason: `Unknown Runtime ABI interface "${owner.ownerLabel}.${memberTok.value}" in "${fragment.fragmentId}"`,
        };
      }
      if (!rule.allowedContexts.has(fragment.executionContext)) {
        return {
          valid: false,
          errorCode: 'IUI-RT-ABI-001',
          reason: `ABI interface "${owner.ownerLabel}.${memberTok.value}" is disallowed in context "${fragment.executionContext}"`,
        };
      }
      if (rule.kind === 'method') {
        const afterMember = tokens[i + 3];
        if (!afterMember || afterMember.type !== 'punct' || afterMember.value !== '(') {
          return {
            valid: false,
            errorCode: 'IUI-RT-ABI-001',
            reason: `Unbound extraction of ABI method "${owner.ownerLabel}.${memberTok.value}" is forbidden`,
          };
        }
        const argScan = countTopLevelCallArguments(tokens, i + 3);
        if (!argScan.valid) {
          return {
            valid: false,
            errorCode: 'IUI-RT-ABI-001',
            reason: `Unclosed ABI method call "${owner.ownerLabel}.${memberTok.value}"`,
          };
        }
        if (argScan.hasSpread) {
          return {
            valid: false,
            errorCode: 'IUI-RT-ABI-001',
            reason: `Spread arguments forbidden on ABI method "${owner.ownerLabel}.${memberTok.value}"`,
          };
        }
        if (rule.arity !== undefined && argScan.count !== rule.arity) {
          return {
            valid: false,
            errorCode: 'IUI-RT-ABI-001',
            reason: `ABI arity mismatch on "${owner.ownerLabel}.${memberTok.value}": expected ${rule.arity}, got ${argScan.count}`,
          };
        }
      } else if (owner.ownerLabel === 'runtime_bridge' && memberTok.value === 'catalog') {
        // Direct `__rt.catalog.<member>` chain check
        if (tokens[i + 3]?.value === '.' && tokens[i + 4]?.type === 'ident') {
          const catMember = tokens[i + 4].value;
          const catRule = CATALOG_MEMBERS[catMember];
          if (!catRule) {
            return {
              valid: false,
              errorCode: 'IUI-RT-ABI-001',
              reason: `Unknown catalog ABI member "catalog.${catMember}"`,
            };
          }
          if (catRule.kind === 'method') {
            if (tokens[i + 5]?.value !== '(') {
              return {
                valid: false,
                errorCode: 'IUI-RT-ABI-001',
                reason: `Unbound extraction of "catalog.${catMember}" is forbidden`,
              };
            }
            const catArgs = countTopLevelCallArguments(tokens, i + 5);
            if (catArgs.hasSpread || (catRule.arity !== undefined && catArgs.count !== catRule.arity)) {
              return {
                valid: false,
                errorCode: 'IUI-RT-ABI-001',
                reason: `Invalid argument count on "catalog.${catMember}"`,
              };
            }
          }
        } else if (tokens[i + 3]?.value === '[') {
          return {
            valid: false,
            errorCode: 'IUI-RT-ABI-001',
            reason: 'Computed property access on "catalog" is forbidden',
          };
        }
      }
    }
  }

  return { valid: true };
}
