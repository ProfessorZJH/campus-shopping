/**
 * Offline Reference Lexical & Structural Recognizer for IUI Language Specification v1.0.
 *
 * Strictly test-only, non-executing reference implementation for Phase 01:
 * - Zero production streaming incremental compiler (Phase 02 scope)
 * - Zero JavaScript execution (zero eval / Function / VM)
 * - Byte-level streaming UTF-8 safe (chunk-invariant across all 5 chunking modes)
 * - Zero newline dependency for JS/JSX/Markdown mode transitions
 * - Handles Markdown fenced code, inline code, escapes, raw HTML policy,
 *   :::js [scope="document"|"block"] [block="id"] ... :::,
 *   PascalCase JSX elements, JSXFragment, nested JSX expressions,
 *   streaming auto-close with synthetic markers, and resource caps.
 */

import { StreamingUtf8Decoder } from './utf8_source.mjs';

export const DEFAULT_RESOURCE_LIMITS = Object.freeze({
  maxDocumentBytes: 262144,
  maxJsxDepth: 32,
  maxAstNodes: 2000,
  maxTopLevelBlocks: 64,
  maxJsBlockBytes: 32768,
  maxPropsPerElement: 32,
  maxStateDeclarationsPerBlock: 64,
});

const ACTIVE_DANGEROUS_HTML_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'style',
  'form',
  'meta',
  'link',
  'base',
]);

function isUpperAscii(ch) {
  return ch.length === 1 && ch >= 'A' && ch <= 'Z';
}

function isLowerAscii(ch) {
  return ch.length === 1 && ch >= 'a' && ch <= 'z';
}

function isDigit(ch) {
  return ch.length === 1 && ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  return isUpperAscii(ch) || isLowerAscii(ch) || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

function isPropNameChar(ch) {
  return isIdentPart(ch) || ch === '-';
}

function isHSpace(ch) {
  return ch === ' ' || ch === '\t';
}

function isLineBreak(ch) {
  return ch === '\n' || ch === '\r';
}

function isWhitespace(ch) {
  return isHSpace(ch) || isLineBreak(ch);
}

export function decodeStreamChunks(chunks, streamTermination = 'EOF_NORMAL') {
  const dec = new StreamingUtf8Decoder();
  for (const ch of chunks) {
    dec.push(ch);
  }
  return dec.finish(streamTermination);
}

export function parseDocumentStructure(sourceBuffer, options = {}) {
  const limits = { ...DEFAULT_RESOURCE_LIMITS, ...(options.resourceLimits || {}) };
  const isStreaming = sourceBuffer.streamTermination === 'STREAMING';
  const isTruncated =
    sourceBuffer.streamTermination === 'EOF_TRUNCATED_TOKEN_LIMIT' ||
    sourceBuffer.streamTermination === 'EOF_ABORTED_NETWORK';

  const diagnostics = [];
  const rawItems = [];
  let pendingTailKind = 'NONE';
  let pendingTailStartByte = sourceBuffer.totalBytes;
  let astNodeBudgetCounter = 0;
  let astNodeLimitHit = false;

  const addDiag = (diag) => {
    const idx = diagnostics.length;
    diagnostics.push(diag);
    return idx;
  };

  // Report invalid UTF-8 sequences decoded at byte level
  for (const inv of sourceBuffer.invalidSequences) {
    addDiag({
      code: 'IUI-E101',
      severity: 'error',
      category: 'lexical',
      sourceSpan: sourceBuffer.spanFromBytes(inv.startByte, inv.endByte),
      message: inv.reason,
      recoveryAction: 'isolate_block',
      affectedBlock: null,
      recoverable: true,
    });
  }

  // Enforce maxDocumentBytes
  if (sourceBuffer.totalBytes > limits.maxDocumentBytes) {
    const dIdx = addDiag({
      code: 'IUI-E504',
      severity: 'error',
      category: 'limits',
      sourceSpan: sourceBuffer.spanFromBytes(0, sourceBuffer.totalBytes),
      message: `Document byte size ${sourceBuffer.totalBytes} exceeds maxDocumentBytes (${limits.maxDocumentBytes})`,
      recoveryAction: 'reject_document',
      affectedBlock: null,
      recoverable: false,
    });
    return {
      sourceBuffer,
      limits,
      diagnostics,
      rawItems: [],
      pendingTailKind: 'NONE',
      pendingTailStartByte: sourceBuffer.totalBytes,
      unrecoverableDocumentErrorIdx: dIdx,
    };
  }

  const N = sourceBuffer.length;
  let pos = sourceBuffer.hasBom ? 1 : 0;

  const matchStr = (idx, str) => {
    if (idx + str.length > N) return false;
    for (let k = 0; k < str.length; k += 1) {
      if (sourceBuffer.charAt(idx + k) !== str[k]) return false;
    }
    return true;
  };

  const atLineStart = (idx) => {
    const minStart = sourceBuffer.hasBom ? 1 : 0;
    if (idx <= minStart) return true;
    const prev = sourceBuffer.charAt(idx - 1);
    return prev === '\n' || prev === '\r';
  };

  const checkNodeBudget = (span, blockHint = null) => {
    astNodeBudgetCounter += 1;
    if (astNodeBudgetCounter > limits.maxAstNodes && !astNodeLimitHit) {
      astNodeLimitHit = true;
      addDiag({
        code: 'IUI-E503',
        severity: 'error',
        category: 'limits',
        sourceSpan: span,
        message: `AST node count exceeded maxAstNodes (${limits.maxAstNodes})`,
        recoveryAction: 'isolate_block',
        affectedBlock: blockHint,
        recoverable: true,
      });
      return false;
    }
    return !astNodeLimitHit;
  };

  // Markdown accumulator helpers
  let mdStart = -1;
  let mdContainsFence = false;
  let mdContainsInline = false;
  let mdEscapedHtmlCount = 0;
  let mdDiagRefs = [];
  let mdSyntheticAutoClosed = false;
  let mdCompletionStatus = 'COMMITTED';

  const resetMd = () => {
    mdStart = -1;
    mdContainsFence = false;
    mdContainsInline = false;
    mdEscapedHtmlCount = 0;
    mdDiagRefs = [];
    mdSyntheticAutoClosed = false;
    mdCompletionStatus = 'COMMITTED';
  };

  const flushMd = (endIdx, forceStatus = null) => {
    if (mdStart === -1 || endIdx <= mdStart) {
      resetMd();
      return;
    }
    const raw = sourceBuffer.sliceText(mdStart, endIdx);
    // Section 6 #20: Pure whitespace trivia between blocks does NOT create spurious Markdown nodes
    if (
      raw.trim().length === 0 &&
      !mdContainsFence &&
      !mdContainsInline &&
      mdEscapedHtmlCount === 0 &&
      mdDiagRefs.length === 0
    ) {
      resetMd();
      return;
    }
    const span = sourceBuffer.spanFromIndices(mdStart, endIdx);
    checkNodeBudget(span);
    rawItems.push({
      kind: 'Markdown',
      startIdx: mdStart,
      endIdx,
      sourceSpan: span,
      raw,
      containsFencedCode: mdContainsFence,
      containsInlineCode: mdContainsInline,
      escapedRawHtmlCount: mdEscapedHtmlCount,
      syntheticAutoClosed: mdSyntheticAutoClosed,
      completionStatus: forceStatus || mdCompletionStatus,
      diagnosticRefs: [...mdDiagRefs],
    });
    resetMd();
  };

  const ensureMdStarted = (idx) => {
    if (mdStart === -1) mdStart = idx;
  };

  // Check if at idx we have a valid Markdown fenced code opener (0..3 leading spaces + >=3 ` or ~)
  const matchFenceOpen = (idx) => {
    if (!atLineStart(idx)) return null;
    let i = idx;
    let indent = 0;
    while (i < N && sourceBuffer.charAt(i) === ' ' && indent < 3) {
      i += 1;
      indent += 1;
    }
    if (i >= N) return null;
    const ch = sourceBuffer.charAt(i);
    if (ch !== '`' && ch !== '~') return null;
    let count = 0;
    while (i + count < N && sourceBuffer.charAt(i + count) === ch) {
      count += 1;
    }
    if (count < 3) return null;
    // CommonMark: backtick fence info string cannot contain backticks
    if (ch === '`') {
      let k = i + count;
      while (k < N && !isLineBreak(sourceBuffer.charAt(k))) {
        if (sourceBuffer.charAt(k) === '`') return null;
        k += 1;
      }
    }
    return { fenceChar: ch, fenceLen: count, afterFenceIdx: i + count };
  };

  const matchFenceClose = (idx, fenceChar, minLen) => {
    if (!atLineStart(idx)) return -1;
    let i = idx;
    let indent = 0;
    while (i < N && sourceBuffer.charAt(i) === ' ' && indent < 3) {
      i += 1;
      indent += 1;
    }
    let count = 0;
    while (i + count < N && sourceBuffer.charAt(i + count) === fenceChar) {
      count += 1;
    }
    if (count < minLen) return -1;
    let j = i + count;
    while (j < N && isHSpace(sourceBuffer.charAt(j))) j += 1;
    if (j >= N) return j;
    if (sourceBuffer.charAt(j) === '\r' && j + 1 < N && sourceBuffer.charAt(j + 1) === '\n') {
      return j + 2;
    }
    if (isLineBreak(sourceBuffer.charAt(j))) return j + 1;
    return -1;
  };

  // Check if at idx we have a partial streaming delimiter right at EOF
  const matchTrailingPartialDelimiter = (idx) => {
    if (!isStreaming) return false;
    const tail = sourceBuffer.sliceText(idx, N);
    if (tail.length === 0 || tail.length > 5) return false;
    return (
      tail === ':' ||
      tail === '::' ||
      tail === ':::' ||
      tail === ':::j' ||
      tail === ':::js' ||
      tail === '<'
    );
  };

  // Parse :::js ... ::: block starting at idx
  const parseJsBlock = (startIdx) => {
    let i = startIdx + 5; // after ":::js"
    let scopeMode = 'block';
    let explicitBlockName = null;
    const diagRefs = [];
    let headerInvalid = false;

    // Parse optional header attributes: scope="document"|"block" or block="id"
    while (i < N && isHSpace(sourceBuffer.charAt(i))) {
      const wsStart = i;
      while (i < N && isHSpace(sourceBuffer.charAt(i))) i += 1;
      if (i >= N || isLineBreak(sourceBuffer.charAt(i)) || matchStr(i, ':::')) {
        break;
      }
      // Peek if this looks like scope= or block= header attribute
      if (matchStr(i, 'scope=') || matchStr(i, 'block=')) {
        const attrStart = i;
        const isScope = matchStr(i, 'scope=');
        i += 6;
        if (i < N && sourceBuffer.charAt(i) === '"') {
          i += 1;
          const valStart = i;
          while (i < N && sourceBuffer.charAt(i) !== '"' && !isLineBreak(sourceBuffer.charAt(i))) {
            i += 1;
          }
          if (i < N && sourceBuffer.charAt(i) === '"') {
            const val = sourceBuffer.sliceText(valStart, i);
            i += 1;
            if (isScope) {
              if (val === 'block' || val === 'document') {
                scopeMode = val;
              } else {
                headerInvalid = true;
                diagRefs.push(
                  addDiag({
                    code: 'IUI-E102',
                    severity: 'error',
                    category: 'lexical',
                    sourceSpan: sourceBuffer.spanFromIndices(attrStart, i),
                    message: `Invalid :::js scope attribute "${val}" (allowed: "block" | "document")`,
                    recoveryAction: 'isolate_block',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              }
            } else {
              if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(val)) {
                explicitBlockName = val;
              } else {
                headerInvalid = true;
                diagRefs.push(
                  addDiag({
                    code: 'IUI-E102',
                    severity: 'error',
                    category: 'lexical',
                    sourceSpan: sourceBuffer.spanFromIndices(attrStart, i),
                    message: `Invalid :::js block identifier "${val}"`,
                    recoveryAction: 'isolate_block',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              }
            }
          } else {
            // Unclosed header quote
            if (isStreaming) {
              pendingTailKind = 'JS_UNCLOSED_BLOCK';
              pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
              diagRefs.push(
                addDiag({
                  code: 'IUI-I004',
                  severity: 'info',
                  category: 'streaming',
                  sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
                  message: 'Incomplete :::js header while streaming; execution deferred',
                  recoveryAction: 'defer_execution',
                  affectedBlock: null,
                  recoverable: true,
                }),
              );
            } else {
              diagRefs.push(
                addDiag({
                  code: 'IUI-E102',
                  severity: 'error',
                  category: 'lexical',
                  sourceSpan: sourceBuffer.spanFromIndices(attrStart, i),
                  message: 'Unclosed quote in :::js block header',
                  recoveryAction: 'isolate_block',
                  affectedBlock: null,
                  recoverable: true,
                }),
              );
            }
            return {
              kind: 'JavaScriptBlock',
              startIdx,
              endIdx: N,
              bodyStartIdx: i,
              bodyEndIdx: N,
              sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
              blockScopeMode: scopeMode,
              explicitBlockName,
              closed: false,
              headerInvalid,
              rawCode: '',
              unclosedReason: 'JS_UNCLOSED_BLOCK',
              diagnosticRefs: diagRefs,
            };
          }
        } else if (isStreaming && i >= N) {
          // PENDING_SCOPE_VALUE: stream ended right after "scope=" or "block=" awaiting quoted value
          pendingTailKind = 'JS_UNCLOSED_BLOCK';
          pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
          diagRefs.push(
            addDiag({
              code: 'IUI-I004',
              severity: 'info',
              category: 'streaming',
              sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
              message: 'Incomplete :::js header attribute awaiting quoted value while streaming; execution deferred',
              recoveryAction: 'defer_execution',
              affectedBlock: null,
              recoverable: true,
            }),
          );
          return {
            kind: 'JavaScriptBlock',
            startIdx,
            endIdx: N,
            bodyStartIdx: N,
            bodyEndIdx: N,
            sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
            blockScopeMode: scopeMode,
            explicitBlockName,
            closed: false,
            headerInvalid: false,
            lexicalBoundaryState: 'PENDING_SCOPE_VALUE',
            rawCode: '',
            unclosedReason: 'JS_UNCLOSED_BLOCK',
            diagnosticRefs: diagRefs,
          };
        } else {
          headerInvalid = true;
          diagRefs.push(
            addDiag({
              code: 'IUI-E102',
              severity: 'error',
              category: 'lexical',
              sourceSpan: sourceBuffer.spanFromIndices(attrStart, Math.min(N, i + 1)),
              message: 'Expected quoted value after :::js header attribute',
              recoveryAction: 'isolate_block',
              affectedBlock: null,
              recoverable: true,
            }),
          );
          break;
        }
      } else if (
        isStreaming &&
        i < N &&
        ('scope='.startsWith(sourceBuffer.sliceText(i, N)) || 'block='.startsWith(sourceBuffer.sliceText(i, N)))
      ) {
        // PENDING_BLOCK_HEADER: partial "scope" / "block" header attribute name at end of streaming prefix
        pendingTailKind = 'JS_UNCLOSED_BLOCK';
        pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
        diagRefs.push(
          addDiag({
            code: 'IUI-I004',
            severity: 'info',
            category: 'streaming',
            sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
            message: 'Incomplete :::js block header token while streaming; execution deferred',
            recoveryAction: 'defer_execution',
            affectedBlock: null,
            recoverable: true,
          }),
        );
        return {
          kind: 'JavaScriptBlock',
          startIdx,
          endIdx: N,
          bodyStartIdx: N,
          bodyEndIdx: N,
          sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
          blockScopeMode: scopeMode,
          explicitBlockName,
          closed: false,
          headerInvalid: false,
          lexicalBoundaryState: 'PENDING_BLOCK_HEADER',
          rawCode: '',
          unclosedReason: 'JS_UNCLOSED_BLOCK',
          diagnosticRefs: diagRefs,
        };
      } else {
        // Inline JS body begins right after horizontal whitespace (zero-newline support!)
        i = wsStart + 1;
        break;
      }
    }

    // Consume single trailing newline after header if present
    if (i < N && sourceBuffer.charAt(i) === '\r' && i + 1 < N && sourceBuffer.charAt(i + 1) === '\n') {
      i += 2;
    } else if (i < N && isLineBreak(sourceBuffer.charAt(i))) {
      i += 1;
    }

    const bodyStartIdx = i;
    let state = 'CODE'; // CODE | SINGLE_STR | DOUBLE_STR | TEMPLATE | LINE_COMMENT | BLOCK_COMMENT
    const templateBraceStack = []; // tracks nested { } inside ${...}
    let closed = false;
    let bodyEndIdx = N;
    let blockEndIdx = N;

    while (i < N) {
      const ch = sourceBuffer.charAt(i);
      const next = i + 1 < N ? sourceBuffer.charAt(i + 1) : '';

      if (state === 'CODE') {
        if (templateBraceStack.length === 0 && matchStr(i, ':::') && sourceBuffer.charAt(i + 3) !== ':') {
          closed = true;
          bodyEndIdx = i;
          blockEndIdx = i + 3;
          break;
        }
        if (ch === '/' && next === '/') {
          state = 'LINE_COMMENT';
          i += 2;
          continue;
        }
        if (ch === '/' && next === '*') {
          state = 'BLOCK_COMMENT';
          i += 2;
          continue;
        }
        if (ch === "'") {
          state = 'SINGLE_STR';
          i += 1;
          continue;
        }
        if (ch === '"') {
          state = 'DOUBLE_STR';
          i += 1;
          continue;
        }
        if (ch === '`') {
          state = 'TEMPLATE';
          i += 1;
          continue;
        }
        if (templateBraceStack.length > 0) {
          if (ch === '{') {
            templateBraceStack[templateBraceStack.length - 1] += 1;
          } else if (ch === '}') {
            templateBraceStack[templateBraceStack.length - 1] -= 1;
            if (templateBraceStack[templateBraceStack.length - 1] === 0) {
              templateBraceStack.pop();
              state = 'TEMPLATE';
              i += 1;
              continue;
            }
          }
        }
        i += 1;
      } else if (state === 'LINE_COMMENT') {
        if (ch === '\n' || ch === '\r') {
          state = 'CODE';
        }
        i += 1;
      } else if (state === 'BLOCK_COMMENT') {
        if (ch === '*' && next === '/') {
          state = 'CODE';
          i += 2;
          continue;
        }
        i += 1;
      } else if (state === 'SINGLE_STR') {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === "'") {
          state = 'CODE';
        }
        i += 1;
      } else if (state === 'DOUBLE_STR') {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '"') {
          state = 'CODE';
        }
        i += 1;
      } else if (state === 'TEMPLATE') {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '`') {
          state = 'CODE';
          i += 1;
          continue;
        }
        if (ch === '$' && next === '{') {
          templateBraceStack.push(1);
          state = 'CODE';
          i += 2;
          continue;
        }
        i += 1;
      }
    }

    let unclosedReason = null;
    if (!closed) {
      if (state === 'SINGLE_STR' || state === 'DOUBLE_STR') {
        unclosedReason = 'JS_UNCLOSED_STRING';
      } else if (state === 'TEMPLATE' || templateBraceStack.length > 0) {
        unclosedReason = 'JS_UNCLOSED_TEMPLATE';
      } else if (state === 'BLOCK_COMMENT') {
        unclosedReason = 'JS_UNCLOSED_COMMENT';
      } else {
        unclosedReason = 'JS_UNCLOSED_BLOCK';
      }
      if (isStreaming) {
        pendingTailKind = unclosedReason;
        pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
        diagRefs.push(
          addDiag({
            code: 'IUI-I004',
            severity: 'info',
            category: 'streaming',
            sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
            message: `Incomplete JavaScript block (${unclosedReason}) while streaming; execution strictly deferred`,
            recoveryAction: 'defer_execution',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      } else {
        diagRefs.push(
          addDiag({
            code: isTruncated ? 'IUI-E501' : 'IUI-E401',
            severity: 'error',
            category: isTruncated ? 'recovery' : 'syntax',
            sourceSpan: sourceBuffer.spanFromIndices(startIdx, N),
            message: `Unclosed JavaScript block (${unclosedReason}) at ${sourceBuffer.streamTermination}`,
            recoveryAction: 'isolate_block',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      }
    }

    const rawCode = sourceBuffer.sliceText(bodyStartIdx, bodyEndIdx);
    const jsBytes = sourceBuffer.endByteOf(bodyEndIdx) - sourceBuffer.startByteOf(bodyStartIdx);
    if (jsBytes > limits.maxJsBlockBytes) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E504',
          severity: 'error',
          category: 'limits',
          sourceSpan: sourceBuffer.spanFromIndices(startIdx, blockEndIdx),
          message: `JavaScript block size ${jsBytes}B exceeds maxJsBlockBytes (${limits.maxJsBlockBytes}B)`,
          recoveryAction: 'isolate_block',
          affectedBlock: null,
          recoverable: true,
        }),
      );
    }

    const span = sourceBuffer.spanFromIndices(startIdx, blockEndIdx);
    checkNodeBudget(span);
    return {
      kind: 'JavaScriptBlock',
      startIdx,
      endIdx: blockEndIdx,
      bodyStartIdx,
      bodyEndIdx,
      sourceSpan: span,
      blockScopeMode: scopeMode,
      explicitBlockName,
      closed,
      headerInvalid,
      rawCode,
      unclosedReason,
      diagnosticRefs: diagRefs,
    };
  };

  // Scan a balanced { ... } JS expression inside JSX (respecting strings, templates, comments, nested braces)
  const scanBalancedBraces = (openBraceIdx) => {
    let i = openBraceIdx + 1;
    let depth = 1;
    let state = 'CODE';
    const tmplStack = [];

    while (i < N && depth > 0) {
      const ch = sourceBuffer.charAt(i);
      const next = i + 1 < N ? sourceBuffer.charAt(i + 1) : '';
      if (state === 'CODE') {
        if (ch === '/' && next === '/') {
          state = 'LINE_COMMENT';
          i += 2;
          continue;
        }
        if (ch === '/' && next === '*') {
          state = 'BLOCK_COMMENT';
          i += 2;
          continue;
        }
        if (ch === "'") {
          state = 'SINGLE_STR';
          i += 1;
          continue;
        }
        if (ch === '"') {
          state = 'DOUBLE_STR';
          i += 1;
          continue;
        }
        if (ch === '`') {
          state = 'TEMPLATE';
          i += 1;
          continue;
        }
        if (ch === '{') {
          if (tmplStack.length > 0) {
            tmplStack[tmplStack.length - 1] += 1;
          } else {
            depth += 1;
          }
        } else if (ch === '}') {
          if (tmplStack.length > 0) {
            tmplStack[tmplStack.length - 1] -= 1;
            if (tmplStack[tmplStack.length - 1] === 0) {
              tmplStack.pop();
              state = 'TEMPLATE';
            }
          } else {
            depth -= 1;
            if (depth === 0) {
              return { closed: true, closeIdx: i, exprStartIdx: openBraceIdx + 1, exprEndIdx: i };
            }
          }
        }
        i += 1;
      } else if (state === 'LINE_COMMENT') {
        if (ch === '\n' || ch === '\r') state = 'CODE';
        i += 1;
      } else if (state === 'BLOCK_COMMENT') {
        if (ch === '*' && next === '/') {
          state = 'CODE';
          i += 2;
          continue;
        }
        i += 1;
      } else if (state === 'SINGLE_STR') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === "'") state = 'CODE';
        i += 1;
      } else if (state === 'DOUBLE_STR') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') state = 'CODE';
        i += 1;
      } else if (state === 'TEMPLATE') {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') { state = 'CODE'; i += 1; continue; }
        if (ch === '$' && next === '{') {
          tmplStack.push(1);
          state = 'CODE';
          i += 2;
          continue;
        }
        i += 1;
      }
    }
    return { closed: false, closeIdx: N, exprStartIdx: openBraceIdx + 1, exprEndIdx: N };
  };

  // Recursive JSX Element / Fragment parser with streaming auto-close and depth cap
  const parseJsxNode = (startIdx, depth) => {
    if (depth > limits.maxJsxDepth) {
      // Consume until end of line or matching outer tag sync point
      let scan = startIdx + 1;
      while (scan < N && sourceBuffer.charAt(scan) !== '\n' && sourceBuffer.charAt(scan) !== '\r') {
        scan += 1;
      }
      const span = sourceBuffer.spanFromIndices(startIdx, scan);
      const dIdx = addDiag({
        code: 'IUI-E502',
        severity: 'error',
        category: 'limits',
        sourceSpan: span,
        message: `JSX nesting depth ${depth} exceeds maxJsxDepth (${limits.maxJsxDepth})`,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
      return {
        kind: 'ErrorNode',
        errorCode: 'IUI-E502',
        recoveryAction: 'isolate_block',
        startIdx,
        endIdx: scan,
        sourceSpan: span,
        diagnosticRefs: [dIdx],
      };
    }

    const diagRefs = [];
    // Fragment: <> ... </>
    if (matchStr(startIdx, '<>')) {
      let i = startIdx + 2;
      const children = [];
      let closed = false;
      let syntheticAutoClosed = false;

      while (i < N) {
        if (matchStr(i, '</>')) {
          i += 3;
          closed = true;
          break;
        }
        if (matchStr(i, '</')) {
          if (isStreaming && i + 2 >= N) {
            // PENDING_CLOSING_TAG: stream split right after "</" before ">" of "</>"
            syntheticAutoClosed = true;
            pendingTailKind = 'JSX_UNCLOSED_ELEMENT';
            pendingTailStartByte = sourceBuffer.startByteOf(i);
            i = N;
            break;
          }
          // Unexpected closing tag inside fragment
          let k = i + 2;
          while (k < N && sourceBuffer.charAt(k) !== '>') k += 1;
          if (k < N) k += 1;
          diagRefs.push(
            addDiag({
              code: 'IUI-E202',
              severity: 'error',
              category: 'syntax',
              sourceSpan: sourceBuffer.spanFromIndices(i, k),
              message: `Mismatched closing tag inside JSXFragment (expected "</>")`,
              recoveryAction: 'isolate_block',
              affectedBlock: null,
              recoverable: true,
            }),
          );
          i = k;
          break;
        }
        const childRes = parseJsxChild(i, depth + 1, null);
        if (childRes.node) children.push(childRes.node);
        i = childRes.nextIdx;
        if (childRes.stopParent) break;
      }

      if (!closed) {
        syntheticAutoClosed = true;
        if (isStreaming) {
          if (pendingTailKind === 'NONE') {
            pendingTailKind = 'JSX_UNCLOSED_ELEMENT';
            pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
          }
          diagRefs.push(
            addDiag({
              code: 'IUI-I003',
              severity: 'info',
              category: 'streaming',
              sourceSpan: sourceBuffer.spanFromIndices(i, i),
              message: 'Synthetically auto-closed JSXFragment during streaming preview',
              recoveryAction: 'auto_close_preview',
              affectedBlock: null,
              recoverable: true,
            }),
          );
        } else {
          diagRefs.push(
            addDiag({
              code: isTruncated ? 'IUI-E501' : 'IUI-E201',
              severity: 'error',
              category: isTruncated ? 'recovery' : 'syntax',
              sourceSpan: sourceBuffer.spanFromIndices(startIdx, i),
              message: 'Unclosed JSXFragment at end of input',
              recoveryAction: 'isolate_block',
              affectedBlock: null,
              recoverable: true,
            }),
          );
        }
      }

      const span = sourceBuffer.spanFromIndices(startIdx, i);
      checkNodeBudget(span);
      return {
        kind: 'JSXFragment',
        startIdx,
        endIdx: i,
        sourceSpan: span,
        syntheticAutoClosed,
        closed,
        children,
        diagnosticRefs: diagRefs,
      };
    }

    // Element: <ComponentName ...>
    let i = startIdx + 1;
    const nameStart = i;
    while (i < N && isIdentPart(sourceBuffer.charAt(i))) i += 1;
    const componentName = sourceBuffer.sliceText(nameStart, i);

    // P01-01 Lexical Boundary Confirmation:
    // If stream ends immediately after identifier characters with NO terminating delimiter
    // (whitespace, "/", or ">"), the component name is IDENTIFIER_IN_PROGRESS and MUST NOT
    // trigger premature unknown-component (IUI-E203) rejection.
    if (isStreaming && i >= N) {
      if (pendingTailKind === 'NONE') {
        pendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
      }
      const span = sourceBuffer.spanFromIndices(startIdx, N);
      const dIdx = addDiag({
        code: 'IUI-I003',
        severity: 'info',
        category: 'streaming',
        sourceSpan: span,
        message: `Component identifier "<${componentName}" is still in progress while streaming (IDENTIFIER_IN_PROGRESS)`,
        recoveryAction: 'hold_pending',
        affectedBlock: null,
        recoverable: true,
      });
      return {
        kind: 'PendingNode',
        pendingKind: 'JSX_UNCLOSED_OPEN_TAG',
        lexicalBoundaryState: 'IDENTIFIER_IN_PROGRESS',
        startIdx,
        endIdx: N,
        sourceSpan: span,
        diagnosticRefs: [dIdx],
      };
    }

    const attrs = [];
    const seenPropNames = new Set();
    let selfClosing = false;
    let openTagClosed = false;
    let openTagUnclosedKind = null;

    while (i < N) {
      while (i < N && isWhitespace(sourceBuffer.charAt(i))) i += 1;
      if (i >= N) {
        openTagUnclosedKind = 'JSX_UNCLOSED_OPEN_TAG';
        break;
      }
      if (matchStr(i, '/>')) {
        selfClosing = true;
        openTagClosed = true;
        i += 2;
        break;
      }
      // P01-01 PENDING_SELF_CLOSE: trailing "/" at end of STREAMING chunk awaits ">"
      if (isStreaming && sourceBuffer.charAt(i) === '/' && i + 1 >= N) {
        openTagUnclosedKind = 'JSX_UNCLOSED_OPEN_TAG';
        pendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        pendingTailStartByte = sourceBuffer.startByteOf(i);
        i = N;
        break;
      }
      if (sourceBuffer.charAt(i) === '>') {
        openTagClosed = true;
        i += 1;
        break;
      }

      // Check spread attribute {...x} (forbidden in v1.0)
      if (sourceBuffer.charAt(i) === '{') {
        const brace = scanBalancedBraces(i);
        const span = sourceBuffer.spanFromIndices(i, brace.closed ? brace.closeIdx + 1 : N);
        if (!brace.closed && isStreaming) {
          openTagUnclosedKind = 'JSX_UNCLOSED_EXPRESSION';
          pendingTailKind = 'JSX_UNCLOSED_EXPRESSION';
          pendingTailStartByte = sourceBuffer.startByteOf(i);
          diagRefs.push(
            addDiag({
              code: 'IUI-I004',
              severity: 'info',
              category: 'streaming',
              sourceSpan: span,
              message: 'Incomplete expression inside JSX opening tag while streaming',
              recoveryAction: 'defer_execution',
              affectedBlock: null,
              recoverable: true,
            }),
          );
          i = N;
          break;
        }
        diagRefs.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'component',
            sourceSpan: span,
            message: 'JSX spread attributes ({...props}) are forbidden in IUI Language v1.0',
            recoveryAction: 'drop_prop',
            affectedBlock: null,
            recoverable: true,
          }),
        );
        i = brace.closed ? brace.closeIdx + 1 : N;
        continue;
      }

      // Parse prop name
      const propStart = i;
      if (!isIdentStart(sourceBuffer.charAt(i))) {
        // Unexpected char in open tag
        const badSpan = sourceBuffer.spanFromIndices(i, i + 1);
        diagRefs.push(
          addDiag({
            code: 'IUI-E101',
            severity: 'error',
            category: 'syntax',
            sourceSpan: badSpan,
            message: `Unexpected character "${sourceBuffer.charAt(i)}" inside <${componentName}> opening tag`,
            recoveryAction: 'isolate_block',
            affectedBlock: null,
            recoverable: true,
          }),
        );
        i += 1;
        continue;
      }
      while (i < N && isPropNameChar(sourceBuffer.charAt(i))) i += 1;
      const propName = sourceBuffer.sliceText(propStart, i);

      // Skip optional whitespace before '='
      let afterName = i;
      while (afterName < N && isWhitespace(sourceBuffer.charAt(afterName))) afterName += 1;

      if (afterName >= N && isStreaming) {
        // ATTRIBUTE_NAME_IN_PROGRESS: do NOT fabricate boolean shorthand or reject incomplete prop name at EOF!
        openTagUnclosedKind = 'JSX_UNCLOSED_OPEN_TAG';
        pendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        pendingTailStartByte = sourceBuffer.startByteOf(propStart);
        i = N;
        break;
      }
      // Also handle `<Tag attr /` (pending self-close immediately following a boolean shorthand prop)
      if (isStreaming && afterName < N && sourceBuffer.charAt(afterName) === '/' && afterName + 1 >= N) {
        // propName IS complete before whitespace+/; check if it's a boolean prop, then hold '/' as PENDING_SELF_CLOSE
      }

      let valueKind = 'boolean_shorthand';
      let literalValue = true;
      let exprRaw = null;
      let exprStartIdx = -1;
      let exprEndIdx = -1;
      let propEndIdx = i;
      let attrIncomplete = false;
      const attrDiagRefs = [];

      if (afterName < N && sourceBuffer.charAt(afterName) === '=') {
        let v = afterName + 1;
        while (v < N && isWhitespace(sourceBuffer.charAt(v))) v += 1;
        if (v >= N) {
          openTagUnclosedKind = 'JSX_UNCLOSED_OPEN_TAG';
          attrIncomplete = true;
          valueKind = 'pending';
          literalValue = null;
          propEndIdx = N;
          i = N;
        } else {
          const vc = sourceBuffer.charAt(v);
          if (vc === '"' || vc === "'") {
            const quote = vc;
            const strStart = v + 1;
            let k = strStart;
            while (k < N && sourceBuffer.charAt(k) !== quote) {
              if (sourceBuffer.charAt(k) === '\\' && k + 1 < N) {
                k += 2;
                continue;
              }
              k += 1;
            }
            if (k < N && sourceBuffer.charAt(k) === quote) {
              valueKind = 'string';
              literalValue = sourceBuffer.sliceText(strStart, k);
              propEndIdx = k + 1;
              i = k + 1;
            } else {
              // Unclosed attribute string — NEVER fabricate a fake value!
              openTagUnclosedKind = 'JSX_UNCLOSED_ATTR_STRING';
              attrIncomplete = true;
              valueKind = 'pending';
              literalValue = null;
              propEndIdx = N;
              i = N;
              if (isStreaming) {
                pendingTailKind = 'JSX_UNCLOSED_ATTR_STRING';
                pendingTailStartByte = sourceBuffer.startByteOf(propStart);
                attrDiagRefs.push(
                  addDiag({
                    code: 'IUI-I003',
                    severity: 'info',
                    category: 'streaming',
                    sourceSpan: sourceBuffer.spanFromIndices(propStart, N),
                    message: `Unclosed string attribute "${propName}" while streaming; omitted from preview (zero fabricated value)`,
                    recoveryAction: 'hold_pending',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              } else {
                attrDiagRefs.push(
                  addDiag({
                    code: isTruncated ? 'IUI-E501' : 'IUI-E201',
                    severity: 'error',
                    category: isTruncated ? 'recovery' : 'syntax',
                    sourceSpan: sourceBuffer.spanFromIndices(propStart, N),
                    message: `Unclosed string attribute "${propName}" on <${componentName}>`,
                    recoveryAction: 'isolate_block',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              }
            }
          } else if (vc === '{') {
            const brace = scanBalancedBraces(v);
            if (brace.closed) {
              valueKind = 'expression';
              literalValue = null;
              exprStartIdx = brace.exprStartIdx;
              exprEndIdx = brace.exprEndIdx;
              exprRaw = sourceBuffer.sliceText(exprStartIdx, exprEndIdx);
              propEndIdx = brace.closeIdx + 1;
              i = brace.closeIdx + 1;
            } else {
              openTagUnclosedKind = 'JSX_UNCLOSED_EXPRESSION';
              attrIncomplete = true;
              valueKind = 'pending';
              literalValue = null;
              exprStartIdx = brace.exprStartIdx;
              exprEndIdx = N;
              exprRaw = sourceBuffer.sliceText(exprStartIdx, N);
              propEndIdx = N;
              i = N;
              if (isStreaming) {
                pendingTailKind = 'JSX_UNCLOSED_EXPRESSION';
                pendingTailStartByte = sourceBuffer.startByteOf(propStart);
                attrDiagRefs.push(
                  addDiag({
                    code: 'IUI-I004',
                    severity: 'info',
                    category: 'streaming',
                    sourceSpan: sourceBuffer.spanFromIndices(propStart, N),
                    message: `Unclosed expression attribute "${propName}" while streaming; execution strictly deferred`,
                    recoveryAction: 'defer_execution',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              } else {
                attrDiagRefs.push(
                  addDiag({
                    code: isTruncated ? 'IUI-E501' : 'IUI-E201',
                    severity: 'error',
                    category: isTruncated ? 'recovery' : 'syntax',
                    sourceSpan: sourceBuffer.spanFromIndices(propStart, N),
                    message: `Unclosed expression attribute "${propName}" on <${componentName}>`,
                    recoveryAction: 'isolate_block',
                    affectedBlock: null,
                    recoverable: true,
                  }),
                );
              }
            }
          } else {
            // Unquoted attribute value (invalid JSX)
            let k = v;
            while (k < N && !isWhitespace(sourceBuffer.charAt(k)) && sourceBuffer.charAt(k) !== '>' && !matchStr(k, '/>')) {
              k += 1;
            }
            attrDiagRefs.push(
              addDiag({
                code: 'IUI-E204',
                severity: 'error',
                category: 'syntax',
                sourceSpan: sourceBuffer.spanFromIndices(propStart, k),
                message: `Attribute "${propName}" must use quoted string or {expression} value`,
                recoveryAction: 'drop_prop',
                affectedBlock: null,
                recoverable: true,
              }),
            );
            valueKind = 'string';
            literalValue = sourceBuffer.sliceText(v, k);
            propEndIdx = k;
            i = k;
          }
        }
      }

      if (seenPropNames.has(propName)) {
        attrDiagRefs.push(
          addDiag({
            code: 'IUI-E205',
            severity: 'error',
            category: 'component',
            sourceSpan: sourceBuffer.spanFromIndices(propStart, propEndIdx),
            message: `Duplicate attribute "${propName}" on <${componentName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      } else {
        seenPropNames.add(propName);
      }

      attrs.push({
        name: propName,
        valueKind,
        literalValue,
        exprRaw,
        exprStartIdx,
        exprEndIdx,
        incomplete: attrIncomplete,
        sourceSpan: sourceBuffer.spanFromIndices(propStart, propEndIdx),
        diagnosticRefs: attrDiagRefs,
      });

      if (attrIncomplete) break;
    }

    if (attrs.length > limits.maxPropsPerElement) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E204',
          severity: 'error',
          category: 'limits',
          sourceSpan: sourceBuffer.spanFromIndices(startIdx, i),
          message: `<${componentName}> prop count ${attrs.length} exceeds maxPropsPerElement (${limits.maxPropsPerElement})`,
          recoveryAction: 'isolate_block',
          affectedBlock: null,
          recoverable: true,
        }),
      );
    }

    const children = [];
    let closed = selfClosing;
    let syntheticAutoClosed = false;

    if (!openTagClosed) {
      syntheticAutoClosed = true;
      if (isStreaming) {
        if (pendingTailKind === 'NONE') {
          pendingTailKind = openTagUnclosedKind || 'JSX_UNCLOSED_OPEN_TAG';
          pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
        }
        diagRefs.push(
          addDiag({
            code: 'IUI-I003',
            severity: 'info',
            category: 'streaming',
            sourceSpan: sourceBuffer.spanFromIndices(i, i),
            message: `Synthetically auto-closed incomplete opening tag <${componentName}> during streaming`,
            recoveryAction: 'auto_close_preview',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      } else {
        diagRefs.push(
          addDiag({
            code: isTruncated ? 'IUI-E501' : 'IUI-E201',
            severity: 'error',
            category: isTruncated ? 'recovery' : 'syntax',
            sourceSpan: sourceBuffer.spanFromIndices(startIdx, i),
            message: `Unclosed opening tag <${componentName}> at ${sourceBuffer.streamTermination}`,
            recoveryAction: 'isolate_block',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      }
    } else if (!selfClosing) {
      while (i < N) {
        if (matchStr(i, '</')) {
          let k = i + 2;
          const closeNameStart = k;
          while (k < N && isIdentPart(sourceBuffer.charAt(k))) k += 1;
          const closeName = sourceBuffer.sliceText(closeNameStart, k);
          while (k < N && isWhitespace(sourceBuffer.charAt(k))) k += 1;
          if (k >= N && isStreaming) {
            // Partial closing tag like "</Ca" while streaming
            syntheticAutoClosed = true;
            pendingTailKind = 'JSX_UNCLOSED_ELEMENT';
            pendingTailStartByte = sourceBuffer.startByteOf(i);
            i = N;
            break;
          }
          if (k < N && sourceBuffer.charAt(k) === '>') {
            k += 1;
            if (closeName === componentName) {
              closed = true;
              i = k;
              break;
            }
            // Mismatched closing tag
            diagRefs.push(
              addDiag({
                code: 'IUI-E202',
                severity: 'error',
                category: 'syntax',
                sourceSpan: sourceBuffer.spanFromIndices(i, k),
                message: `Mismatched closing tag </${closeName}> for <${componentName}>`,
                recoveryAction: 'isolate_block',
                affectedBlock: null,
                recoverable: true,
              }),
            );
            i = k;
            break;
          }
          diagRefs.push(
            addDiag({
              code: 'IUI-E202',
              severity: 'error',
              category: 'syntax',
              sourceSpan: sourceBuffer.spanFromIndices(i, Math.min(N, k + 1)),
              message: `Malformed closing tag inside <${componentName}>`,
              recoveryAction: 'isolate_block',
              affectedBlock: null,
              recoverable: true,
            }),
          );
          i = Math.min(N, k + 1);
          break;
        }

        const childRes = parseJsxChild(i, depth + 1, componentName);
        if (childRes.node) children.push(childRes.node);
        i = childRes.nextIdx;
        if (childRes.stopParent) break;
      }

      if (!closed) {
        syntheticAutoClosed = true;
        if (isStreaming) {
          if (pendingTailKind === 'NONE') {
            pendingTailKind = 'JSX_UNCLOSED_ELEMENT';
            pendingTailStartByte = sourceBuffer.startByteOf(startIdx);
          }
          diagRefs.push(
            addDiag({
              code: 'IUI-I003',
              severity: 'info',
              category: 'streaming',
              sourceSpan: sourceBuffer.spanFromIndices(i, i),
              message: `Synthetically auto-closed <${componentName}> during streaming preview`,
              recoveryAction: 'auto_close_preview',
              affectedBlock: null,
              recoverable: true,
            }),
          );
        } else {
          // Only add IUI-E201 if no tag mismatch already reported on this element
          const hasMismatch = diagRefs.some((idx) => diagnostics[idx].code === 'IUI-E202');
          if (!hasMismatch) {
            diagRefs.push(
              addDiag({
                code: isTruncated ? 'IUI-E501' : 'IUI-E201',
                severity: 'error',
                category: isTruncated ? 'recovery' : 'syntax',
                sourceSpan: sourceBuffer.spanFromIndices(startIdx, i),
                message: `Unclosed JSX element <${componentName}> at ${sourceBuffer.streamTermination}`,
                recoveryAction: 'isolate_block',
                affectedBlock: null,
                recoverable: true,
              }),
            );
          }
        }
      }
    }

    const span = sourceBuffer.spanFromIndices(startIdx, i);
    checkNodeBudget(span);
    return {
      kind: 'JSXElement',
      componentName,
      selfClosing,
      openTagClosed,
      closed,
      syntheticAutoClosed,
      startIdx,
      endIdx: i,
      sourceSpan: span,
      attrs,
      children,
      diagnosticRefs: diagRefs,
    };
  };

  const parseJsxChild = (idx, depth, parentComponentName) => {
    const ch = sourceBuffer.charAt(idx);
    // Child JSX element or fragment
    if (ch === '<') {
      if (matchStr(idx, '<>') || (idx + 1 < N && isUpperAscii(sourceBuffer.charAt(idx + 1)))) {
        const el = parseJsxNode(idx, depth);
        return { node: el, nextIdx: el.endIdx, stopParent: false };
      }
      if (idx + 1 >= N && isStreaming) {
        pendingTailKind = 'DELIMITER_PREFIX';
        pendingTailStartByte = sourceBuffer.startByteOf(idx);
        const dIdx = addDiag({
          code: 'IUI-I002',
          severity: 'info',
          category: 'streaming',
          sourceSpan: sourceBuffer.spanFromIndices(idx, N),
          message: 'Pending "<" delimiter inside JSX children while streaming',
          recoveryAction: 'hold_pending',
          affectedBlock: null,
          recoverable: true,
        });
        return {
          node: {
            kind: 'PendingNode',
            pendingKind: 'DELIMITER_PREFIX',
            lexicalBoundaryState: 'PENDING_DELIMITER',
            startIdx: idx,
            endIdx: N,
            sourceSpan: sourceBuffer.spanFromIndices(idx, N),
            diagnosticRefs: [dIdx],
          },
          nextIdx: N,
          stopParent: true,
        };
      }
      // Raw lowercase HTML tag inside JSX (e.g. <div>...</div> or <script>...</script>)
      if (idx + 1 < N && isLowerAscii(sourceBuffer.charAt(idx + 1))) {
        let k = idx + 1;
        while (k < N && sourceBuffer.charAt(k) !== '>') k += 1;
        if (k < N) k += 1;
        const tagSlice = sourceBuffer.sliceText(idx + 1, Math.min(k, idx + 20)).split(/[\s/>]/)[0].toLowerCase();
        const isSelfClose = k >= 2 && matchStr(k - 2, '/>');
        let isolateEnd = k;
        if (!isSelfClose) {
          const closeSeq = `</${tagSlice}>`;
          let scan = k;
          while (scan < N) {
            if (sourceBuffer.sliceText(scan, Math.min(N, scan + closeSeq.length)).toLowerCase() === closeSeq) {
              isolateEnd = scan + closeSeq.length;
              break;
            }
            scan += 1;
          }
        }
        const isDanger = ACTIVE_DANGEROUS_HTML_TAGS.has(tagSlice);
        const code = isDanger ? 'IUI-E405' : 'IUI-E203';
        const dIdx = addDiag({
          code,
          severity: 'error',
          category: isDanger ? 'security' : 'component',
          sourceSpan: sourceBuffer.spanFromIndices(idx, isolateEnd),
          message: isDanger
            ? `Disallowed raw HTML tag <${tagSlice}> inside JSX`
            : `Raw lowercase HTML tag <${tagSlice}> is not an allowed PascalCase atomic component`,
          recoveryAction: 'isolate_node',
          affectedBlock: null,
          recoverable: true,
        });
        return {
          node: {
            kind: 'ErrorNode',
            errorCode: code,
            recoveryAction: 'isolate_node',
            startIdx: idx,
            endIdx: isolateEnd,
            sourceSpan: sourceBuffer.spanFromIndices(idx, isolateEnd),
            diagnosticRefs: [dIdx],
          },
          nextIdx: isolateEnd,
          stopParent: false,
        };
      }
      // Stray raw '<' inside JSX children (not '<>', not '<Upper', not '<lower', not streaming EOF)
      const dIdx = addDiag({
        code: 'IUI-E101',
        severity: 'error',
        category: 'syntax',
        sourceSpan: sourceBuffer.spanFromIndices(idx, idx + 1),
        message: 'Unexpected raw "<" inside JSX children (use {\'<\'} expression instead)',
        recoveryAction: 'isolate_node',
        affectedBlock: null,
        recoverable: true,
      });
      return {
        node: {
          kind: 'ErrorNode',
          errorCode: 'IUI-E101',
          recoveryAction: 'isolate_node',
          startIdx: idx,
          endIdx: idx + 1,
          sourceSpan: sourceBuffer.spanFromIndices(idx, idx + 1),
          diagnosticRefs: [dIdx],
        },
        nextIdx: idx + 1,
        stopParent: false,
      };
    }

    // JSX expression container { ... } or comment {/* ... */}
    if (ch === '{') {
      const brace = scanBalancedBraces(idx);
      if (!brace.closed) {
        if (isStreaming) {
          pendingTailKind = 'JSX_UNCLOSED_EXPRESSION';
          pendingTailStartByte = sourceBuffer.startByteOf(idx);
          const dIdx = addDiag({
            code: 'IUI-I004',
            severity: 'info',
            category: 'streaming',
            sourceSpan: sourceBuffer.spanFromIndices(idx, N),
            message: 'Unclosed JSX child expression while streaming; execution strictly deferred',
            recoveryAction: 'defer_execution',
            affectedBlock: null,
            recoverable: true,
          });
          return {
            node: {
              kind: 'PendingNode',
              pendingKind: 'JSX_UNCLOSED_EXPRESSION',
              startIdx: idx,
              endIdx: N,
              sourceSpan: sourceBuffer.spanFromIndices(idx, N),
              diagnosticRefs: [dIdx],
            },
            nextIdx: N,
            stopParent: true,
          };
        }
        const code = isTruncated ? 'IUI-E501' : 'IUI-E201';
        const dIdx = addDiag({
          code,
          severity: 'error',
          category: isTruncated ? 'recovery' : 'syntax',
          sourceSpan: sourceBuffer.spanFromIndices(idx, N),
          message: `Unclosed JSX expression inside <${parentComponentName || 'Fragment'}>`,
          recoveryAction: 'isolate_block',
          affectedBlock: null,
          recoverable: true,
        });
        return {
          node: {
            kind: 'ErrorNode',
            errorCode: code,
            recoveryAction: 'isolate_block',
            startIdx: idx,
            endIdx: N,
            sourceSpan: sourceBuffer.spanFromIndices(idx, N),
            diagnosticRefs: [dIdx],
          },
          nextIdx: N,
          stopParent: true,
        };
      }

      const exprRaw = sourceBuffer.sliceText(brace.exprStartIdx, brace.exprEndIdx);
      const trimmed = exprRaw.trim();
      // Empty JSX comment {/* ... */} -> skip cleanly
      if (trimmed.startsWith('/*') && trimmed.endsWith('*/') && trimmed.indexOf('*/') === trimmed.length - 2) {
        return { node: null, nextIdx: brace.closeIdx + 1, stopParent: false };
      }
      if (trimmed.length === 0) {
        return { node: null, nextIdx: brace.closeIdx + 1, stopParent: false };
      }
      const span = sourceBuffer.spanFromIndices(idx, brace.closeIdx + 1);
      checkNodeBudget(span);
      return {
        node: {
          kind: 'Expression',
          startIdx: idx,
          endIdx: brace.closeIdx + 1,
          exprStartIdx: brace.exprStartIdx,
          exprEndIdx: brace.exprEndIdx,
          raw: exprRaw,
          sourceSpan: span,
          diagnosticRefs: [],
        },
        nextIdx: brace.closeIdx + 1,
        stopParent: false,
      };
    }

    // JSXText up to next '<' or '{'
    const textStart = idx;
    let k = idx;
    while (k < N && sourceBuffer.charAt(k) !== '<' && sourceBuffer.charAt(k) !== '{') {
      k += 1;
    }
    const rawText = sourceBuffer.sliceText(textStart, k);
    // Preserve non-empty text (or single space if meaningful); drop pure indentation-only newline whitespace
    if (/^\s*[\r\n]\s*$/.test(rawText)) {
      return { node: null, nextIdx: k, stopParent: false };
    }
    const span = sourceBuffer.spanFromIndices(textStart, k);
    checkNodeBudget(span);
    return {
      node: {
        kind: 'Text',
        value: rawText,
        startIdx: textStart,
        endIdx: k,
        sourceSpan: span,
        diagnosticRefs: [],
      },
      nextIdx: k,
      stopParent: false,
    };
  };

  // Main Top-Level Streaming Lexer Loop (MODE_MARKDOWN)
  while (pos < N) {
    // 1. Markdown fenced code block at line start
    const fence = matchFenceOpen(pos);
    if (fence) {
      ensureMdStarted(pos);
      mdContainsFence = true;
      // Advance past info line
      let i = fence.afterFenceIdx;
      while (i < N && !isLineBreak(sourceBuffer.charAt(i))) i += 1;
      if (i < N && sourceBuffer.charAt(i) === '\r' && i + 1 < N && sourceBuffer.charAt(i + 1) === '\n') {
        i += 2;
      } else if (i < N) {
        i += 1;
      }
      let fenceClosed = false;
      while (i < N) {
        const closeEnd = matchFenceClose(i, fence.fenceChar, fence.fenceLen);
        if (closeEnd !== -1) {
          i = closeEnd;
          fenceClosed = true;
          break;
        }
        while (i < N && !isLineBreak(sourceBuffer.charAt(i))) i += 1;
        if (i < N && sourceBuffer.charAt(i) === '\r' && i + 1 < N && sourceBuffer.charAt(i + 1) === '\n') {
          i += 2;
        } else if (i < N) {
          i += 1;
        }
      }
      if (!fenceClosed) {
        mdSyntheticAutoClosed = true;
        if (isStreaming) {
          pendingTailKind = 'MARKDOWN_UNCLOSED_FENCE';
          pendingTailStartByte = sourceBuffer.startByteOf(pos);
          mdCompletionStatus = 'PREVIEWABLE';
        } else {
          mdCompletionStatus = 'RECOVERABLE';
          mdDiagRefs.push(
            addDiag({
              code: 'IUI-W102',
              severity: 'warning',
              category: 'syntax',
              sourceSpan: sourceBuffer.spanFromIndices(pos, N),
              message: 'Unclosed Markdown fenced code block at end of input; synthetically auto-closed',
              recoveryAction: 'auto_close_preview',
              affectedBlock: null,
              recoverable: true,
            }),
          );
        }
      }
      pos = i;
      continue;
    }

    // 2. Markdown inline code span (`...`)
    if (sourceBuffer.charAt(pos) === '`') {
      ensureMdStarted(pos);
      mdContainsInline = true;
      let tickLen = 0;
      while (pos + tickLen < N && sourceBuffer.charAt(pos + tickLen) === '`') tickLen += 1;
      let i = pos + tickLen;
      let foundClose = false;
      while (i < N) {
        if (sourceBuffer.charAt(i) === '`') {
          let run = 0;
          while (i + run < N && sourceBuffer.charAt(i + run) === '`') run += 1;
          if (run === tickLen) {
            i += run;
            foundClose = true;
            break;
          }
          i += run;
        } else {
          i += 1;
        }
      }
      if (!foundClose && isStreaming) {
        pendingTailKind = 'MARKDOWN_INLINE';
        pendingTailStartByte = sourceBuffer.startByteOf(pos);
        mdCompletionStatus = 'PREVIEWABLE';
      }
      pos = i;
      continue;
    }

    // 3. Backslash escapes (\:::js, \:::, \<Component, \<>, \\, \`)
    if (sourceBuffer.charAt(pos) === '\\') {
      ensureMdStarted(pos);
      if (matchStr(pos, '\\:::js')) { pos += 6; continue; }
      if (matchStr(pos, '\\:::')) { pos += 4; continue; }
      if (matchStr(pos, '\\<>')) { pos += 3; continue; }
      if (pos + 2 < N && sourceBuffer.charAt(pos + 1) === '<' && isUpperAscii(sourceBuffer.charAt(pos + 2))) {
        pos += 3;
        continue;
      }
      if (pos + 1 < N) { pos += 2; continue; }
      pos += 1;
      continue;
    }

    // 4. Streaming trailing partial delimiter holdback
    if (matchTrailingPartialDelimiter(pos)) {
      flushMd(pos, 'COMMITTED');
      pendingTailKind = 'DELIMITER_PREFIX';
      pendingTailStartByte = sourceBuffer.startByteOf(pos);
      const span = sourceBuffer.spanFromIndices(pos, N);
      const dIdx = addDiag({
        code: 'IUI-I002',
        severity: 'info',
        category: 'streaming',
        sourceSpan: span,
        message: `Held trailing partial delimiter "${sourceBuffer.sliceText(pos, N)}" pending next chunk`,
        recoveryAction: 'hold_pending',
        affectedBlock: null,
        recoverable: true,
      });
      rawItems.push({
        kind: 'PendingNode',
        pendingKind: 'DELIMITER_PREFIX',
        lexicalBoundaryState: 'PENDING_DELIMITER',
        startIdx: pos,
        endIdx: N,
        sourceSpan: span,
        diagnosticRefs: [dIdx],
      });
      pos = N;
      break;
    }

    // 5. :::js delimited JavaScript logic block
    if (matchStr(pos, ':::js') && (pos + 5 >= N || !isIdentPart(sourceBuffer.charAt(pos + 5)) && sourceBuffer.charAt(pos + 5) !== '-')) {
      flushMd(pos, 'COMMITTED');
      const jsNode = parseJsBlock(pos);
      rawItems.push(jsNode);
      pos = jsNode.endIdx;
      continue;
    }

    // 6. Legacy :::iui / :::end or stray ::: outside JS block -> IUI-E102
    if (matchStr(pos, ':::')) {
      flushMd(pos, 'COMMITTED');
      let k = pos + 3;
      while (k < N && (isIdentPart(sourceBuffer.charAt(k)) || sourceBuffer.charAt(k) === '-')) k += 1;
      const tok = sourceBuffer.sliceText(pos, k);
      const span = sourceBuffer.spanFromIndices(pos, k);
      const dIdx = addDiag({
        code: 'IUI-E102',
        severity: 'error',
        category: 'lexical',
        sourceSpan: span,
        message: `Invalid block boundary delimiter "${tok}" outside JavaScript block (use ":::js ... :::" or escape with "\\${tok}")`,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
      rawItems.push({
        kind: 'ErrorNode',
        errorCode: 'IUI-E102',
        recoveryAction: 'isolate_block',
        startIdx: pos,
        endIdx: k,
        sourceSpan: span,
        diagnosticRefs: [dIdx],
      });
      pos = k;
      continue;
    }

    // 7. '<' handling: Autolink vs JSX Fragment/Element vs Raw HTML vs plain math '<'
    if (sourceBuffer.charAt(pos) === '<') {
      // 7a. Autolink <https://...> / <http://...> / <mailto:...>
      if (matchStr(pos, '<https://') || matchStr(pos, '<http://') || matchStr(pos, '<mailto:')) {
        ensureMdStarted(pos);
        let k = pos + 1;
        while (k < N && sourceBuffer.charAt(k) !== '>' && !isWhitespace(sourceBuffer.charAt(k))) k += 1;
        if (k < N && sourceBuffer.charAt(k) === '>') k += 1;
        pos = k;
        continue;
      }

      // 7b. Top-level JSX Fragment <> or PascalCase <ComponentName
      if (matchStr(pos, '<>') || (pos + 1 < N && isUpperAscii(sourceBuffer.charAt(pos + 1)))) {
        flushMd(pos, 'COMMITTED');
        const jsxNode = parseJsxNode(pos, 1);
        rawItems.push(jsxNode);
        pos = jsxNode.endIdx;
        continue;
      }

      // 7c. Raw lowercase HTML tag in Markdown (</?lowercase...>)
      const isCloseHtml = pos + 2 < N && sourceBuffer.charAt(pos + 1) === '/' && isLowerAscii(sourceBuffer.charAt(pos + 2));
      const isOpenHtml = pos + 1 < N && isLowerAscii(sourceBuffer.charAt(pos + 1));
      if (isOpenHtml || isCloseHtml) {
        let k = pos + (isCloseHtml ? 2 : 1);
        const tagStart = k;
        while (k < N && (isLowerAscii(sourceBuffer.charAt(k)) || isUpperAscii(sourceBuffer.charAt(k)) || isDigit(sourceBuffer.charAt(k)) || sourceBuffer.charAt(k) === '-')) {
          k += 1;
        }
        const tagName = sourceBuffer.sliceText(tagStart, k).toLowerCase();
        // Verify tag boundary followed by whitespace, '/', or '>'
        if (k < N && (isWhitespace(sourceBuffer.charAt(k)) || sourceBuffer.charAt(k) === '/' || sourceBuffer.charAt(k) === '>')) {
          let closeBracket = k;
          while (closeBracket < N && sourceBuffer.charAt(closeBracket) !== '>') closeBracket += 1;
          if (closeBracket < N && sourceBuffer.charAt(closeBracket) === '>') {
            const tagEnd = closeBracket + 1;
            if (ACTIVE_DANGEROUS_HTML_TAGS.has(tagName)) {
              flushMd(pos, 'COMMITTED');
              // If opening dangerous tag like <script>...</script>, also consume matching closing tag to isolate raw payload
              let isolateEnd = tagEnd;
              if (!isCloseHtml && !matchStr(tagEnd - 2, '/>')) {
                const closeSeq = `</${tagName}>`;
                let scan = tagEnd;
                while (scan < N) {
                  if (sourceBuffer.sliceText(scan, Math.min(N, scan + closeSeq.length)).toLowerCase() === closeSeq) {
                    isolateEnd = scan + closeSeq.length;
                    break;
                  }
                  scan += 1;
                }
              }
              const span = sourceBuffer.spanFromIndices(pos, isolateEnd);
              const dIdx = addDiag({
                code: 'IUI-E405',
                severity: 'error',
                category: 'security',
                sourceSpan: span,
                message: `Disallowed raw active HTML tag <${tagName}> in Markdown; execution blocked`,
                recoveryAction: 'isolate_block',
                affectedBlock: null,
                recoverable: true,
              });
              rawItems.push({
                kind: 'ErrorNode',
                errorCode: 'IUI-E405',
                recoveryAction: 'isolate_block',
                startIdx: pos,
                endIdx: isolateEnd,
                sourceSpan: span,
                diagnosticRefs: [dIdx],
              });
              pos = isolateEnd;
              continue;
            }
            // Benign HTML tag in Markdown -> keep in Markdown as escaped text + warning IUI-W101
            ensureMdStarted(pos);
            mdEscapedHtmlCount += 1;
            mdDiagRefs.push(
              addDiag({
                code: 'IUI-W101',
                severity: 'warning',
                category: 'security',
                sourceSpan: sourceBuffer.spanFromIndices(pos, tagEnd),
                message: `Benign raw HTML tag <${tagName}> in Markdown is escaped as plain text (never executed)`,
                recoveryAction: 'escape_as_text',
                affectedBlock: null,
                recoverable: true,
              }),
            );
            pos = tagEnd;
            continue;
          }
        }
      }
    }

    // Default: plain Markdown scalar
    ensureMdStarted(pos);
    pos += 1;
  }

  // Flush trailing Markdown
  if (mdStart !== -1) {
    // Trailing Markdown while streaming: if no unclosed fence/inline, it's PREVIEWABLE (more chars may append)
    const status = isStreaming
      ? (mdCompletionStatus === 'COMMITTED' ? 'PREVIEWABLE' : mdCompletionStatus)
      : mdCompletionStatus;
    flushMd(N, status);
  }

  // Handle incomplete trailing UTF-8 sequence during streaming
  if (sourceBuffer.hasIncompleteUtf8Tail && isStreaming) {
    pendingTailKind = 'UTF8_INCOMPLETE_SEQUENCE';
    pendingTailStartByte = sourceBuffer.incompleteUtf8StartByte;
    const span = sourceBuffer.spanFromBytes(sourceBuffer.incompleteUtf8StartByte, sourceBuffer.totalBytes);
    const dIdx = addDiag({
      code: 'IUI-I001',
      severity: 'info',
      category: 'streaming',
      sourceSpan: span,
      message: 'Trailing incomplete UTF-8 multibyte sequence held pending next byte chunk',
      recoveryAction: 'hold_pending',
      affectedBlock: null,
      recoverable: true,
    });
    rawItems.push({
      kind: 'PendingNode',
      pendingKind: 'UTF8_INCOMPLETE_SEQUENCE',
      lexicalBoundaryState: 'UTF8_INCOMPLETE_SEQUENCE',
      startIdx: N,
      endIdx: N,
      sourceSpan: span,
      diagnosticRefs: [dIdx],
    });
  }

  // Enforce maxTopLevelBlocks
  if (rawItems.length > limits.maxTopLevelBlocks) {
    addDiag({
      code: 'IUI-E503',
      severity: 'error',
      category: 'limits',
      sourceSpan: sourceBuffer.spanFromBytes(0, sourceBuffer.totalBytes),
      message: `Top-level block count ${rawItems.length} exceeds maxTopLevelBlocks (${limits.maxTopLevelBlocks})`,
      recoveryAction: 'isolate_block',
      affectedBlock: null,
      recoverable: true,
    });
  }

  return {
    sourceBuffer,
    limits,
    diagnostics,
    rawItems,
    pendingTailKind,
    pendingTailStartByte,
    unrecoverableDocumentErrorIdx: -1,
  };
}
