import { marked, type Token, type Tokens } from 'marked';
import { PROTOCOL_LIMITS } from '../../protocol/catalog.ts';
import { compileSafeExpression } from './jsTransform.ts';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Splits a string into lossless chunks each strictly `<= maxLen` UTF-16 code units,
 * never breaking UTF-16 surrogate pairs (Emoji) and preferring nearby whitespace boundaries.
 */
export function splitSafeTextChunks(
  text: string,
  maxLen = PROTOCOL_LIMITS.maxStringLen,
): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let start = 0;
  const searchFloorOffset = Math.min(256, Math.floor(maxLen / 4));

  while (start < text.length) {
    let end = Math.min(start + maxLen, text.length);
    if (end < text.length) {
      // Prefer a whitespace/newline break near the end of the window to preserve word readability.
      const minBreak = Math.max(start + 1, end - searchFloorOffset);
      let breakAt = -1;
      for (let idx = end; idx >= minBreak; idx -= 1) {
        const ch = text.charCodeAt(idx - 1);
        if (ch === 32 || ch === 10 || ch === 13 || ch === 9) {
          breakAt = idx;
          break;
        }
      }
      if (breakAt > start) {
        end = breakAt;
      } else if (
        end > start + 1 &&
        isHighSurrogate(text.charCodeAt(end - 1)) &&
        isLowSurrogate(text.charCodeAt(end))
      ) {
        end -= 1;
      }
    }
    if (end <= start) {
      end = Math.min(start + maxLen, text.length);
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function splitInterpolatedSource(
  text: string,
  maxLen = PROTOCOL_LIMITS.maxStringLen,
): string[] {
  if (text.length <= maxLen || !text.includes('{') || !text.includes('}')) {
    return splitSafeTextChunks(text, maxLen);
  }
  const chunks: string[] = [];
  let i = 0;
  let buf = '';

  const flushPlain = () => {
    if (!buf) return;
    chunks.push(...splitSafeTextChunks(buf, maxLen));
    buf = '';
  };

  while (i < text.length) {
    if (text[i] === '{') {
      let depth = 1;
      let j = i + 1;
      let quote: '"' | "'" | '`' | null = null;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (quote) {
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === quote) quote = null;
        } else {
          if (c === '"' || c === "'" || c === '`') quote = c;
          else if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const token = text.slice(i, j);
        if (buf.length + token.length > maxLen && buf.length > 0) {
          flushPlain();
        }
        buf += token;
        i = j;
        continue;
      }
    }
    if (buf.length >= maxLen) {
      flushPlain();
    }
    buf += text[i];
    i += 1;
  }
  flushPlain();
  return chunks.length > 0 ? chunks : [''];
}

function buildTextExpressions(rawText: string, blockId: string): string[] {
  if (!rawText.includes('{') || !rawText.includes('}')) {
    const plain = stripInlineMarkdownFormatting(rawText);
    return splitSafeTextChunks(plain, PROTOCOL_LIMITS.maxStringLen).map((c) => JSON.stringify(c));
  }
  return splitInterpolatedSource(rawText, PROTOCOL_LIMITS.maxStringLen).map((seg) =>
    compileInterpolatedText(seg, blockId),
  );
}

function emitSafeTextNodeCode(
  nodeId: string,
  rawText: string,
  blockId: string,
  extraPropsLiteral = '',
): string {
  const exprs = buildTextExpressions(rawText, blockId);
  const prefix = extraPropsLiteral ? `${extraPropsLiteral}, ` : '';
  if (exprs.length === 1) {
    return `__h("Text", ${JSON.stringify(nodeId)}, { ${prefix}text: ${exprs[0]} }, [])`;
  }
  const children = exprs.map(
    (expr, ci) =>
      `__h("Text", ${JSON.stringify(`${nodeId}:p${ci}`)}, { ${prefix}text: ${expr} }, [])`,
  );
  return `__h("Stack", ${JSON.stringify(nodeId)}, { gap: 0 }, [${children.join(', ')}])`;
}

function emitSafeLiteralNodeCode(
  component: 'Text' | 'Alert',
  nodeId: string,
  rawText: string,
  firstPropsLiteral: string,
  restPropsLiteral: string,
): string {
  const chunks = splitSafeTextChunks(rawText, PROTOCOL_LIMITS.maxStringLen);
  if (chunks.length === 1) {
    const prefix = firstPropsLiteral ? `${firstPropsLiteral}, ` : '';
    return `__h("${component}", ${JSON.stringify(nodeId)}, { ${prefix}text: ${JSON.stringify(chunks[0])} }, [])`;
  }
  const children = chunks.map((chunk, ci) => {
    const propsLit = ci === 0 ? firstPropsLiteral : restPropsLiteral;
    const prefix = propsLit ? `${propsLit}, ` : '';
    return `__h("${component}", ${JSON.stringify(`${nodeId}:p${ci}`)}, { ${prefix}text: ${JSON.stringify(chunk)} }, [])`;
  });
  return `__h("Stack", ${JSON.stringify(nodeId)}, { gap: 0 }, [${children.join(', ')}])`;
}

/**
 * Compiles inline `{expr}` interpolations inside Markdown text into AST-validated JS expressions.
 *
 * Notably:
 * - `${n * 2} raised` (OpenAI Bake sale style) preserves literal `$` and evaluates `{n * 2}` -> `"$20 raised"`.
 * - `Budget: ¥{budget}` -> `"Budget: ¥100"`.
 * - Non-JS prose braces such as `{50-100元}` degrade gracefully to literal text.
 * - Security-rejected expressions (e.g. `{eval("1")}`) throw `COMPILER_SECURITY_REJECT`.
 * - Zero raw HTML / `v-html` is ever emitted.
 */
export function compileInterpolatedText(text: string, blockId = 'md'): string {
  if (!text.includes('{') || !text.includes('}')) {
    return JSON.stringify(stripInlineMarkdownFormatting(text));
  }
  const parts: string[] = [];
  let i = 0;
  let literal = '';

  while (i < text.length) {
    // Skip LaTeX display math blocks (`$$...$$`) so formulas like `\frac{r}{n}` are NOT executed as JS!
    if (text[i] === '$' && text[i + 1] === '$') {
      const close = text.indexOf('$$', i + 2);
      if (close !== -1) {
        literal += text.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    }
    // Skip LaTeX command brace arguments (e.g. `\frac{r}{n}`, `\text{...}`, `\sqrt{x}`).
    if (text[i] === '\\') {
      let k = i + 1;
      while (k < text.length && /[A-Za-z]/.test(text[k])) k += 1;
      if (k > i + 1 && text[k] === '{') {
        literal += text.slice(i, k);
        let depth = 1;
        let m = k + 1;
        while (m < text.length && depth > 0) {
          if (text[m] === '{') depth += 1;
          else if (text[m] === '}') depth -= 1;
          m += 1;
        }
        literal += text.slice(k, m);
        i = m;
        continue;
      }
    }
    if (text[i] === '{') {
      let depth = 1;
      let j = i + 1;
      let quote: '"' | "'" | '`' | null = null;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (quote) {
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === quote) quote = null;
        } else {
          if (c === '"' || c === "'" || c === '`') quote = c;
          else if (c === '{') depth += 1;
          else if (c === '}') depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const expr = text.slice(i + 1, j - 1).trim();
        if (expr.length > 0) {
          let safeExpr: string | null = null;
          try {
            safeExpr = compileSafeExpression(expr, blockId);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.startsWith('COMPILER_SECURITY_REJECT')) {
              throw err;
            }
            safeExpr = null;
          }
          if (safeExpr !== null) {
            if (literal) {
              parts.push(JSON.stringify(stripInlineMarkdownFormatting(literal)));
              literal = '';
            }
            parts.push(`__txt(${safeExpr})`);
            i = j;
            continue;
          }
          literal += text.slice(i, j);
          i = j;
          continue;
        }
      }
    }
    literal += text[i];
    i += 1;
  }

  if (literal) {
    parts.push(JSON.stringify(stripInlineMarkdownFormatting(literal)));
  }
  if (parts.length === 0) return '""';
  if (parts.length === 1) return parts[0];
  return `(${parts.join(' + ')})`;
}

function stripInlineMarkdownFormatting(raw: string): string {
  return raw
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/(^|[^\w])__(.+?)__(?!\w)/g, '$1$2')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

function renderInlineMarkdownTable(table: Tokens.Table, nodeId: string, blockId: string): string {
  const rows: string[] = [];
  const headerCells = table.header.map((cell, ci) =>
    `__h("Text", ${JSON.stringify(`${nodeId}:th:${ci}`)}, { text: ${compileInterpolatedText(cell.text.trim(), blockId)}, weight: "semibold", size: "sm", tone: "muted" }, [])`,
  );
  rows.push(`__h("Grid", ${JSON.stringify(`${nodeId}:hdr`)}, { columns: ${Math.max(1, table.header.length)}, gap: 8 }, [${headerCells.join(', ')}])`);
  table.rows.forEach((row, ri) => {
    const cells = row.map((cell, ci) =>
      `__h("Text", ${JSON.stringify(`${nodeId}:r${ri}:c${ci}`)}, { text: ${compileInterpolatedText(cell.text.trim(), blockId)}, size: "sm" }, [])`,
    );
    rows.push(`__h("Grid", ${JSON.stringify(`${nodeId}:r${ri}`)}, { columns: ${Math.max(1, row.length)}, gap: 8 }, [${cells.join(', ')}])`);
  });
  return `__push(__h("Stack", ${JSON.stringify(nodeId)}, { gap: 6, variant: "card", padding: 12 }, [${rows.join(', ')}]));`;
}

/**
 * Compiles a Markdown block into safe `__h(...)` primitive render calls via `marked.lexer`.
 * Raw HTML tokens are NEVER rendered as HTML (neutralized into plain text alert/note).
 */
export function compileMarkdownBlock(blockId: string, markdown: string): string {
  const tokens = marked.lexer(markdown);
  const statements: string[] = [];
  let idx = 0;

  for (const token of tokens) {
    const nodeId = `${blockId}:md:${idx++}`;
    switch (token.type) {
      case 'heading': {
        const h = token as Tokens.Heading;
        const level = Math.min(4, Math.max(1, h.depth));
        const expr = compileInterpolatedText(h.text.trim(), blockId);
        statements.push(`__push(__h("Heading", ${JSON.stringify(nodeId)}, { level: ${level}, text: ${expr} }, []));`);
        break;
      }
      case 'paragraph': {
        const p = token as Tokens.Paragraph;
        statements.push(`__push(${emitSafeTextNodeCode(nodeId, p.text.trim(), blockId)});`);
        break;
      }
      case 'list': {
        const l = token as Tokens.List;
        const itemsCode: string[] = [];
        l.items.forEach((item, itemIdx) => {
          const itemId = `${nodeId}:li:${itemIdx}`;
          const bullet = l.ordered ? `${(typeof l.start === 'number' ? l.start : 1) + itemIdx}. ` : '• ';
          itemsCode.push(emitSafeTextNodeCode(itemId, bullet + item.text.trim(), blockId));
        });
        statements.push(`__push(__h("Stack", ${JSON.stringify(nodeId)}, { gap: 4 }, [${itemsCode.join(', ')}]));`);
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        const exprs = buildTextExpressions(bq.text.trim(), blockId);
        if (exprs.length === 1) {
          statements.push(`__push(__h("Alert", ${JSON.stringify(nodeId)}, { tone: "info", text: ${exprs[0]} }, []));`);
        } else {
          const parts = exprs.map(
            (expr, ci) => `__h("Alert", ${JSON.stringify(`${nodeId}:p${ci}`)}, { tone: "info", text: ${expr} }, [])`,
          );
          statements.push(`__push(__h("Stack", ${JSON.stringify(nodeId)}, { gap: 0 }, [${parts.join(', ')}]));`);
        }
        break;
      }
      case 'table': {
        statements.push(renderInlineMarkdownTable(token as Tokens.Table, nodeId, blockId));
        break;
      }
      case 'hr': {
        statements.push(`__push(__h("Divider", ${JSON.stringify(nodeId)}, {}, []));`);
        break;
      }
      case 'code': {
        const c = token as Tokens.Code;
        const title = JSON.stringify(c.lang || 'code');
        statements.push(
          `__push(${emitSafeLiteralNodeCode('Alert', nodeId, c.text, `tone: "neutral", title: ${title}`, 'tone: "neutral"')});`,
        );
        break;
      }
      case 'html': {
        // Strictly neutralize raw HTML inside Markdown — zero v-html execution
        const h = token as Tokens.HTML;
        if (h.text.trim()) {
          statements.push(`__push(${emitSafeLiteralNodeCode('Text', nodeId, h.text.trim(), 'tone: "muted", size: "sm"', 'tone: "muted", size: "sm"')});`);
        }
        break;
      }
      case 'space':
        break;
      default: {
        const raw = (token as Token & { text?: string }).text;
        if (typeof raw === 'string' && raw.trim()) {
          statements.push(`__push(${emitSafeTextNodeCode(nodeId, raw.trim(), blockId)});`);
        }
      }
    }
  }

  return statements.join('\n');
}
