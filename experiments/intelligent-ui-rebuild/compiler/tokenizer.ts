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
const JSX_TAG_START_RE = /^[ \t]*<([A-Z][A-Za-z0-9]*)\b/;
const JSX_EXPR_START_RE = /^[ \t]*\{/;

interface LineSpan {
  text: string;
  start: number;
  end: number; // exclusive, includes newline if present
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
      if (ch === quote) {
        quote = null;
      }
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
        // Self-closing tag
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

    // Outside tag
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      if (braceDepth === 0) {
        lastCompleteTagEnd = i;
      }
      continue;
    }

    if (braceDepth === 0 && ch === '<') {
      // Closing tag </Tag>
      if (next === '/') {
        const closeMatch = /^<\/([A-Z][A-Za-z0-9]*)\s*>/.exec(raw.slice(i));
        if (closeMatch) {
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
        // Incomplete closing tag at tail -> stop here
        break;
      }
      // Opening tag <Tag ...
      const openMatch = /^<([A-Z][A-Za-z0-9]*)(?=[\s/>]|$)/.exec(raw.slice(i));
      if (openMatch) {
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
    // Drop incomplete tail start tag so we can compile already-completed outer tags
    safePrefix = raw.slice(0, tagStartPos);
    // Re-analyze safePrefix to get exact open tags without the incomplete tag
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
  // If block starts with `{` (conditional/map expression) and braces aren't closed yet, defer until balanced
  if (base.startsWith('{') && analysis.braceDepth > 0) {
    return { code: '', autoClosedTags: 0, usable: false };
  }
  // If we have open tags and safePrefix ends cleanly outside a tag, auto-close in LIFO order
  const recheck = analyzeJsxFragment(base);
  if (recheck.inString || recheck.braceDepth > 0) {
    return { code: '', autoClosedTags: 0, usable: false };
  }
  if (recheck.openTags.length === 0) {
    return { code: base, autoClosedTags: 0, usable: true };
  }
  const closing = [...recheck.openTags].reverse().map((tag) => `</${tag}>`).join('');
  return {
    code: `${base}${closing}`,
    autoClosedTags: recheck.openTags.length,
    usable: true,
  };
}

/**
 * Incrementally scans only the uncommitted suffix of `fullSource` starting at `startOffset`.
 */
export function scanIncrementalBlocks(
  fullSource: string,
  startOffset: number,
  startingBlockIndex: number,
  isFinal: boolean,
): ScanResult {
  const slice = fullSource.slice(startOffset);
  const lines = splitLinesWithOffsets(slice, startOffset);
  const blocks: ScannedBlock[] = [];

  let blockIdx = startingBlockIndex;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.text.trim();

    if (trimmed === '') {
      i += 1;
      continue;
    }

    // 1) JS logic block: :::js ... :::
    if (JS_OPEN_RE.test(line.text)) {
      const start = line.start;
      const bodyLines: string[] = [];
      let closed = false;
      let end = line.end;
      i += 1;
      while (i < lines.length) {
        if (JS_CLOSE_RE.test(lines[i].text)) {
          closed = true;
          end = lines[i].end;
          i += 1;
          break;
        }
        bodyLines.push(lines[i].text);
        end = lines[i].end;
        i += 1;
      }
      blocks.push({
        id: `blk_${blockIdx++}`,
        kind: 'js',
        raw: bodyLines.join('\n'),
        closed,
        autoClosedTags: 0,
        startOffset: start,
        endOffset: end,
      });
      continue;
    }

    // 2) JSX component or JSX expression block: <Component ...> or {cond && <Component ... />}
    if (JSX_TAG_START_RE.test(line.text) || JSX_EXPR_START_RE.test(line.text)) {
      const start = line.start;
      const buf: string[] = [line.text];
      let end = line.end;
      i += 1;

      let check = analyzeJsxFragment(buf.join('\n'));
      while (!check.balanced && i < lines.length) {
        // Stop if a :::js block opens cleanly after unclosed malformed JSX
        if (JS_OPEN_RE.test(lines[i].text)) break;
        buf.push(lines[i].text);
        end = lines[i].end;
        i += 1;
        check = analyzeJsxFragment(buf.join('\n'));
      }

      const rawJsx = buf.join('\n');
      if (check.balanced) {
        blocks.push({
          id: `blk_${blockIdx++}`,
          kind: 'jsx',
          raw: rawJsx,
          closed: true,
          autoClosedTags: 0,
          startOffset: start,
          endOffset: end,
        });
      } else {
        const auto = autoCloseJsx(rawJsx);
        blocks.push({
          id: `blk_${blockIdx++}`,
          kind: 'jsx',
          raw: auto.usable ? auto.code : '',
          closed: isFinal && auto.usable,
          autoClosedTags: auto.autoClosedTags,
          startOffset: start,
          endOffset: end,
        });
      }
      continue;
    }

    // 3) Markdown block (paragraphs, headings, lists, rules) until blank line or JS/JSX block
    const start = line.start;
    const mdLines: string[] = [line.text];
    let end = line.end;
    let closedByBoundary = false;
    i += 1;

    while (i < lines.length) {
      const nextLine = lines[i];
      const nextTrimmed = nextLine.text.trim();
      if (nextTrimmed === '') {
        closedByBoundary = true;
        end = nextLine.end;
        i += 1;
        break;
      }
      if (
        JS_OPEN_RE.test(nextLine.text) ||
        JSX_TAG_START_RE.test(nextLine.text) ||
        JSX_EXPR_START_RE.test(nextLine.text)
      ) {
        closedByBoundary = true;
        break;
      }
      mdLines.push(nextLine.text);
      end = nextLine.end;
      i += 1;
    }

    blocks.push({
      id: `blk_${blockIdx++}`,
      kind: 'markdown',
      raw: mdLines.join('\n'),
      closed: closedByBoundary || isFinal,
      autoClosedTags: 0,
      startOffset: start,
      endOffset: end,
    });
  }

  let committedOffset = startOffset;
  let committedCount = 0;
  for (const b of blocks) {
    if (b.closed) {
      committedOffset = b.endOffset;
      committedCount += 1;
    } else {
      break;
    }
  }

  return { blocks, committedOffset, committedCount };
}
