import type { GenUiActionType, GenUiComponentType, GenUiSecurityLimits } from './types';

export const MAX_NODES = 2000;
export const MAX_DEPTH = 16;
export const MAX_PROPS = 32;
export const MAX_STRING_LEN = 2048;

const MAX_NESTED_VALUE_DEPTH = 6;
const NODE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;
const CONTROL_CHAR_RE =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b-\u200d\u202a-\u202e\u2066-\u2069]/g;
const XSS_SCRIPT_BLOCK_RE = /<\s*script\b[^>]*>[\s\S]*?(?:<\s*\/\s*script\s*>|$)/gi;
const XSS_DANGEROUS_TAG_RE =
  /<\s*\/?\s*(?:script|iframe|object|embed|form|svg|math|style|link|meta|base)\b[^>]*>/gi;
const XSS_EVENT_TAG_RE = /<[^>]*\bon[a-z]{2,20}\s*=[^>]*>/gi;
const XSS_EVENT_ATTR_RE = /\bon[a-z]{2,20}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const XSS_SCHEME_RE = /(?:javascript|vbscript)\s*:[^\s"'<>]*|data\s*:\s*text\/html[^\s"'<>]*/gi;

function freezeSet<T>(items: readonly T[]): ReadonlySet<T> {
  const set = new Set<T>(items);
  const blocked = () => {
    throw new TypeError('Cannot mutate frozen GenUI security set');
  };
  Object.defineProperties(set, {
    add: { value: blocked, writable: false, configurable: false },
    delete: { value: blocked, writable: false, configurable: false },
    clear: { value: blocked, writable: false, configurable: false },
  });
  return Object.freeze(set);
}

export const ALLOWED_COMPONENTS: ReadonlySet<GenUiComponentType> = freezeSet<GenUiComponentType>([
  'Text',
  'Markdown',
  'Heading',
  'Row',
  'Column',
  'Stack',
  'Grid',
  'Card',
  'Divider',
  'Caption',
  'Spacer',
  'ResponsiveBox',
  'Image',
  'MediaText',
  'Carousel',
  'DataTable',
  'Chart',
  'Metric',
  'Timeline',
  'Slider',
  'RadioGroup',
  'CheckboxGroup',
  'DynamicForm',
  'Calculator',
  'EvidenceCitation',
  'ProductCard',
  'ProductList',
  'ProductComparison',
  'BudgetChart',
  'ShoppingPlan',
  'ShoppingChecklist',
  'ClarificationForm',
  'SceneAnalysis',
  'ProposalConfirmation',
  'ActionBar',
]);

export const ALLOWED_ACTIONS: ReadonlySet<GenUiActionType> = freezeSet<GenUiActionType>([
  'toggle_sku',
  'confirm_proposal',
  'reject_proposal',
  'clarify_submit',
  'refine_query',
  'open_product',
  'open_cart',
  'open_orders',
  'copy_text',
]);

export const FORBIDDEN_KEYS: ReadonlySet<string> = freezeSet<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const FORBIDDEN_PROP_NAMES = freezeSet<string>([
  'style',
  ['v', 'html'].join('-'),
  'vhtml',
  'innerhtml',
  'outerhtml',
  'dangerouslysetinnerhtml',
]);

const URL_PROP_NAMES = freezeSet<string>([
  'src',
  'href',
  'url',
  'link',
  'image',
  'avatar',
  'iconurl',
  'poster',
  'actionurl',
]);

const ACTION_PROP_NAMES = freezeSet<string>(['action', 'actiontype', 'onaction', 'onclick']);

export function isAllowedComponent(value: unknown): value is GenUiComponentType {
  return typeof value === 'string' && ALLOWED_COMPONENTS.has(value as GenUiComponentType);
}

export function isAllowedAction(value: unknown): value is GenUiActionType {
  return typeof value === 'string' && ALLOWED_ACTIONS.has(value as GenUiActionType);
}

export function isForbiddenKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

export function isValidNodeId(id: unknown): id is string {
  return typeof id === 'string' && !FORBIDDEN_KEYS.has(id) && NODE_ID_RE.test(id);
}

export function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHAR_RE, '');
}

export function isSafeUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const cleaned = stripControlChars(value).trim();
  if (!cleaned || /\s/.test(cleaned)) return false;
  if (cleaned.startsWith('/')) {
    return !cleaned.startsWith('//') && !cleaned.startsWith('/\\');
  }
  if (cleaned.startsWith('./')) {
    return !cleaned.includes('..') && !cleaned.includes('\\');
  }
  if (cleaned.toLowerCase().startsWith('https://')) {
    const rest = cleaned.slice(8);
    const host = (rest.split(/[/?#]/, 1)[0] ?? '').toLowerCase();
    const bareHost = host.replace(/:\d+$/, '');
    if (!host || host.includes('@')) return false;
    if (bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '[::1]') return false;
    return true;
  }
  return false;
}

export function sanitizeString(
  value: string,
  maxLen = MAX_STRING_LEN,
): {
  value: string;
  sanitized: boolean;
} {
  const noCtrl = stripControlChars(value);
  let cleaned = noCtrl;
  // 迭代剥离嵌套 XSS 载荷至不动点（最多 4 轮），防止 <scr<script>ipt> 绕过。
  for (let pass = 0; pass < 4; pass += 1) {
    const next = cleaned
      .replace(XSS_SCRIPT_BLOCK_RE, '')
      .replace(XSS_EVENT_TAG_RE, '')
      .replace(XSS_DANGEROUS_TAG_RE, '')
      .replace(XSS_EVENT_ATTR_RE, '')
      .replace(XSS_SCHEME_RE, '');
    if (next === cleaned) break;
    cleaned = next;
  }
  if (cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen);
  }
  return { value: cleaned, sanitized: cleaned !== value };
}

const MAX_NESTED_LIST_ITEMS = 64;

export function sanitizeValue(
  raw: unknown,
  maxStringLen = MAX_STRING_LEN,
  depth = 0,
): { value: unknown; dropped: number } {
  if (depth > MAX_NESTED_VALUE_DEPTH) return { value: undefined, dropped: 1 };
  if (raw === null || typeof raw === 'boolean') return { value: raw, dropped: 0 };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { value: raw, dropped: 0 } : { value: undefined, dropped: 1 };
  }
  if (typeof raw === 'string') {
    const res = sanitizeString(raw, maxStringLen);
    return { value: res.value, dropped: res.sanitized ? 1 : 0 };
  }
  if (Array.isArray(raw)) {
    let dropped = 0;
    const out: unknown[] = [];
    const cap = Math.min(raw.length, MAX_NESTED_LIST_ITEMS);
    if (raw.length > cap) dropped += raw.length - cap;
    for (let i = 0; i < cap; i += 1) {
      const item = sanitizeValue(raw[i], maxStringLen, depth + 1);
      dropped += item.dropped;
      if (item.value !== undefined) out.push(item.value);
    }
    return { value: out, dropped };
  }
  if (typeof raw === 'object') {
    let dropped = 0;
    const out: Record<string, unknown> = {};
    let kept = 0;
    for (const key of Object.keys(raw as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key) || FORBIDDEN_PROP_NAMES.has(key.toLowerCase())) {
        dropped += 1;
        continue;
      }
      if (kept >= MAX_PROPS) {
        dropped += 1;
        continue;
      }
      const entry = sanitizeValue((raw as Record<string, unknown>)[key], maxStringLen, depth + 1);
      dropped += entry.dropped;
      if (entry.value !== undefined) {
        out[key] = entry.value;
        kept += 1;
      }
    }
    return { value: out, dropped };
  }
  return { value: undefined, dropped: 1 };
}

export function sanitizeProps(
  rawProps: unknown,
  limits?: GenUiSecurityLimits,
): { props: Record<string, unknown>; dropped: number } {
  const maxProps = limits?.maxProps ?? MAX_PROPS;
  const maxStringLen = limits?.maxStringLen ?? MAX_STRING_LEN;
  const out: Record<string, unknown> = {};
  if (!rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) {
    return { props: out, dropped: rawProps === undefined ? 0 : 1 };
  }
  let dropped = 0;
  let kept = 0;
  const src = rawProps as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    const lower = key.toLowerCase();
    if (
      FORBIDDEN_KEYS.has(key) ||
      FORBIDDEN_PROP_NAMES.has(lower) ||
      (lower.startsWith('on') && lower.length > 2 && lower !== 'onaction')
    ) {
      dropped += 1;
      continue;
    }
    if (kept >= maxProps) {
      dropped += 1;
      continue;
    }
    const rawVal = src[key];
    if (URL_PROP_NAMES.has(lower)) {
      if (typeof rawVal === 'string' && isSafeUrl(rawVal)) {
        out[key] = stripControlChars(rawVal).trim().slice(0, maxStringLen);
        kept += 1;
      } else {
        dropped += 1;
      }
      continue;
    }
    if (ACTION_PROP_NAMES.has(lower)) {
      if (isAllowedAction(rawVal)) {
        out[key] = rawVal;
        kept += 1;
      } else {
        dropped += 1;
      }
      continue;
    }
    if (lower === 'actions' && Array.isArray(rawVal)) {
      const safeActions: unknown[] = [];
      for (const item of rawVal) {
        if (isAllowedAction(item)) {
          safeActions.push(item);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          const act = obj.type ?? obj.action;
          if (isAllowedAction(act)) {
            const cleanObj = sanitizeValue(obj, maxStringLen, 1);
            dropped += cleanObj.dropped;
            if (cleanObj.value) safeActions.push(cleanObj.value);
          } else {
            dropped += 1;
          }
        } else {
          dropped += 1;
        }
      }
      out[key] = safeActions;
      kept += 1;
      continue;
    }
    const clean = sanitizeValue(rawVal, maxStringLen, 0);
    dropped += clean.dropped;
    if (clean.value !== undefined) {
      out[key] = clean.value;
      kept += 1;
    }
  }
  return { props: out, dropped };
}
