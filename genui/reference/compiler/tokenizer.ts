import { resolvePrimitiveTagName } from '../../protocol/catalog.ts';

export type BlockKind = 'js' | 'jsx' | 'markdown';

export interface ScannedBlock {
  id: string;
  kind: BlockKind;
  raw: string;
  closed: boolean;
  autoClosedTags: number;
  startOffset: number;
  endOffset: number;
}

export interface ScanResult {
  blocks: ScannedBlock[];
  committedOffset: number;
  committedCount: number;
}

const JS_OPEN_RE = /^[ \t]*:::js[ \t]*$/;
const JS_CLOSE_RE = /^[ \t]*:::[ \t]*$/;
const JSX_TAG_START_RE = /^[ \t]*<([A-Za-z][A-Za-z0-9]*)\b/;
const JSX_EXPR_START_RE = /^[ \t]*\{/;

interface LineSpan {
  text: string;
  start: number;
  end: number;
}

function splitLinesWithOffsets(source: string, baseOffset: number): LineSpan[] {
  const lines: LineSpan[] = [];
  let idx = 0;
  while (idx < source.length) {
    const nl = source.indexOf('\n', idx);
    if (nl === -1) {
      lines.push({ text: source.slice(idx), start: baseOffset + idx, end: baseOffset + source.length });
      break;
    }
    const rawLine = source.slice(idx, nl).replace(/\r$/, '');
    lines.push({ text: rawLine, start: baseOffset + idx, end: baseOffset + nl + 1 });
    idx = nl + 1;
  }
  return lines;
}

function isExecutableJsxTag(tagName: string): boolean {
  if (/^[A-Z]/.test(tagName)) return true;
  return resolvePrimitiveTagName(tagName) !== null;
}

interface JsxBalanceResult {
  balanced: boolean;
  completeStartTag: boolean;
  openTags: string[];
  braceDepth: number;
  inString: boolean;
  safePrefix: string;
}

export function analyzeJsxFragment(raw: string): JsxBalanceResult {
  const openTags: string[] = [];
  let i = 0;
  let braceDepth = 0;
  let quote: '"' | "'" | '`' | null = null;
  let inTag = false;
  let tagStartPos = -1;
  let lastCompleteTagEnd = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1] ?? '';

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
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
        braceDepth = Math.max(0, braceDepth - 1);
        i += 1;
        continue;
      }
      if (braceDepth === 0 && ch === '/' && next === '>') {
        openTags.pop();
        inTag = false;
        i += 2;
        lastCompleteTagEnd = i;
        continue;
      }
      if (braceDepth === 0 && ch === '>') {
        inTag = false;
        i += 1;
        lastCompleteTagEnd = i;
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
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      if (braceDepth === 0) lastCompleteTagEnd = i;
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
          lastCompleteTagEnd = i;
          continue;
        }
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
    }

    i += 1;
  }

  const completeStartTag = !inTag && !quote && braceDepth === 0;
  const balanced = completeStartTag && openTags.length === 0;
  let safePrefix = raw;
  if (inTag && tagStartPos >= 0) {
    safePrefix = raw.slice(0, tagStartPos);
    if (safePrefix.trim().length > 0) {
      const prefixCheck = analyzeJsxFragment(safePrefix);
      return {
        balanced: false,
        completeStartTag: prefixCheck.completeStartTag,
        openTags: prefixCheck.openTags,
        braceDepth: prefixCheck.braceDepth,
        inString: prefixCheck.inString,
        safePrefix: prefixCheck.safePrefix,
      };
    }
  } else if (lastCompleteTagEnd > 0 && (quote !== null || braceDepth > 0)) {
    safePrefix = raw.slice(0, lastCompleteTagEnd);
  }

  return {
    balanced,
    completeStartTag,
    openTags,
    braceDepth,
    inString: quote !== null,
    safePrefix,
  };
}

export function autoCloseJsx(raw: string): { code: string; autoClosedTags: number; usable: boolean } {
  const analysis = analyzeJsxFragment(raw);
  if (analysis.balanced) {
    return { code: raw, autoClosedTags: 0, usable: true };
  }
  const base = analysis.safePrefix.trim();
  if (!base) {
    return { code: '', autoClosedTags: 0, usable: false };
  }
  const recheck = analyzeJsxFragment(base);
  if (recheck.openTags.length === 0 && recheck.balanced) {
    return { code: base, autoClosedTags: 0, usable: true };
  }
  const closers = [...recheck.openTags].reverse().map((tag) => `</${tag}>`).join('');
  return {
    code: `${base}${closers}`,
    autoClosedTags: recheck.openTags.length,
    usable: true,
  };
}

function isBraceExprBalanced(raw: string): boolean {
  let depth = 0;
  let quote: '"' | "'" | '`' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') {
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
    if (ch === '{') depth += 1;
    else if (ch === '}') {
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
 * Incremental top-level block scanner for `genui-mdx/1.0` (Markdown + `:::js:::` + JSX).
 * Previously closed blocks remain committed and are never re-scanned or re-compiled.
 */
export function scanIncrementalBlocks(
  fullSource: string,
  committedOffset: number,
  committedBlockCount: number,
  isFinal: boolean,
): ScanResult {
  const tail = fullSource.slice(committedOffset);
  if (tail.length === 0) {
    return { blocks: [], committedOffset, committedCount: 0 };
  }

  const lines = splitLinesWithOffsets(tail, committedOffset);
  const blocks: ScannedBlock[] = [];
  let nextIdx = committedBlockCount;
  let li = 0;

  while (li < lines.length) {
    const line = lines[li];

    // 1. Delimited JavaScript logic block: :::js ... :::
    if (JS_OPEN_RE.test(line.text)) {
      const startOffset = line.start;
      let endLineIdx = -1;
      for (let j = li + 1; j < lines.length; j++) {
        if (JS_CLOSE_RE.test(lines[j].text)) {
          endLineIdx = j;
          break;
        }
      }
      if (endLineIdx !== -1) {
        const innerLines = lines.slice(li + 1, endLineIdx).map((l) => l.text);
        const endOffset = lines[endLineIdx].end;
        blocks.push({
          id: `blk-${nextIdx++}`,
          kind: 'js',
          raw: innerLines.join('\n'),
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset,
        });
        li = endLineIdx + 1;
        continue;
      }
      const innerLines = lines.slice(li + 1).map((l) => l.text);
      blocks.push({
        id: `blk-${nextIdx++}`,
        kind: 'js',
        raw: innerLines.join('\n'),
        closed: isFinal,
        autoClosedTags: 0,
        startOffset,
        endOffset: fullSource.length,
      });
      break;
    }

    // 2. Top-level JSX element block (PascalCase or allowlisted lowercase primitive alias)
    if (startsJsxBlock(line.text)) {
      const startOffset = line.start;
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
          id: `blk-${nextIdx++}`,
          kind: 'jsx',
          raw: collected,
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset: lines[endIdx].end,
        });
        li = endIdx + 1;
        continue;
      }

      const auto = autoCloseJsx(collected);
      blocks.push({
        id: `blk-${nextIdx++}`,
        kind: 'jsx',
        raw: auto.usable ? auto.code : '',
        closed: isFinal,
        autoClosedTags: auto.autoClosedTags,
        startOffset,
        endOffset: fullSource.length,
      });
      break;
    }

    // 3. Top-level JSX expression block: {cond && <Alert ... />} or {items.map(...)}
    if (JSX_EXPR_START_RE.test(line.text)) {
      const startOffset = line.start;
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
          id: `blk-${nextIdx++}`,
          kind: 'jsx',
          raw: collected,
          closed: true,
          autoClosedTags: 0,
          startOffset,
          endOffset: lines[endIdx].end,
        });
        li = endIdx + 1;
        continue;
      }

      blocks.push({
        id: `blk-${nextIdx++}`,
        kind: 'jsx',
        raw: collected,
        closed: isFinal,
        autoClosedTags: 0,
        startOffset,
        endOffset: fullSource.length,
      });
      break;
    }

    // 4. Plain Markdown block (runs until next top-level block; skips fenced code blocks)
    const startOffset = line.start;
    let endIdx = li;
    const mdLines: string[] = [];
    let inFence = false;
    while (endIdx < lines.length) {
      const curText = lines[endIdx].text;
      if (/^[ \t]*(```|~~~)/.test(curText)) {
        inFence = !inFence;
      }
      if (!inFence && endIdx > li && startsTopLevelBlock(curText)) {
        break;
      }
      mdLines.push(curText);
      endIdx += 1;
    }
    const rawMd = mdLines.join('\n');
    const isFollowedByNextBlock = endIdx < lines.length;
    const endOffset = lines[endIdx - 1].end;
    if (rawMd.trim().length > 0) {
      blocks.push({
        id: `blk-${nextIdx++}`,
        kind: 'markdown',
        raw: rawMd,
        closed: isFinal || isFollowedByNextBlock,
        autoClosedTags: 0,
        startOffset,
        endOffset,
      });
    }
    li = endIdx;
  }

  let committedCount = 0;
  let newCommittedOffset = committedOffset;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.closed && (isFinal || i < blocks.length - 1)) {
      committedCount += 1;
      newCommittedOffset = b.endOffset;
    } else {
      break;
    }
  }

  return {
    blocks,
    committedOffset: newCommittedOffset,
    committedCount,
  };
}
