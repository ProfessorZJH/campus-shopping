/**
 * GenUI Ω 生产级安全护栏与资源上限（解析前 / 解析中 / 解析后三道防线）。
 * 严守零信任原则：所有交易事实字段（价格、库存、商户、订单状态、提案状态）绝不信任模型输出。
 */

export const OMEGA_PROTOCOL_VERSION = 'genui-omega-v1' as const;
export const LEGACY_PROTOCOL_VERSION = 'genui-v2' as const;

/** 显式区分字符长度与 UTF-8 字节长度上限（中文字符通常占 3 字节）。 */
export const OMEGA_LIMITS = Object.freeze({
  MAX_INPUT_CHARS: 16_384,
  MAX_INPUT_BYTES: 24_576,
  MAX_LINES: 96,
  MAX_STATEMENTS: 80,
  MAX_DEPTH: 8,
  MAX_NODES: 64,
  MAX_VISITS: 256,
  MAX_IDENTIFIER_FANOUT: 8,
  MAX_TEXT_CHARS: 600,
  MAX_TITLE_CHARS: 64,
  MAX_REASON_CHARS: 120,
  MAX_BADGE_CHARS: 12,
  MAX_ITEMS_PER_LIST: 12,
  MAX_TABS: 5,
  MAX_FOLLOWUPS: 4,
});

export const FORBIDDEN_AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  'priceCent',
  'price',
  'unitPriceCent',
  'totalCent',
  'selectedCent',
  'remainingCent',
  'available',
  'stock',
  'onHand',
  'reserved',
  'merchantId',
  'merchantName',
  'storeName',
  'quoteVersion',
  'proposalId',
  'proposalStatus',
  'commitReady',
  'orderId',
  'orderStatus',
  'orders',
  'pickupPin',
  'pickupCode',
  'pinCode',
  'userId',
  '__proto__',
  'constructor',
  'prototype',
]);

export const FORBIDDEN_COMPONENT_NAMES: ReadonlySet<string> = new Set([
  'OrderStatus',
  'order_status',
  'Html',
  'RawHtml',
  'Script',
  'Iframe',
  'Style',
  'CustomCss',
  'SqlQuery',
  'HttpRequest',
  'Fetch',
  'PaymentModal',
]);

export const ALLOWED_OMEGA_ACTIONS: ReadonlySet<string> = new Set([
  'toggle_select',
  'set_qty',
  'toggle_lock',
  'replace_slot',
  'set_budget',
  'toggle_setting',
  'ask_followup',
  'open_detail',
  'open_canvas',
  'inspect_sku',
  'inspect_cite',
  'confirm_proposal',
  'requote_selection',
  'reject_proposal',
  'open_url',
]);

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const UNSAFE_HTML_OR_SCRIPT_RE =
  /<\s*\/?\s*(?:script|iframe|object|embed|style|svg|img|a|form|input|link|meta)\b|javascript:|vbscript:|data\s*:\s*text\/html|\bon(?:click|dblclick|error|load|unload|mouse\w+|key\w+|focus|blur|input|change|submit|pointer\w+|touch\w+)\s*=\s*\\?["']/i;
const FORBIDDEN_BADGE_EXEC_RE =
  /已下单|已付款|已支付|已扣款|已退款|取件码|自提码|核销码|sk-|Bearer/i;
const PROTO_POLLUTION_TEXT_RE = /\b(?:__proto__|prototype|constructor)\s*[:=]/i;
const STMT_ASSIGN_RE = /^\s*([A-Za-z_][A-Za-z0-9_]{0,40})\s*=/;

export interface PreParseSecurityResult {
  ok: boolean;
  sanitizedSource: string;
  charLength: number;
  utf8ByteLength: number;
  statementCount: number;
  errors: string[];
}

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * 解析前（Pre-Parse）硬安全门禁：
 * 在调用 `@openuidev/lang-core` 解析器之前阻断超长输入、超多语句、原型污染及菱形 DAG 展开炸弹，
 * 确保异常输入在 <1ms 内安全退出而不造成指数级内存/CPU 消耗。
 */
export function preValidateOpenUiSource(raw: unknown): PreParseSecurityResult {
  const errors: string[] = [];
  if (typeof raw !== 'string') {
    return {
      ok: false,
      sanitizedSource: '',
      charLength: 0,
      utf8ByteLength: 0,
      statementCount: 0,
      errors: ['INPUT_NOT_STRING'],
    };
  }

  let cleaned = raw
    .replace(CONTROL_CHARS_RE, '')
    .replace(/^```(?:openui|text|lang)?\s*\r?\n?/i, '')
    .replace(/\r?\n?\s*```\s*$/i, '')
    .trim();

  const charLength = cleaned.length;
  const byteLen = utf8ByteLength(cleaned);

  if (charLength === 0) {
    return {
      ok: false,
      sanitizedSource: '',
      charLength: 0,
      utf8ByteLength: 0,
      statementCount: 0,
      errors: ['EMPTY_SOURCE'],
    };
  }
  if (charLength > OMEGA_LIMITS.MAX_INPUT_CHARS) {
    errors.push(`INPUT_CHARS_EXCEEDED:${charLength}>${OMEGA_LIMITS.MAX_INPUT_CHARS}`);
  }
  if (byteLen > OMEGA_LIMITS.MAX_INPUT_BYTES) {
    errors.push(`INPUT_BYTES_EXCEEDED:${byteLen}>${OMEGA_LIMITS.MAX_INPUT_BYTES}`);
  }
  if (PROTO_POLLUTION_TEXT_RE.test(cleaned)) {
    errors.push('PROTO_POLLUTION_ATTEMPT');
  }
  if (UNSAFE_HTML_OR_SCRIPT_RE.test(cleaned)) {
    errors.push('UNSAFE_HTML_OR_SCRIPT');
  }

  const lines = cleaned.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length > OMEGA_LIMITS.MAX_LINES) {
    errors.push(`LINE_LIMIT_EXCEEDED:${lines.length}>${OMEGA_LIMITS.MAX_LINES}`);
  }

  // 解析前静态引用图检查：识别循环引用与菱形 DAG 指数放大（如 a=[b,b]; b=[c,c]; ...）
  const definedIds = new Map<string, string>();
  const stmtOrder: string[] = [];
  for (const line of lines) {
    const m = STMT_ASSIGN_RE.exec(line);
    if (!m) continue;
    const id = m[1];
    const rhs = line.slice(line.indexOf('=') + 1);
    definedIds.set(id, rhs);
    stmtOrder.push(id);
  }

  if (stmtOrder.length > OMEGA_LIMITS.MAX_STATEMENTS) {
    errors.push(`STATEMENT_LIMIT_EXCEEDED:${stmtOrder.length}>${OMEGA_LIMITS.MAX_STATEMENTS}`);
  }

  if (definedIds.size > 0 && errors.length === 0) {
    // 构造标识符引用边并估算展开后的树节点数，超限在解析器运行前直接阻断！
    const edges = new Map<string, string[]>();
    const idTokenRe = /\b([A-Za-z_][A-Za-z0-9_]{0,40})\b/g;
    for (const [id, rhs] of definedIds.entries()) {
      // 剔除字符串字面量，避免文案中凑巧出现标识符名造成误报
      const strippedStrings = rhs.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
      const refs: string[] = [];
      let match: RegExpExecArray | null;
      idTokenRe.lastIndex = 0;
      while ((match = idTokenRe.exec(strippedStrings)) !== null) {
        const tok = match[1];
        if (definedIds.has(tok)) refs.push(tok);
      }
      if (refs.length > OMEGA_LIMITS.MAX_IDENTIFIER_FANOUT * 2) {
        errors.push(`FANOUT_EXCEEDED:${id}:${refs.length}`);
        break;
      }
      edges.set(id, refs);
    }

    if (errors.length === 0) {
      const rootId = definedIds.has('root') ? 'root' : stmtOrder[0];
      const visiting = new Set<string>();
      const memoSize = new Map<string, number>();

      const estimateExpandedNodes = (id: string, depth: number): number => {
        if (depth > OMEGA_LIMITS.MAX_DEPTH + 1) {
          errors.push(`PREPARSE_DEPTH_EXCEEDED:${id}`);
          return OMEGA_LIMITS.MAX_NODES + 1;
        }
        if (visiting.has(id)) {
          errors.push(`PREPARSE_CYCLE_DETECTED:${id}`);
          return OMEGA_LIMITS.MAX_NODES + 1;
        }
        if (memoSize.has(id)) {
          return memoSize.get(id)!;
        }
        visiting.add(id);
        let total = 1;
        const refs = edges.get(id) || [];
        for (const childId of refs) {
          total += estimateExpandedNodes(childId, depth + 1);
          if (total > OMEGA_LIMITS.MAX_NODES * 2) {
            errors.push(`PREPARSE_DAG_AMPLIFICATION:${id}`);
            visiting.delete(id);
            return total;
          }
        }
        visiting.delete(id);
        memoSize.set(id, total);
        return total;
      };

      if (rootId) {
        const est = estimateExpandedNodes(rootId, 1);
        if (est > OMEGA_LIMITS.MAX_NODES * 2 && !errors.some((e) => e.startsWith('PREPARSE_'))) {
          errors.push(`PREPARSE_NODE_BUDGET_EXCEEDED:${est}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    sanitizedSource: cleaned,
    charLength,
    utf8ByteLength: byteLen,
    statementCount: stmtOrder.length,
    errors,
  };
}

export function sanitizeText(raw: unknown, maxChars: number, fallback = ''): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!cleaned || UNSAFE_HTML_OR_SCRIPT_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

export function sanitizeBadgeLabel(raw: unknown): string {
  const s = sanitizeText(raw, OMEGA_LIMITS.MAX_BADGE_CHARS, '');
  if (!s || FORBIDDEN_BADGE_EXEC_RE.test(s)) return '';
  return s.replace(/[<>[\]|]/g, '').trim();
}

export function isAllowedUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isSafeSkuId(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw.trim().length > 0 &&
    raw.trim().length <= 64 &&
    /^[A-Za-z0-9_.:-]+$/.test(raw.trim())
  );
}

export interface AuthoritySanitizeAudit {
  strippedForbiddenFields: number;
  droppedComponents: number;
  blockedUrls: number;
  blockedActions: number;
}

export function createSecurityAudit(): AuthoritySanitizeAudit {
  return {
    strippedForbiddenFields: 0,
    droppedComponents: 0,
    blockedUrls: 0,
    blockedActions: 0,
  };
}

/**
 * 递归剥离任何不可信交易字段与原型污染键，返回一个干净无原型链风险的普通对象。
 */
export function stripUntrustedProps(
  value: unknown,
  audit: AuthoritySanitizeAudit,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return value.replace(CONTROL_CHARS_RE, '');
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => stripUntrustedProps(item, audit, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_AUTHORITY_KEYS.has(k)) {
        audit.strippedForbiddenFields += 1;
        continue;
      }
      if (
        (k === 'url' || k === 'href' || k === 'imageUrl') &&
        typeof v === 'string' &&
        !isAllowedUrl(v)
      ) {
        audit.blockedUrls += 1;
        continue;
      }
      out[k] = stripUntrustedProps(v, audit, depth + 1);
    }
    return { ...out };
  }
  return undefined;
}
