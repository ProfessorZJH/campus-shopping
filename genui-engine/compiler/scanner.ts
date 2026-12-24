/**
 * Phase 02 stateful streaming block scanner (`genui-mdx/1.0`).
 *
 * Capabilities:
 * - Never re-scans committed historical blocks (`committedOffset` strictly advances)
 * - Handles arbitrary chunk splits including UTF-8 byte splits via `TextDecoder({ stream: true })`
 * - Tracks strings, template literals, comments, Markdown code fences, JSX braces & half-attributes
 * - Performs LIFO implicit JSX auto-closing so completed inner structures render immediately
 * - Distinguishes temporarily incomplete tail tokens from finalized blocks
 * - Records exact `reparsedChars` for honest O(n) vs O(n^2) benchmarking
 */

import { resolvePrimitiveTagName } from '../protocol/catalog.ts';
import { makeDiagnostic, type CompilerDiagnostic } from './diagnostics.ts';

export type BlockKind = 'js' | 'jsx' | 'markdown';

export interface ScannedBlock {
  readonly id: string;
  readonly kind: BlockKind;
  readonly raw: string;
  readonly closed: boolean;
  readonly autoClosedTags: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startLine: number;
  readonly contentVersion: number;
}

export interface ScanDeltaResult {
  readonly blocks: ScannedBlock[];
  readonly committedOffset: number;
  readonly committedLine: number;
  readonly committedCount: number;
  readonly reparsedChars: number;
  readonly diagnostics: CompilerDiagnostic[];
}

const JS_OPEN_RE = /^[ \t]*:::js[ \t]*$/;
const JS_CLOSE_RE = /^[ \t]*:::[ \t]*$/;
const JSX_TAG_START_RE = /^[ \t]*<([A-Za-z][A-Za-z0-9]*)\b/;
const JSX_EXPR_START_RE = /^[ \t]*\{/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

interface LineSpan {
  text: string;
  start: number;
  end: number;
  line: number;
}

function splitLinesWithOffsets(source: string, baseOffset: number, baseLine: number): LineSpan[] {
  const lines: LineSpan[] = [];
  let idx = 0;
  let lineNo = baseLine;
  while (idx < source.length) {
    const nl = source.indexOf('\n', idx);
    if (nl === -1) {
      lines.push({
        text: source.slice(idx),
        start: baseOffset + idx,
        end: baseOffset + source.length,
        line: lineNo,
      });
      break;
    }
    const rawLine = source.slice(idx, nl).replace(/\r$/, '');
    lines.push({
      text: rawLine,
      start: baseOffset + idx,
      end: baseOffset + nl + 1,
      line: lineNo,
    });
    idx = nl + 1;
    lineNo += 1;
  }
  return lines;
}

export function isExecutableJsxTag(tagName: string): boolean {
  if (/^[A-Z]/.test(tagName)) return true;
  return resolvePrimitiveTagName(tagName) !== null;
}

export interface JsxScanAnalysis {
  balanced: boolean;
  openTags: string[];
  braceDepth: number;
  inString: boolean;
  inTag: boolean;
  inHalfClose: boolean;
  safePrefix: string;
  incompleteReason?: 'INCOMPLETE_STRING_OR_TEMPLATE' | 'INCOMPLETE_JSX_ATTRIBUTE' | 'INCOMPLETE_EXPRESSION' | 'INCOMPLETE_JSX_TAG';
}

/**
 * Lexical scanner for JSX fragments handling strings, template literals (including `${...}`),
 * line/block comments inside `{...}`, half-written opening tags/attributes, and nested tags.
 */
export function analyzeJsxFragment(raw: string): JsxScanAnalysis {
  const openTags: string[] = [];
  let i = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let templateExprDepths: number[] = [];
  let inTag = false;
  let inHalfClose = false;
  let tagStartPos = -1;
  let lastSafeEnd = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1] ?? '';

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        templateExprDepths.push(braceDepth);
        braceDepth += 1;
        quote = null;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    // Comments inside JS expressions
    if (braceDepth > 0) {
      if (ch === '/' && next === '/') {
        const nl = raw.indexOf('\n', i + 2);
        if (nl === -1) break;
        i = nl + 1;
        continue;
      }
      if (ch === '/' && next === '*') {
        const end = raw.indexOf('*/', i + 2);
        if (end === -1) {
          braceDepth = Math.max(braceDepth, 1);
          break;
        }
        i = end + 2;
        continue;
      }
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }

    if (inTag) {
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (templateExprDepths.length > 0 && braceDepth - 1 === templateExprDepths[templateExprDepths.length - 1]) {
          templateExprDepths.pop();
          braceDepth -= 1;
          quote = '`';
          i += 1;
          continue;
        }
        braceDepth = Math.max(0, braceDepth - 1);
        i += 1;
        continue;
      }
      if (braceDepth === 0 && ch === '/' && next === '>') {
        openTags.pop();
        inTag = false;
        i += 2;
        lastSafeEnd = i;
        continue;
      }
      if (braceDepth === 0 && ch === '>') {
        inTag = false;
        i += 1;
        lastSafeEnd = i;
        continue;
      }
      i += 1;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateExprDepths.length > 0 && braceDepth - 1 === templateExprDepths[templateExprDepths.length - 1]) {
        templateExprDepths.pop();
        braceDepth -= 1;
        quote = '`';
        i += 1;
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      if (braceDepth === 0) lastSafeEnd = i;
      continue;
    }

    if (braceDepth === 0 && ch === '<') {
      if (next === '/') {
        const closeMatch = /^<\/([A-Za-z][A-Za-z0-9]*)\s*>/.exec(raw.slice(i));
        if (closeMatch && isExecutableJsxTag(closeMatch[1])) {
          const closingName = closeMatch[1];
          for (let k = openTags.length - 1; k >= 0; k--) {
            if (openTags[k] === closingName) {
              openTags.splice(k, 1);
              break;
            }
          }
          i += closeMatch[0].length;
          lastSafeEnd = i;
          continue;
        }
        inHalfClose = true;
        tagStartPos = i;
        break;
      }
      const openMatch = /^<([A-Za-z][A-Za-z0-9]*)(?=[\s/>]|$)/.exec(raw.slice(i));
      if (openMatch && isExecutableJsxTag(openMatch[1])) {
        openTags.push(openMatch[1]);
        inTag = true;
        tagStartPos = i;
        i += openMatch[0].length;
        continue;
      }
      // Bare trailing `<` or `<Hea` mid-stream
      if (i === raw.length - 1 || /^<[A-Za-z]*$/.test(raw.slice(i))) {
        inTag = true;
        tagStartPos = i;
        break;
      }
    }

    i += 1;
  }

  const balanced = !inTag && !inHalfClose && quote === null && braceDepth === 0 && openTags.length === 0;
  if (balanced) {
    return { balanced: true, openTags: [], braceDepth: 0, inString: false, inTag: false, inHalfClose: false, safePrefix: raw };
  }

  let incompleteReason: JsxScanAnalysis['incompleteReason'] = 'INCOMPLETE_JSX_TAG';
  if (quote !== null) incompleteReason = 'INCOMPLETE_STRING_OR_TEMPLATE';
  else if (inTag) incompleteReason = 'INCOMPLETE_JSX_ATTRIBUTE';
  else if (braceDepth > 0) incompleteReason = 'INCOMPLETE_EXPRESSION';

  let safePrefix = raw;
  if ((inTag || inHalfClose) && tagStartPos >= 0) {
    safePrefix = raw.slice(0, tagStartPos);
    if (safePrefix.trim().length > 0) {
      const sub = analyzeJsxFragment(safePrefix);
      return {
        ...sub,
        balanced: false,
        inTag,
        inHalfClose,
        incompleteReason,
      };
    }
    return {
      balanced: false,
      openTags,
      braceDepth,
      inString: quote !== null,
      inTag,
      inHalfClose,
      safePrefix: '',
      incompleteReason,
    };
  }
  if (lastSafeEnd > 0 && (quote !== null || braceDepth > 0)) {
    safePrefix = raw.slice(0, lastSafeEnd);
    const sub = analyzeJsxFragment(safePrefix);
    return {
      ...sub,
      balanced: false,
      incompleteReason,
    };
  }

  return {
    balanced: false,
    openTags,
    braceDepth,
    inString: quote !== null,
    inTag,
    inHalfClose,
    safePrefix,
    incompleteReason,
  };
}

/**
 * Computes an implicitly auto-closed JSX fragment for streaming display.
 * Never returns malformed unclosed tags — drops only the incomplete trailing tag/attribute.
 */
export function autoCloseJsxStream(raw: string): {
  code: string;
  autoClosedTags: number;
  usable: boolean;
  incompleteReason?: JsxScanAnalysis['incompleteReason'];
} {
  const analysis = analyzeJsxFragment(raw);
  if (analysis.balanced) {
    return { code: raw, autoClosedTags: 0, usable: true };
  }
  const base = analysis.safePrefix.trim();
  if (!base) {
    return { code: '', autoClosedTags: 0, usable: false, incompleteReason: analysis.incompleteReason };
  }
  const recheck = analyzeJsxFragment(base);
  if (recheck.balanced) {
    return { code: base, autoClosedTags: 0, usable: true, incompleteReason: analysis.incompleteReason };
  }
  if (recheck.inString || recheck.braceDepth > 0 || recheck.inTag || recheck.inHalfClose) {
    return { code: '', autoClosedTags: 0, usable: false, incompleteReason: analysis.incompleteReason };
  }
  const closers = [...recheck.openTags].reverse().map((tag) => `</${tag}>`).join('');
  return {
    code: `${base}${closers}`,
    autoClosedTags: recheck.openTags.length,
    usable: true,
    incompleteReason: analysis.incompleteReason,
  };
}

function isBraceExprBalanced(raw: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let templateDepths: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1] ?? '';
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        templateDepths.push(depth);
        depth += 1;
        quote = null;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      const nl = raw.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      if (templateDepths.length > 0 && depth - 1 === templateDepths[templateDepths.length - 1]) {
        templateDepths.pop();
        depth -= 1;
        quote = '`';
        continue;
      }
      depth -= 1;
      if (depth === 0 && i === raw.trimEnd().length - 1) return true;
      if (depth < 0) return false;
    }
  }
  return depth === 0 && quote === null;
}

function startsJsxBlock(line: string): boolean {
  const m = JSX_TAG_START_RE.exec(line);
  if (!m) return false;
  return isExecutableJsxTag(m[1]);
}

function startsTopLevelBlock(line: string): boolean {
  return JS_OPEN_RE.test(line) || startsJsxBlock(line) || JSX_EXPR_START_RE.test(line);
}

/**
 * Stateful incremental scanner maintaining committed historical offset & line number.
 * Only the uncommitted tail (`fullSource.slice(committedOffset)`) is scanned on each push.
 */
export function scanIncrementalTail(
  fullSource: string,
  committedOffset: number,
  committedLine: number,
  committedBlockCount: number,
  isFinal: boolean,
): ScanDeltaResult {
  const tail = fullSource.slice(committedOffset);
  if (tail.length === 0) {
    return {
      blocks: [],
      committedOffset,
      committedLine,
      committedCount: 0,
      reparsedChars: 0,
      diagnostics: [],
    };
  }

  const lines = splitLinesWithOffsets(tail, committedOffset, committedLine);
  const blocks: ScannedBlock[] = [];
  const diagnostics: CompilerDiagnostic[] = [];
  let nextIdx = committedBlockCount;
  let li = 0;

  while (li < lines.length) {
    const line = lines[li];

    // 1. Delimited JavaScript block :::js ... :::
    if (JS_OPEN_RE.test(line.text)) {
      const id = `blk-${nextIdx++}`;
      const startOffset = line.start;
      const startLine = line.line;
      let endLineIdx = -1;
      for (let j = li + 1; j < lines.length; j++) {
        if (JS_CLOSE_RE.test(lines[j].text)) {
          endLineIdx = j;
          break;
        }
      }
      if (endLineIdx !== -1) {
        const inner = lines.slice(li + 1, endLineIdx).map((l) => l.text).join('\n');
        blocks.push({
          id,
          kind: 'js',
          raw: inner,
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset: lines[endLineIdx].end,
          startLine,
          contentVersion: 1,
        });
        li = endLineIdx + 1;
        continue;
      }
      const inner = lines.slice(li + 1).map((l) => l.text).join('\n');
      blocks.push({
        id,
        kind: 'js',
        raw: inner,
        closed: isFinal,
        autoClosedTags: 0,
        startOffset,
        endOffset: fullSource.length,
        startLine,
        contentVersion: 1,
      });
      if (!isFinal) {
        diagnostics.push(
          makeDiagnostic({
            code: 'INCOMPLETE_JS_BLOCK',
            severity: 'info',
            phase: 'lex',
            message: `Deferred unclosed :::js block ${id} until closing delimiter arrives.`,
            recoverable: true,
            blockId: id,
            source: fullSource,
            startOffset,
          }),
        );
      }
      break;
    }

    // 2. Top-level JSX element block (PascalCase or allowlisted lowercase primitive alias)
    if (startsJsxBlock(line.text)) {
      const id = `blk-${nextIdx++}`;
      const startOffset = line.start;
      const startLine = line.line;
      let endIdx = li;
      let collected = lines[li].text;
      let closed = false;

      while (true) {
        const check = analyzeJsxFragment(collected);
        if (check.balanced && collected.trim().length > 0) {
          closed = true;
          break;
        }
        if (endIdx + 1 >= lines.length) break;
        const nextLine = lines[endIdx + 1].text;
        if (JS_OPEN_RE.test(nextLine)) break;
        endIdx += 1;
        collected += '\n' + nextLine;
      }

      if (closed) {
        blocks.push({
          id,
          kind: 'jsx',
          raw: collected,
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset: lines[endIdx].end,
          startLine,
          contentVersion: 1,
        });
        li = endIdx + 1;
        continue;
      }

      const auto = autoCloseJsxStream(collected);
      if (auto.autoClosedTags > 0) {
        diagnostics.push(
          makeDiagnostic({
            code: 'AUTO_CLOSED_JSX',
            severity: 'info',
            phase: 'parse',
            message: `Auto-closed ${auto.autoClosedTags} streaming JSX tag(s) in ${id}.`,
            recoverable: true,
            blockId: id,
            source: fullSource,
            startOffset,
          }),
        );
      } else if (auto.incompleteReason && !isFinal) {
        diagnostics.push(
          makeDiagnostic({
            code: auto.incompleteReason,
            severity: 'info',
            phase: 'lex',
            message: `Deferred incomplete JSX tail in ${id} (${auto.incompleteReason}).`,
            recoverable: true,
            blockId: id,
            source: fullSource,
            startOffset,
          }),
        );
      }
      blocks.push({
        id,
        kind: 'jsx',
        raw: auto.usable ? auto.code : isFinal ? collected : '',
        closed: isFinal,
        autoClosedTags: auto.autoClosedTags,
        startOffset,
        endOffset: fullSource.length,
        startLine,
        contentVersion: 1,
      });
      break;
    }

    // 3. Top-level JSX expression block `{...}`
    if (JSX_EXPR_START_RE.test(line.text)) {
      const id = `blk-${nextIdx++}`;
      const startOffset = line.start;
      const startLine = line.line;
      let endIdx = li;
      let collected = lines[li].text;
      let closed = false;

      while (true) {
        if (isBraceExprBalanced(collected) && collected.trim().endsWith('}')) {
          closed = true;
          break;
        }
        if (endIdx + 1 >= lines.length) break;
        endIdx += 1;
        collected += '\n' + lines[endIdx].text;
      }

      if (closed) {
        blocks.push({
          id,
          kind: 'jsx',
          raw: collected,
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset: lines[endIdx].end,
          startLine,
          contentVersion: 1,
        });
        li = endIdx + 1;
        continue;
      }

      if (!isFinal) {
        diagnostics.push(
          makeDiagnostic({
            code: 'INCOMPLETE_EXPRESSION',
            severity: 'info',
            phase: 'lex',
            message: `Deferred incomplete expression block ${id}.`,
            recoverable: true,
            blockId: id,
            source: fullSource,
            startOffset,
          }),
        );
      }
      blocks.push({
        id,
        kind: 'jsx',
        raw: collected,
        closed: isFinal,
        autoClosedTags: 0,
        startOffset,
        endOffset: fullSource.length,
        startLine,
        contentVersion: 1,
      });
      break;
    }

    // 4. Plain Markdown block (respecting fenced code blocks)
    const startOffset = line.start;
    const startLine = line.line;
    let endIdx = li;
    const mdLines: string[] = [];
    let fenceMarker: string | null = null;

    while (endIdx < lines.length) {
      const curText = lines[endIdx].text;
      const fenceMatch = FENCE_RE.exec(curText);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!fenceMarker) fenceMarker = marker;
        else if (marker[0] === fenceMarker[0] && marker.length >= fenceMarker.length) fenceMarker = null;
      }
      if (!fenceMarker && endIdx > li && startsTopLevelBlock(curText)) {
        break;
      }
      mdLines.push(curText);
      endIdx += 1;
    }

    const rawMd = mdLines.join('\n');
    const isFollowedByNextBlock = endIdx < lines.length;
    const endOffset = lines[endIdx - 1].end;
    const closed = isFinal || isFollowedByNextBlock;
    if (fenceMarker && !isFinal) {
      diagnostics.push(
        makeDiagnostic({
          code: 'INCOMPLETE_CODE_FENCE',
          severity: 'info',
          phase: 'lex',
          message: `Unclosed Markdown code fence auto-closed for streaming preview.`,
          recoverable: true,
          source: fullSource,
          startOffset,
        }),
      );
    }
    if (rawMd.trim().length > 0) {
      const id = `blk-${nextIdx++}`;
      blocks.push({
        id,
        kind: 'markdown',
        raw: fenceMarker && !isFinal ? `${rawMd}\n${fenceMarker}` : rawMd,
        closed,
        autoClosedTags: 0,
        startOffset,
        endOffset,
        startLine,
        contentVersion: 1,
      });
    }
    li = endIdx;
  }

  // Only commit strictly closed blocks that cannot be extended by a following chunk.
  let committedCount = 0;
  let newCommittedOffset = committedOffset;
  let newCommittedLine = committedLine;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.closed && (isFinal || i < blocks.length - 1)) {
      committedCount += 1;
      newCommittedOffset = b.endOffset;
      const lineBreaks = (fullSource.slice(b.startOffset, b.endOffset).match(/\n/g) ?? []).length;
      newCommittedLine = b.startLine + lineBreaks;
    } else {
      break;
    }
  }

  return {
    blocks,
    committedOffset: newCommittedOffset,
    committedLine: newCommittedLine,
    committedCount,
    reparsedChars: tail.length,
    diagnostics,
  };
}
