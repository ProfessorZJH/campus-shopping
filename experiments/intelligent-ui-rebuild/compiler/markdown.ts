import { marked, type Token, type Tokens } from 'marked';
import { compileSafeExpression } from './jsTransform.ts';

/**
 * Turns a text string that may contain inline `{expr}` interpolations into a JS expression string.
 * Every `{expr}` is parsed & AST-validated via Babel (`compileSafeExpression`) to prevent
 * Layer-0 security bypasses or statement injection; benign non-JS braces (e.g. `{50-100元}`)
 * safely degrade to literal text.
 */
export function compileInterpolatedText(text: string, blockId = 'md'): string {
  if (!text.includes('{') || !text.includes('}')) {
    return JSON.stringify(text);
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
            // Non-JS prose braces (e.g. "{50-100元}") or malformed injection attempt: keep as safe literal string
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

/**
 * Compiles a Markdown block into safe __h(...) render calls using `marked.lexer`.
 * Zero raw HTML or `v-html` is ever emitted.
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
        statements.push(
          `__push(__h("Stack", ${JSON.stringify(nodeId)}, { gap: 4 }, [${itemsCode.join(', ')}]));`,
        );
        break;
      }
      case 'blockquote': {
        const bq = token as Tokens.Blockquote;
        const expr = compileInterpolatedText(bq.text.trim(), blockId);
        statements.push(
          `__push(__h("Alert", ${JSON.stringify(nodeId)}, { tone: "info", text: ${expr} }, []));`,
        );
        break;
      }
      case 'hr': {
        statements.push(`__push(__h("Divider", ${JSON.stringify(nodeId)}, {}, []));`);
        break;
      }
      case 'code': {
        const c = token as Tokens.Code;
        statements.push(
          `__push(__h("Text", ${JSON.stringify(nodeId)}, { tone: "code", text: ${JSON.stringify(c.text)} }, []));`,
        );
        break;
      }
      case 'space':
        break;
      default: {
        const rawText = 'raw' in token && typeof (token as Token).raw === 'string' ? (token as Token).raw.trim() : '';
        if (rawText) {
          const expr = compileInterpolatedText(rawText, blockId);
          statements.push(`__push(__h("Text", ${JSON.stringify(nodeId)}, { text: ${expr} }, []));`);
        }
        break;
      }
    }
  }

  return statements.join('\n');
}
