import { marked, type Token, type Tokens } from 'marked';
import { compileSafeExpression } from './jsTransform.ts';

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
        const expr = compileInterpolatedText(p.text.trim(), blockId);
        statements.push(`__push(__h("Text", ${JSON.stringify(nodeId)}, { text: ${expr} }, []));`);
        break;
      }
      case 'list': {
        const l = token as Tokens.List;
        const itemsCode: string[] = [];
        l.items.forEach((item, itemIdx) => {
          const itemId = `${nodeId}:li:${itemIdx}`;
          const bullet = l.ordered ? `${(typeof l.start === 'number' ? l.start : 1) + itemIdx}. ` : '• ';
          const expr = compileInterpolatedText(bullet + item.text.trim(), blockId);
          itemsCode.push(`__h("Text", ${JSON.stringify(itemId)}, { text: ${expr} }, [])`);
        });
        statements.push(`__push(__h("Stack", ${JSON.stringify(nodeId)}, { gap: 4 }, [${itemsCode.join(', ')}]));`);
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        const expr = compileInterpolatedText(bq.text.trim(), blockId);
        statements.push(`__push(__h("Alert", ${JSON.stringify(nodeId)}, { tone: "info", text: ${expr} }, []));`);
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
        statements.push(`__push(__h("Alert", ${JSON.stringify(nodeId)}, { tone: "neutral", title: ${JSON.stringify(c.lang || 'code')}, text: ${JSON.stringify(c.text)} }, []));`);
        break;
      }
      case 'html': {
        // Strictly neutralize raw HTML inside Markdown — zero v-html execution
        const h = token as Tokens.HTML;
        if (h.text.trim()) {
          statements.push(`__push(__h("Text", ${JSON.stringify(nodeId)}, { tone: "muted", size: "sm", text: ${JSON.stringify(h.text.trim())} }, []));`);
        }
        break;
      }
      case 'space':
        break;
      default: {
        const raw = (token as Token & { text?: string }).text;
        if (typeof raw === 'string' && raw.trim()) {
          const expr = compileInterpolatedText(raw.trim(), blockId);
          statements.push(`__push(__h("Text", ${JSON.stringify(nodeId)}, { text: ${expr} }, []));`);
        }
      }
    }
  }

  return statements.join('\n');
}
