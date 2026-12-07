export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link_label'; text: string };

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; inlines: InlineToken[] }
  | { kind: 'paragraph'; inlines: InlineToken[] }
  | { kind: 'list'; ordered: boolean; items: InlineToken[][] }
  | { kind: 'blockquote'; inlines: InlineToken[] }
  | { kind: 'codeblock'; lang: string; code: string }
  | { kind: 'hr' };

const INLINE_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g;

export function tokenizeInline(text: string): InlineToken[] {
  if (!text) return [];
  const tokens: InlineToken[] = [];
  let cursor = 0;
  INLINE_RE.lastIndex = 0;

  let match: RegExpExecArray | null = INLINE_RE.exec(text);
  while (match !== null) {
    if (match.index > cursor) {
      tokens.push({ kind: 'text', text: text.slice(cursor, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (
      (raw.startsWith('**') && raw.endsWith('**')) ||
      (raw.startsWith('__') && raw.endsWith('__'))
    ) {
      tokens.push({ kind: 'strong', text: raw.slice(2, -2) });
    } else if (raw.startsWith('*') && raw.endsWith('*')) {
      tokens.push({ kind: 'em', text: raw.slice(1, -1) });
    } else if (raw.startsWith('[')) {
      const closeIdx = raw.indexOf('](');
      const label = closeIdx > 1 ? raw.slice(1, closeIdx) : raw;
      tokens.push({ kind: 'link_label', text: label });
    } else {
      tokens.push({ kind: 'text', text: raw });
    }
    cursor = match.index + raw.length;
    match = INLINE_RE.exec(text);
  }

  if (cursor < text.length) {
    tokens.push({ kind: 'text', text: text.slice(cursor) });
  }
  return tokens;
}

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const UL_RE = /^(?:[-*+•])\s+(.+)$/;
const OL_RE = /^\d+\.\s+(.+)$/;
const HR_RE = /^(?:-{3,}|\*{3,})$/;

export function parseMarkdownAst(source: string): MarkdownBlock[] {
  const normalized = source.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];

  let idx = 0;
  while (idx < lines.length) {
    const line = lines[idx] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      idx += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      idx += 1;
      while (idx < lines.length && !(lines[idx] ?? '').trim().startsWith('```')) {
        codeLines.push(lines[idx] ?? '');
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
      blocks.push({ kind: 'codeblock', lang, code: codeLines.join('\n') });
      continue;
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      idx += 1;
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4;
      blocks.push({ kind: 'heading', level, inlines: tokenizeInline(headingMatch[2].trim()) });
      idx += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (idx < lines.length && (lines[idx] ?? '').trim().startsWith('>')) {
        quoteLines.push((lines[idx] ?? '').trim().replace(/^>\s?/, ''));
        idx += 1;
      }
      blocks.push({ kind: 'blockquote', inlines: tokenizeInline(quoteLines.join(' ')) });
      continue;
    }

    if (UL_RE.test(trimmed)) {
      const items: InlineToken[][] = [];
      while (idx < lines.length) {
        const ulMatch = UL_RE.exec((lines[idx] ?? '').trim());
        if (!ulMatch) break;
        items.push(tokenizeInline(ulMatch[1]));
        idx += 1;
      }
      blocks.push({ kind: 'list', ordered: false, items });
      continue;
    }

    if (OL_RE.test(trimmed)) {
      const items: InlineToken[][] = [];
      while (idx < lines.length) {
        const olMatch = OL_RE.exec((lines[idx] ?? '').trim());
        if (!olMatch) break;
        items.push(tokenizeInline(olMatch[1]));
        idx += 1;
      }
      blocks.push({ kind: 'list', ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (idx < lines.length) {
      const cur = (lines[idx] ?? '').trim();
      if (
        !cur ||
        cur.startsWith('```') ||
        cur.startsWith('>') ||
        HR_RE.test(cur) ||
        HEADING_RE.test(cur) ||
        UL_RE.test(cur) ||
        OL_RE.test(cur)
      ) {
        break;
      }
      paraLines.push(cur);
      idx += 1;
    }
    blocks.push({ kind: 'paragraph', inlines: tokenizeInline(paraLines.join(' ')) });
  }

  return blocks;
}
