import '../security/zodCspInit.ts';
import 'virtual:openui-static.css';
import React, { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { z } from 'zod/v4';
import {
  createLibrary,
  defineComponent,
  defineFunction,
  Renderer,
  type ActionEvent,
  type DefinedComponent,
  type OpenUIError,
  type ParseResult,
} from '@openuidev/react-lang';
import {
  ThemeProvider,
  type Theme as IntelligentUiTheme,
  library as baseIntelligentLibrary,
} from '@openuidev/intelligent-ui-library';
import { black, swatch, white, withAlpha } from '@openuidev/react-components';
import { buildCampusDarkThemeTokens, buildCampusLightThemeTokens } from './themeTokens.js';
import {
  computeAllowedAuthorityNumbers,
  getSkuUnitPriceCent,
  isSafeImageUrl,
  normalizeAuthorityItemsBySku,
  sanitizeComponentProps,
  toNum,
  type ActiveSkuItemSummary,
  type AllowedAuthorityNumbers,
  type AuthorityGuardRuntimeState,
  type AuthoritativeSkuRecord,
  type OpenUiAssistantActionPayload,
  type OpenUiAuthoritySnapshot,
  type ReactOpenUiBridge,
} from './authorityGuard.ts';
import {
  AuthorityContext,
  CampusBudgetSliderView,
  CampusBudgetSummaryView,
  CampusCaffeineSandboxView,
  CampusOpenUiErrorBoundary,
  CampusPickupRouteBarView,
  CampusProductRowView,
  CartBridgeContext,
  ProductThumbView,
  QtyStepperView,
  buildDormAaBillText,
  campusMicroToolComponents,
  computeStoreClosingStatus,
  extractOpenUiActionPrompt,
  formatCampusSleepHour,
  type CampusOpenUiErrorBoundaryProps,
} from './campusMicroTools.ts';

export type {
  ActiveSkuItemSummary,
  AuthorityGuardRuntimeState,
  AuthoritativeSkuRecord,
  CampusOpenUiErrorBoundaryProps,
  OpenUiAssistantActionPayload,
  OpenUiAuthoritySnapshot,
  ReactOpenUiBridge,
};

export {
  AuthorityContext,
  CampusBudgetSliderView,
  CampusBudgetSummaryView,
  CampusCaffeineSandboxView,
  CampusOpenUiErrorBoundary,
  CampusPickupRouteBarView,
  CampusProductRowView,
  CartBridgeContext,
  ProductThumbView,
  QtyStepperView,
  buildDormAaBillText,
  computeAllowedAuthorityNumbers,
  computeStoreClosingStatus,
  extractOpenUiActionPrompt,
  formatCampusSleepHour,
  normalizeAuthorityItemsBySku,
};

export { sanitizeChartRows, sanitizeOpenUiDisplayText } from './authorityGuard.ts';

export const campusOpenUiLightTheme = buildCampusLightThemeTokens({
  black,
  white,
  swatch,
  withAlpha,
}) as IntelligentUiTheme;

export const campusOpenUiDarkTheme = buildCampusDarkThemeTokens({
  white,
  swatch,
  withAlpha,
}) as IntelligentUiTheme;

const REMOVED_OPENUI_COMPONENTS = new Set(['HtmlView', 'YouTube']);

function unwrapOpenUiStateMap(raw?: Record<string, unknown> | null): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, val] of Object.entries(raw)) {
    if (!key || key.startsWith('__openui')) continue;
    if (val && typeof val === 'object' && !Array.isArray(val) && 'value' in val) {
      out[key] = (val as { value: unknown }).value;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function readBudgetCentFromVars(vars: Record<string, unknown>): number | null {
  for (const key of ['$budget', 'budget']) {
    if (!(key in vars)) continue;
    const yuan = toNum(vars[key], 0);
    if (yuan > 0) return Math.round(yuan * 100);
  }
  return null;
}

function readDeclaredBudgetCentFromCode(code: string): number | null {
  const m = /^\s*\$?budget\s*=\s*(\d+(?:\.\d+)?)\b/m.exec(String(code || ''));
  if (!m) return null;
  const yuan = Number(m[1]);
  return Number.isFinite(yuan) && yuan > 0 ? Math.round(yuan * 100) : null;
}

function readPeopleFromVars(vars: Record<string, unknown>): number | null {
  for (const key of ['$people', 'people']) {
    if (!(key in vars)) continue;
    const count = Math.trunc(toNum(vars[key], 0));
    if (count > 0) return count;
  }
  return null;
}

function readDeclaredPeopleFromCode(code: string): number | null {
  const m = /^\s*\$?people\s*=\s*(\d+)\b/m.exec(String(code || ''));
  if (!m) return null;
  const count = Number.parseInt(m[1], 10);
  return Number.isFinite(count) && count > 0 ? count : null;
}

export function computeAuthorityTruthSignature(authority?: OpenUiAuthoritySnapshot | null): string {
  const itemsBySku = normalizeAuthorityItemsBySku(authority);
  const keys = Object.keys(itemsBySku).sort();
  if (keys.length === 0) return 'none';
  const parts = keys.map((k) => {
    const r = itemsBySku[k];
    const unitCent = getSkuUnitPriceCent(r) || '';
    const unitLabel = String(
      r.unitPriceLabel ||
        (typeof r.attributes?.unitPriceLabel === 'string' ? r.attributes.unitPriceLabel : '') ||
        '',
    ).trim();
    const title = String(r.title || '').trim();
    const store = String(r.storeName || r.merchantName || '').trim();
    const spec = String(r.specKey || '').trim();
    const img = String(r.imageUrl || '').trim();
    return `${k}:${r.priceCent}:${r.available}:${r.tradable === false ? 0 : 1}:${unitCent}:${unitLabel}:${title}:${store}:${spec}:${img}`;
  });
  return `${parts.join('|')}#${authority?.totalCent ?? ''}#${authority?.budgetMaxCent ?? ''}#${authority?.remainingBudgetCent ?? ''}`;
}

function findMatchingCloseParen(src: string, openIdx: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCallArgs(inner: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth > 0) depth -= 1;
    } else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  const tail = inner.slice(start);
  if (tail.trim()) args.push(tail);
  return args;
}

function unquoteSimpleLiteral(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return '';
}

function collectRowBoundQtyVars(code: string): Map<string, string> {
  const bound = new Map<string, string>();
  const rowRe = /\bCampusProductRow\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(code)) !== null) {
    const openIdx = code.indexOf('(', match.index);
    const closeIdx = findMatchingCloseParen(code, openIdx);
    if (closeIdx === -1) continue;
    const args = splitTopLevelCallArgs(code.slice(openIdx + 1, closeIdx));
    if (args.length < 6) continue;
    const skuId = unquoteSimpleLiteral(args[0]);
    const qtyVar = args[5].trim();
    if (skuId && /^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(qtyVar)) {
      bound.set(qtyVar, skuId);
    }
  }
  const stepperRe = /\bQtyStepper\s*\(/g;
  while ((match = stepperRe.exec(code)) !== null) {
    const openIdx = code.indexOf('(', match.index);
    const closeIdx = findMatchingCloseParen(code, openIdx);
    if (closeIdx === -1) continue;
    const args = splitTopLevelCallArgs(code.slice(openIdx + 1, closeIdx));
    if (args.length < 2) continue;
    const skuId = unquoteSimpleLiteral(args[0]);
    const qtyVar = args[1].trim();
    if (skuId && /^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(qtyVar)) {
      bound.set(qtyVar, skuId);
    }
  }
  return bound;
}

function collectSlotBoundVars(authority?: OpenUiAuthoritySnapshot | null): Map<string, string> {
  const slots = new Map<string, string>();
  if (!authority) return slots;
  if (Array.isArray(authority.items) && authority.items.length > 0) {
    authority.items.forEach((item, idx) => {
      const sid = String(item?.skuId || '').trim();
      if (sid && item?.tradable !== false && toNum(item?.priceCent, 0) > 0) {
        slots.set(`$q${idx + 1}`, sid);
      }
    });
    return slots;
  }
  const bySku = normalizeAuthorityItemsBySku(authority);
  const orderedIds =
    Array.isArray(authority.defaultSkuIds) && authority.defaultSkuIds.length > 0
      ? authority.defaultSkuIds
      : Object.keys(bySku);
  orderedIds.forEach((rawId, idx) => {
    const sid = String(rawId || '').trim();
    const row = bySku[sid];
    if (row && row.tradable !== false && row.priceCent > 0) {
      slots.set(`$q${idx + 1}`, sid);
    }
  });
  return slots;
}

export function enforceReactiveLineTotalInCode(
  code: string,
  authority?: OpenUiAuthoritySnapshot | null,
): string {
  if (!code || !code.includes('@LineTotal')) return code;
  const rowBound = collectRowBoundQtyVars(code);
  const slotBound = collectSlotBoundVars(authority);
  const out: string[] = [];
  let lastEmit = 0;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let i = 0;

  while (i < code.length) {
    const ch = code[i];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (code.startsWith('@LineTotal', i)) {
      let ws = i + '@LineTotal'.length;
      while (ws < code.length && (code[ws] === ' ' || code[ws] === '\t')) ws += 1;
      if (code[ws] === '(') {
        const closeIdx = findMatchingCloseParen(code, ws);
        if (closeIdx !== -1) {
          const args = splitTopLevelCallArgs(code.slice(ws + 1, closeIdx));
          let isValid = false;
          if (args.length === 2) {
            const skuId = unquoteSimpleLiteral(args[0]);
            const qtyArg = args[1].trim();
            if (skuId) {
              if (rowBound.has(qtyArg)) {
                isValid = rowBound.get(qtyArg) === skuId;
              } else if (rowBound.size === 0 && /^\$q\d+$/.test(qtyArg)) {
                isValid = slotBound.size === 0 || slotBound.get(qtyArg) === skuId;
              }
            }
          }
          if (!isValid) {
            // OpenUI Lang 无 NaN 字面量：Div 分母 < 1 返回 NaN，使 @Yuan(NaN) 渲染“实时锁定价”而非虚假 ¥0.00
            out.push(code.slice(lastEmit, i), '@Div(0, 0.5)');
            i = closeIdx + 1;
            lastEmit = i;
            continue;
          }
          i = closeIdx + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  if (lastEmit === 0) return code;
  out.push(code.slice(lastEmit));
  return out.join('');
}

const Yuan = defineFunction({
  name: 'Yuan',
  description: 'Format a numeric yuan amount as ¥XX.XX or -¥XX.XX',
  params: z.object({ amount: z.number() }),
  returns: z.string(),
  fn: ({ amount }) => {
    if (typeof amount === 'number' && Number.isNaN(amount)) {
      return '实时锁定价';
    }
    const n = toNum(amount, 0);
    return n < 0 ? `-¥${Math.abs(n).toFixed(2)}` : `¥${n.toFixed(2)}`;
  },
});

const Mul = defineFunction({
  name: 'Mul',
  description: 'Multiply two numbers',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => {
    if ((typeof a === 'number' && Number.isNaN(a)) || (typeof b === 'number' && Number.isNaN(b))) {
      return Number.NaN;
    }
    return Number((toNum(a, 0) * toNum(b, 0)).toFixed(2));
  },
});

const Sub = defineFunction({
  name: 'Sub',
  description: 'Subtract b from a',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => {
    if ((typeof a === 'number' && Number.isNaN(a)) || (typeof b === 'number' && Number.isNaN(b))) {
      return Number.NaN;
    }
    return Number((toNum(a, 0) - toNum(b, 0)).toFixed(2));
  },
});

const Div = defineFunction({
  name: 'Div',
  description: 'Divide a by b safely (divisor must be >= 1)',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => {
    if ((typeof a === 'number' && Number.isNaN(a)) || (typeof b === 'number' && Number.isNaN(b))) {
      return Number.NaN;
    }
    if (b === undefined || b === null) return 0;
    const denom = toNum(b, 0);
    return denom >= 1 ? Number((toNum(a, 0) / denom).toFixed(2)) : Number.NaN;
  },
});

const Pct = defineFunction({
  name: 'Pct',
  description: 'Uncapped integer percentage of part / total',
  params: z.object({ part: z.number(), total: z.number() }),
  returns: z.number(),
  fn: ({ part, total }) => {
    const t = toNum(total, 0);
    return t > 0 ? Math.round((toNum(part, 0) / t) * 100) : 0;
  },
});

const Gt = defineFunction({
  name: 'Gt',
  description: 'Return true if a > b',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.boolean(),
  fn: ({ a, b }) => toNum(a, 0) > toNum(b, 0),
});

const Eq = defineFunction({
  name: 'Eq',
  description: 'Return true if a === b',
  params: z.object({ a: z.unknown(), b: z.unknown() }),
  returns: z.boolean(),
  fn: ({ a, b }) => a === b,
});

const If = defineFunction({
  name: 'If',
  description: 'Return thenVal when cond is true, else elseVal',
  params: z.object({
    cond: z.boolean(),
    thenVal: z.unknown(),
    elseVal: z.unknown(),
  }),
  returns: z.unknown(),
  fn: ({ cond, thenVal, elseVal }) => (cond ? thenVal : elseVal),
});

const AASplit = defineFunction({
  name: 'AASplit',
  description:
    'Exact cent-fair AA split summary string (e.g. "人均 ¥17.82（其中 2 人 ¥17.83）" or "人均 ¥17.80")',
  params: z.object({ totalYuan: z.number(), people: z.number() }),
  returns: z.string(),
  fn: ({ totalYuan, people }) => {
    if (typeof totalYuan === 'number' && Number.isNaN(totalYuan)) {
      return '实时锁定价';
    }
    const totalCent = Math.max(0, Math.round(toNum(totalYuan, 0) * 100));
    const headcount = Math.max(1, Math.trunc(toNum(people, 1)));
    const baseCent = Math.floor(totalCent / headcount);
    const rem = totalCent % headcount;
    const baseStr = (baseCent / 100).toFixed(2);
    if (rem > 0) {
      const highStr = ((baseCent + 1) / 100).toFixed(2);
      return `人均 ¥${baseStr}（其中 ${rem} 人 ¥${highStr}）`;
    }
    return `人均 ¥${baseStr}`;
  },
});

const CaffeineAt = defineFunction({
  name: 'CaffeineAt',
  description: 'Remaining caffeine (mg) after elapsed hours using 5h half-life',
  params: z.object({ mg: z.number(), hours: z.number() }),
  returns: z.number(),
  fn: ({ mg, hours }) => {
    const safeMg = Math.max(0, toNum(mg, 0));
    const safeHours = Math.max(0, toNum(hours, 0));
    return Math.round(safeMg * Math.pow(0.5, safeHours / 5.0));
  },
});

const CaffeineSafeHour = defineFunction({
  name: 'CaffeineSafeHour',
  description:
    'Numeric offset hour when caffeine decays <= thresholdMg (default 50mg) using 5h half-life',
  params: z.object({
    mg: z.number(),
    drinkHour: z.number(),
    thresholdMg: z.number().optional(),
  }),
  returns: z.number(),
  fn: ({ mg, drinkHour, thresholdMg }) => {
    const safeMg = Math.max(0, toNum(mg, 0));
    const safeDrink = toNum(drinkHour, 14);
    const safeThreshold = Math.max(1, toNum(thresholdMg ?? 50, 50));
    if (safeMg <= safeThreshold) {
      return Number(safeDrink.toFixed(1));
    }
    const hoursNeeded = Math.min(48, Math.max(0, 5.0 * Math.log2(safeMg / safeThreshold)));
    return Number((safeDrink + hoursNeeded).toFixed(1));
  },
});

const CAMPUS_PURE_FUNCTIONS = [
  Yuan,
  Mul,
  Sub,
  Div,
  Pct,
  Gt,
  Eq,
  If,
  AASplit,
  CaffeineAt,
  CaffeineSafeHour,
];

const CART_TOTAL_MAX_PAIRS = 16;

function buildCartTotalParamsSchema() {
  const shape: Record<string, z.ZodTypeAny> = {
    s1: z.union([z.string(), z.array(z.unknown())]).optional(),
    q1: z.number().optional(),
  };
  for (let idx = 2; idx <= CART_TOTAL_MAX_PAIRS; idx += 1) {
    shape[`s${idx}`] = z.string().optional();
    shape[`q${idx}`] = z.number().optional();
  }
  return z.object(shape);
}

const CartTotalParamsSchema = buildCartTotalParamsSchema();

function resolveAuthoritySnapshot(
  authorityRef: { current: OpenUiAuthoritySnapshot | null } | OpenUiAuthoritySnapshot | null,
): OpenUiAuthoritySnapshot | null {
  if (!authorityRef) return null;
  if (typeof authorityRef === 'object' && 'current' in authorityRef) {
    return authorityRef.current ?? null;
  }
  return authorityRef as OpenUiAuthoritySnapshot;
}

function buildAuthoritativeHostFunctions(
  authorityRef: { current: OpenUiAuthoritySnapshot | null },
  guardRef?: { current: AuthorityGuardRuntimeState },
) {
  const lookupLockedRow = (skuId: string): AuthoritativeSkuRecord | undefined => {
    const map = normalizeAuthorityItemsBySku(resolveAuthoritySnapshot(authorityRef));
    return map[String(skuId || '').trim()];
  };

  const lookupTradableRow = (skuId: string): AuthoritativeSkuRecord | undefined => {
    const row = lookupLockedRow(skuId);
    if (!row || row.tradable === false || row.priceCent <= 0) return undefined;
    return row;
  };

  const resolveUnitPriceLabel = (row: AuthoritativeSkuRecord): string => {
    const directLabel = typeof row.unitPriceLabel === 'string' ? row.unitPriceLabel.trim() : '';
    if (directLabel) return directLabel;
    return typeof row.attributes?.unitPriceLabel === 'string'
      ? row.attributes.unitPriceLabel.trim()
      : '';
  };

  const AuthTitle = defineFunction({
    name: 'AuthTitle',
    description: 'Return authoritative product title from locked catalog (empty if unknown)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupLockedRow(skuId);
      return row ? String(row.title || '').trim() : '';
    },
  });

  const AuthStore = defineFunction({
    name: 'AuthStore',
    description:
      'Return authoritative store or merchant name from locked catalog (empty if unknown)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupLockedRow(skuId);
      return row ? String(row.storeName || row.merchantName || '').trim() : '';
    },
  });

  const AuthSpec = defineFunction({
    name: 'AuthSpec',
    description: 'Return authoritative SKU specification from locked catalog (empty if unknown)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupLockedRow(skuId);
      return row ? String(row.specKey || '').trim() : '';
    },
  });

  const AuthImage = defineFunction({
    name: 'AuthImage',
    description:
      'Return authoritative safe image URL from locked catalog (empty if unknown/unsafe)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupLockedRow(skuId);
      if (!row) return '';
      const url = String(row.imageUrl || '').trim();
      return isSafeImageUrl(url) ? url : '';
    },
  });

  const AuthPrice = defineFunction({
    name: 'AuthPrice',
    description: 'Return authoritative unit price in yuan from locked catalog (0 if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return 0;
      return Math.max(0, Math.trunc(toNum(row.priceCent, 0))) / 100;
    },
  });

  const LineTotal = defineFunction({
    name: 'LineTotal',
    description: 'Return authoritative line subtotal in yuan for skuId * qty (0 if unlocked)',
    params: z.object({ skuId: z.string(), qty: z.number() }),
    returns: z.number(),
    fn: ({ skuId, qty }) => {
      const cleanSku = String(skuId || '').trim();
      const row = lookupTradableRow(cleanSku);
      const avail = row ? Math.max(0, Math.trunc(toNum(row.available, 0))) : 0;
      const q = !row || avail <= 0 ? 0 : Math.min(avail, Math.max(0, Math.trunc(toNum(qty, 0))));
      if (guardRef?.current && cleanSku) {
        const evalMap = guardRef.current.evaluatedQtyBySku || {};
        if (evalMap[cleanSku] !== q) {
          evalMap[cleanSku] = q;
          guardRef.current.evaluatedQtyBySku = evalMap;
          guardRef.current.version = (guardRef.current.version ?? 0) + 1;
        }
      }
      if (!row || q <= 0) return 0;
      const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));
      return Math.round(priceCent * q) / 100;
    },
  });

  const CartTotal = defineFunction({
    name: 'CartTotal',
    description:
      'Sum authoritative priceCent * clampedQty / 100 across even-length (skuId, qty, ...) pairs (ignores unknown/sold-out SKUs)',
    params: CartTotalParamsSchema,
    returns: z.number(),
    fn: (args) => {
      const pairs: Array<[string, number]> = [];
      const firstArg = (args as Record<string, unknown>).s1;
      if (Array.isArray(firstArg)) {
        for (let i = 0; i < firstArg.length; i += 1) {
          const item = firstArg[i];
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            pairs.push([String(rec.skuId || ''), toNum(rec.qty ?? rec.quantity, 0)]);
          } else if (i + 1 < firstArg.length) {
            pairs.push([String(firstArg[i] || ''), toNum(firstArg[i + 1], 0)]);
            i += 1;
          }
        }
      } else {
        const rec = args as Record<string, unknown>;
        for (let idx = 1; idx <= CART_TOTAL_MAX_PAIRS; idx += 1) {
          const rawSku = rec[`s${idx}`];
          const rawQty = rec[`q${idx}`];
          if (typeof rawSku === 'string' && rawQty !== undefined && rawQty !== null) {
            pairs.push([rawSku, toNum(rawQty, 0)]);
          }
        }
      }

      let sumCent = 0;
      let guardMutated = false;
      for (const [rawSku, rawQty] of pairs) {
        const cleanSku = String(rawSku || '').trim();
        if (!cleanSku) continue;
        const row = lookupTradableRow(cleanSku);
        const avail = row ? Math.max(0, Math.trunc(toNum(row.available, 0))) : 0;
        const clampedQty =
          !row || avail <= 0 ? 0 : Math.min(avail, Math.max(0, Math.trunc(toNum(rawQty, 0))));
        if (guardRef?.current) {
          const evalMap = guardRef.current.evaluatedQtyBySku || {};
          if (evalMap[cleanSku] !== clampedQty) {
            evalMap[cleanSku] = clampedQty;
            guardRef.current.evaluatedQtyBySku = evalMap;
            guardMutated = true;
          }
        }
        if (!row || clampedQty <= 0) continue;
        const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));
        sumCent += priceCent * clampedQty;
      }

      if (guardRef?.current) {
        const sums = guardRef.current.evaluatedSumsCent ?? new Set<number>();
        if (!sums.has(sumCent)) {
          sums.add(sumCent);
          guardRef.current.evaluatedSumsCent = sums;
          guardMutated = true;
        }
        if (guardMutated) {
          guardRef.current.version = (guardRef.current.version ?? 0) + 1;
        }
      }
      return sumCent / 100;
    },
  });

  const AuthStock = defineFunction({
    name: 'AuthStock',
    description: 'Return authoritative available stock count from locked catalog (0 if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return 0;
      return Math.max(0, Math.trunc(toNum(row.available, 0)));
    },
  });

  const AuthAvailable = defineFunction({
    name: 'AuthAvailable',
    description: 'Return integer tradable stock count from locked catalog (0 if sold out/unknown)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return 0;
      return Math.max(0, Math.trunc(toNum(row.available, 0)));
    },
  });

  const AuthUnitPrice = defineFunction({
    name: 'AuthUnitPrice',
    description:
      'Return authoritative normalized unit price in yuan (e.g. per 100ml/100g) from locked catalog, falling back to SKU price (0 if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return 0;
      const unitCent = getSkuUnitPriceCent(row);
      if (unitCent > 0) return unitCent / 100;
      return Math.max(0, Math.trunc(toNum(row.priceCent, 0))) / 100;
    },
  });

  const AuthUnitLabel = defineFunction({
    name: 'AuthUnitLabel',
    description:
      'Return authoritative unit price display label (e.g. ¥0.80/100ml) from locked catalog (empty if absent or unknown)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return '';
      return resolveUnitPriceLabel(row);
    },
  });

  const AuthUnitPriceLabel = defineFunction({
    name: 'AuthUnitPriceLabel',
    description:
      'Return authoritative unit price display label (e.g. ¥0.80/100ml) from locked catalog, falling back to formatted SKU price (empty if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.string(),
    fn: ({ skuId }) => {
      const row = lookupTradableRow(skuId);
      if (!row) return '';
      const label = resolveUnitPriceLabel(row);
      if (label) return label;
      return `¥${(Math.max(0, Math.trunc(toNum(row.priceCent, 0))) / 100).toFixed(2)}`;
    },
  });

  return [
    AuthTitle,
    AuthStore,
    AuthSpec,
    AuthImage,
    AuthPrice,
    LineTotal,
    CartTotal,
    AuthStock,
    AuthAvailable,
    AuthUnitPrice,
    AuthUnitLabel,
    AuthUnitPriceLabel,
  ] as const;
}

const CHART_METRIC_KEY_LABELS: Record<string, string> = {
  unitYuan: '每100ml折算价(元)',
  unitPriceYuan: '每100ml折算价(元)',
  unitPrice: '折算单价(元)',
  priceYuan: '单价(元)',
  price: '单价(元)',
  subtotal: '小计(元)',
  totalYuan: '合计(元)',
  caffeineMg: '咖啡因(mg)',
  caffeine: '咖啡因(mg)',
  sugarScore: '甜度分值',
  stock: '可售库存',
};

export function humanizeChartPropsForDisplay(
  rawProps: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!rawProps || typeof rawProps !== 'object') {
    return (rawProps || {}) as Record<string, unknown>;
  }
  const xKey = typeof rawProps.x === 'string' && rawProps.x.trim() ? rawProps.x.trim() : 'name';
  const protectedKeys = new Set([xKey, 'name', 'label', 'title', 'skuId']);
  const nextSeries = Array.isArray(rawProps.series)
    ? rawProps.series.map((s) =>
        typeof s === 'string' && !protectedKeys.has(s) && CHART_METRIC_KEY_LABELS[s]
          ? CHART_METRIC_KEY_LABELS[s]
          : s,
      )
    : rawProps.series;
  const nextData = Array.isArray(rawProps.data)
    ? rawProps.data.map((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
        const src = row as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(src)) {
          const alias = !protectedKeys.has(k) ? CHART_METRIC_KEY_LABELS[k] : undefined;
          if (alias && !(alias in src)) {
            out[alias] = v;
          } else {
            out[k] = v;
          }
        }
        return out;
      })
    : rawProps.data;
  return {
    ...rawProps,
    ...(nextSeries !== undefined ? { series: nextSeries } : {}),
    ...(nextData !== undefined ? { data: nextData } : {}),
  };
}

interface AllowedNumbersCache {
  authority: OpenUiAuthoritySnapshot | null;
  version: number;
  allowed: AllowedAuthorityNumbers;
}

function wrapDisplayComponent(
  orig: DefinedComponent<any>,
  authorityRef: { current: OpenUiAuthoritySnapshot | null },
  guardRef: { current: AuthorityGuardRuntimeState },
  allowedCache: { current: AllowedNumbersCache | null },
): DefinedComponent<any> {
  const OriginalComponent = orig.component;
  return defineComponent({
    name: orig.name,
    description: orig.description,
    props: orig.props,
    component: (renderProps) => {
      // Subscribe ONLY to AuthorityContext (not CartBridgeContext) so dragging sliders or
      // mutating cart quantities never forces unrelated sibling display components to re-render.
      const ctxAuthority = useContext(AuthorityContext);
      const effectiveAuthority = ctxAuthority ?? resolveAuthoritySnapshot(authorityRef);
      const guardVersion = guardRef.current.version ?? 0;
      let allowed: AllowedAuthorityNumbers;
      const cached = allowedCache.current;
      if (cached && cached.authority === effectiveAuthority && cached.version === guardVersion) {
        allowed = cached.allowed;
      } else {
        allowed = computeAllowedAuthorityNumbers(effectiveAuthority, guardRef.current);
        allowedCache.current = {
          authority: effectiveAuthority,
          version: guardVersion,
          allowed,
        };
      }
      const sanitizedProps = allowed.hasAuthority
        ? sanitizeComponentProps(
            orig.name,
            (renderProps.props || {}) as Record<string, unknown>,
            allowed,
          )
        : renderProps.props;
      const nextProps =
        orig.name === 'Chart'
          ? humanizeChartPropsForDisplay((sanitizedProps || {}) as Record<string, unknown>)
          : sanitizedProps;
      return React.createElement(OriginalComponent, {
        ...renderProps,
        props: nextProps,
      });
    },
  });
}

export function createCampusOpenUiLibrary(
  authorityRef: { current: OpenUiAuthoritySnapshot | null },
  guardRef?: { current: AuthorityGuardRuntimeState },
) {
  const effectiveGuardRef =
    guardRef ??
    ({ current: { evaluatedQtyBySku: {}, evaluatedSumsCent: new Set<number>(), version: 0 } } as {
      current: AuthorityGuardRuntimeState;
    });
  const allowedCache: { current: AllowedNumbersCache | null } = { current: null };
  const baseComponents = Object.values(baseIntelligentLibrary.components)
    .filter((comp) => !REMOVED_OPENUI_COMPONENTS.has(comp.name))
    .map((comp) => wrapDisplayComponent(comp, authorityRef, effectiveGuardRef, allowedCache));

  const baseFunctions = Object.values(baseIntelligentLibrary.functions || {});
  const baseActions = Object.values(baseIntelligentLibrary.actions || {});
  const authoritativeFunctions = buildAuthoritativeHostFunctions(authorityRef, effectiveGuardRef);
  const safeComponentGroups = Array.isArray(baseIntelligentLibrary.componentGroups)
    ? baseIntelligentLibrary.componentGroups.map((group) => ({
        ...group,
        components: Array.isArray(group.components)
          ? group.components.filter((name) => !REMOVED_OPENUI_COMPONENTS.has(name))
          : group.components,
      }))
    : baseIntelligentLibrary.componentGroups;

  return createLibrary({
    root: baseIntelligentLibrary.root,
    components: [...baseComponents, ...campusMicroToolComponents],
    functions: [...baseFunctions, ...CAMPUS_PURE_FUNCTIONS, ...authoritativeFunctions],
    ...(baseActions.length > 0 ? { actions: baseActions } : {}),
    componentGroups: safeComponentGroups,
  });
}

export const campusReactOpenUiLibrary = createCampusOpenUiLibrary({ current: null });

export interface OpenUiIslandRenderProps {
  code: string;
  streaming: boolean;
  mode: 'light' | 'dark';
  bridge: ReactOpenUiBridge;
  authority?: OpenUiAuthoritySnapshot | null;
  draftId?: string | null;
  onReady?: () => void;
  onAssistantAction?: (payload: OpenUiAssistantActionPayload) => void;
}

export interface OpenUiIslandHandle {
  update: (next: OpenUiIslandRenderProps) => void;
  unmount: () => void;
}

function ReadyNotifier({ onReady, resetKey }: { onReady?: () => void; resetKey: string }) {
  const notifiedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!resetKey) {
      notifiedKeyRef.current = '';
      return;
    }
    if (notifiedKeyRef.current !== resetKey && typeof onReady === 'function') {
      notifiedKeyRef.current = resetKey;
      onReady();
    }
  }, [onReady, resetKey]);
  return null;
}

export function OpenUiIslandRuntime({ p }: { p: OpenUiIslandRenderProps }) {
  const latestVariablesRef = useRef<Record<string, unknown>>({});
  const activeItemsRef = useRef<Map<string, ActiveSkuItemSummary>>(new Map());
  const reportedAuthoritativeSkusRef = useRef<Set<string>>(new Set());
  const activeBudgetCentRef = useRef<number | null>(null);
  const activePeopleRef = useRef<number | null>(null);
  const evaluatedQtyMapRef = useRef<Record<string, number>>({});
  const evaluatedSumsRef = useRef<Set<number>>(new Set());
  const overBudgetRef = useRef<boolean>(false);
  const budgetDraggingRef = useRef<boolean>(false);
  const cartVersionRef = useRef<number>(0);
  const cartSubscribersRef = useRef<Set<() => void>>(new Set());
  const lastDraftIdRef = useRef<string>(String(p.draftId ?? p.authority?.proposalId ?? ''));
  const lastCodeEmptyRef = useRef<boolean>(!String(p.code || '').trim());
  const readyResetNonceRef = useRef<number>(0);
  const authorityRef = useRef<OpenUiAuthoritySnapshot | null>(p.authority ?? null);
  const bridgePropRef = useRef<ReactOpenUiBridge>(p.bridge);
  const onAssistantActionRef = useRef(p.onAssistantAction);
  const streamingRef = useRef<boolean>(p.streaming);
  const codeRef = useRef<string>(p.code);
  const guardVersionRef = useRef<number>(0);
  const guardRef = useRef<AuthorityGuardRuntimeState>({
    activeItems: [],
    activeBudgetCent: null,
    activePeople: null,
    evaluatedQtyBySku: evaluatedQtyMapRef.current,
    evaluatedSumsCent: evaluatedSumsRef.current,
    version: 0,
  });

  const resolvedAuthority = p.authority ?? null;
  const resolvedDraftId = String(p.draftId ?? resolvedAuthority?.proposalId ?? '');
  const isCodeEmpty = !String(p.code || '').trim();
  const draftChanged = lastDraftIdRef.current !== resolvedDraftId;
  const codeCleared = isCodeEmpty && !lastCodeEmptyRef.current;
  const codeRestored = !isCodeEmpty && lastCodeEmptyRef.current;
  if (draftChanged || codeCleared) {
    lastDraftIdRef.current = resolvedDraftId;
    evaluatedQtyMapRef.current = {};
    evaluatedSumsRef.current = new Set();
    activeItemsRef.current.clear();
    reportedAuthoritativeSkusRef.current.clear();
    activeBudgetCentRef.current = null;
    activePeopleRef.current = null;
    latestVariablesRef.current = {};
    overBudgetRef.current = false;
    budgetDraggingRef.current = false;
    guardVersionRef.current += 1;
    readyResetNonceRef.current += 1;
  } else if (codeRestored) {
    readyResetNonceRef.current += 1;
  }
  lastCodeEmptyRef.current = isCodeEmpty;

  const authorityItemsBySku = useMemo(
    () => normalizeAuthorityItemsBySku(resolvedAuthority),
    [resolvedAuthority],
  );
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const authorityItemsBySkuRef = useRef(authorityItemsBySku);
  const hasAuthorityRef = useRef(hasAuthority);

  // Keep refs synchronously current during render so stable runtimeBridge & callbacks read fresh state.
  authorityRef.current = resolvedAuthority;
  authorityItemsBySkuRef.current = authorityItemsBySku;
  hasAuthorityRef.current = hasAuthority;
  bridgePropRef.current = p.bridge;
  onAssistantActionRef.current = p.onAssistantAction;
  streamingRef.current = p.streaming;
  codeRef.current = p.code;

  const declaredCodeBudgetCent = useMemo(() => readDeclaredBudgetCentFromCode(p.code), [p.code]);
  const declaredCodePeople = useMemo(() => readDeclaredPeopleFromCode(p.code), [p.code]);
  const authorityHeadcount =
    typeof resolvedAuthority?.headcount === 'number' &&
    Number.isFinite(resolvedAuthority.headcount) &&
    resolvedAuthority.headcount > 0
      ? Math.trunc(resolvedAuthority.headcount)
      : null;

  guardRef.current = {
    activeItems: Array.from(activeItemsRef.current.values()),
    activeBudgetCent: activeBudgetCentRef.current ?? declaredCodeBudgetCent,
    activePeople: activePeopleRef.current ?? declaredCodePeople ?? authorityHeadcount,
    evaluatedQtyBySku: evaluatedQtyMapRef.current,
    evaluatedSumsCent: evaluatedSumsRef.current,
    version: guardVersionRef.current,
  };

  // Rebuild library ONLY when authoritative SKU truth changes, so streaming chunks stay O(1)
  // while live catalog price/sold-out updates re-evaluate @Auth* functions.
  const authorityTruthSig = useMemo(
    () => computeAuthorityTruthSignature(resolvedAuthority),
    [resolvedAuthority],
  );
  const effectiveLibrary = useMemo(
    () => createCampusOpenUiLibrary(authorityRef, guardRef),
    [authorityTruthSig],
  );

  // Memoize OpenUI code preprocessing so slider drags and cart updates never re-parse source strings.
  const processedCode = useMemo(
    () => enforceReactiveLineTotalInCode(p.code, resolvedAuthority),
    [p.code, resolvedAuthority],
  );

  const notifyCartSubscribers = useCallback(() => {
    cartVersionRef.current += 1;
    for (const listener of cartSubscribersRef.current) {
      listener();
    }
  }, []);

  const syncGuardState = useCallback(() => {
    const authHeadcount =
      typeof authorityRef.current?.headcount === 'number' &&
      Number.isFinite(authorityRef.current.headcount) &&
      authorityRef.current.headcount > 0
        ? Math.trunc(authorityRef.current.headcount)
        : null;
    guardVersionRef.current += 1;
    guardRef.current = {
      activeItems: Array.from(activeItemsRef.current.values()),
      activeBudgetCent:
        activeBudgetCentRef.current ?? readDeclaredBudgetCentFromCode(codeRef.current),
      activePeople:
        activePeopleRef.current ?? readDeclaredPeopleFromCode(codeRef.current) ?? authHeadcount,
      evaluatedQtyBySku: evaluatedQtyMapRef.current,
      evaluatedSumsCent: evaluatedSumsRef.current,
      version: guardVersionRef.current,
    };
  }, []);

  const updateActiveBudgetCent = useCallback(
    (nextBudgetCent: number | null) => {
      if (
        nextBudgetCent !== null &&
        nextBudgetCent > 0 &&
        activeBudgetCentRef.current !== nextBudgetCent
      ) {
        activeBudgetCentRef.current = nextBudgetCent;
        syncGuardState();
        notifyCartSubscribers();
      }
    },
    [notifyCartSubscribers, syncGuardState],
  );

  const updateActivePeople = useCallback(
    (nextPeople: number | null) => {
      if (nextPeople !== null && nextPeople > 0 && activePeopleRef.current !== nextPeople) {
        activePeopleRef.current = nextPeople;
        syncGuardState();
        notifyCartSubscribers();
      }
    },
    [notifyCartSubscribers, syncGuardState],
  );

  const dispatchAssistantAction = useCallback(
    (prompt: string, extraVars?: Record<string, unknown>) => {
      const cleanPrompt = String(prompt || '').trim();
      if (!cleanPrompt) return;
      const variables: Record<string, unknown> = {
        ...latestVariablesRef.current,
        ...(extraVars || {}),
      };
      if (typeof onAssistantActionRef.current === 'function') {
        onAssistantActionRef.current({ prompt: cleanPrompt, variables });
      } else {
        bridgePropRef.current.triggerAssistantAction?.(cleanPrompt, variables);
      }
    },
    [],
  );

  // Build runtimeBridge ONCE for the entire island lifetime so CartBridgeContext NEVER invalidates
  // or busts React.memo on sibling wrapped components / Charts during slider drags or stepper clicks.
  const runtimeBridge = useMemo<ReactOpenUiBridge>(
    () => ({
      reportSkuQty(skuId, qty, meta) {
        const cleanSkuId = String(skuId || '').trim();
        if (!cleanSkuId) return;
        if (hasAuthorityRef.current) {
          const authSku = authorityItemsBySkuRef.current[cleanSkuId];
          if (!authSku) {
            // Never register or forward unlocked/hallucinated SKUs into the cart bridge.
            return;
          }
          const authPriceYuan = Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) / 100;
          const authStock = Math.max(0, Math.trunc(toNum(authSku.available, 0)));
          const clampedQty =
            authStock <= 0 || authSku.tradable === false
              ? 0
              : Math.max(0, Math.min(authStock, qty));
          const authTitle = String(authSku.title || meta?.title || cleanSkuId).trim();
          const prev = activeItemsRef.current.get(cleanSkuId);
          const hadReported = reportedAuthoritativeSkusRef.current.has(cleanSkuId);
          reportedAuthoritativeSkusRef.current.add(cleanSkuId);
          let changed = !hadReported;
          if (clampedQty > 0) {
            if (
              !prev ||
              prev.qty !== clampedQty ||
              prev.unitPrice !== authPriceYuan ||
              prev.title !== authTitle
            ) {
              activeItemsRef.current.set(cleanSkuId, {
                skuId: cleanSkuId,
                title: authTitle,
                qty: clampedQty,
                unitPrice: authPriceYuan,
              });
              changed = true;
            }
          } else if (prev) {
            activeItemsRef.current.delete(cleanSkuId);
            changed = true;
          }
          if (changed) {
            syncGuardState();
            notifyCartSubscribers();
          }
          bridgePropRef.current.reportSkuQty(cleanSkuId, clampedQty, {
            title: authTitle,
            unitPrice: authPriceYuan,
          });
          return;
        }
        let changed = false;
        if (qty > 0) {
          const prev = activeItemsRef.current.get(cleanSkuId);
          const nextTitle = meta?.title || prev?.title || cleanSkuId;
          const nextPrice = meta?.unitPrice ?? prev?.unitPrice ?? 0;
          if (
            !prev ||
            prev.qty !== qty ||
            prev.unitPrice !== nextPrice ||
            prev.title !== nextTitle
          ) {
            activeItemsRef.current.set(cleanSkuId, {
              skuId: cleanSkuId,
              title: nextTitle,
              qty,
              unitPrice: nextPrice,
            });
            changed = true;
          }
        } else if (activeItemsRef.current.has(cleanSkuId)) {
          activeItemsRef.current.delete(cleanSkuId);
          changed = true;
        }
        if (changed) {
          syncGuardState();
          notifyCartSubscribers();
        }
        bridgePropRef.current.reportSkuQty(cleanSkuId, qty, meta);
      },
      reportBudgetYuan(yuan) {
        if (Number.isFinite(yuan) && yuan > 0) {
          updateActiveBudgetCent(Math.round(yuan * 100));
        }
        bridgePropRef.current.reportBudgetYuan(yuan);
      },
      inspectSku(skuId, label) {
        const cleanSkuId = String(skuId || '').trim();
        if (!cleanSkuId) return;
        const authSku = authorityItemsBySkuRef.current[cleanSkuId];
        if (hasAuthorityRef.current && !authSku) return;
        const resolvedLabel = String(label || authSku?.title || cleanSkuId).trim();
        bridgePropRef.current.inspectSku?.(cleanSkuId, resolvedLabel);
      },
      reportVariables(vars) {
        if (vars && typeof vars === 'object') {
          const unwrapped = unwrapOpenUiStateMap(vars);
          Object.assign(latestVariablesRef.current, unwrapped);
          updateActiveBudgetCent(readBudgetCentFromVars(latestVariablesRef.current));
          updateActivePeople(readPeopleFromVars(latestVariablesRef.current));
          bridgePropRef.current.reportVariables?.({ ...latestVariablesRef.current });
        }
      },
      reportOverBudget(nextOver) {
        if (overBudgetRef.current !== nextOver) {
          overBudgetRef.current = nextOver;
          notifyCartSubscribers();
        }
        bridgePropRef.current.reportOverBudget?.(nextOver);
      },
      isOverBudget() {
        return overBudgetRef.current;
      },
      reportBudgetDragging(dragging) {
        const next = Boolean(dragging);
        if (budgetDraggingRef.current !== next) {
          budgetDraggingRef.current = next;
          notifyCartSubscribers();
        }
      },
      isBudgetDragging() {
        return budgetDraggingRef.current;
      },
      subscribeCart(listener) {
        cartSubscribersRef.current.add(listener);
        return () => {
          cartSubscribersRef.current.delete(listener);
        };
      },
      getCartVersion() {
        return cartVersionRef.current;
      },
      getActiveItems() {
        return Array.from(activeItemsRef.current.values());
      },
      hasReportedAuthoritativeRows() {
        return reportedAuthoritativeSkusRef.current.size > 0;
      },
      triggerAssistantAction(prompt, extraVars) {
        dispatchAssistantAction(prompt, extraVars);
      },
    }),
    [
      dispatchAssistantAction,
      notifyCartSubscribers,
      syncGuardState,
      updateActiveBudgetCent,
      updateActivePeople,
    ],
  );

  const onError = useCallback((errors: OpenUIError[]) => {
    if (errors.length > 0 && !streamingRef.current) {
      console.warn('[OpenUI IntelligentUI]', errors);
    }
  }, []);

  const handleParseResult = useCallback(
    (res: ParseResult | null) => {
      const decls = res?.stateDeclarations;
      if (!decls || typeof decls !== 'object') return;
      let changed = false;
      for (const [k, v] of Object.entries(decls)) {
        if (!(k in latestVariablesRef.current)) {
          latestVariablesRef.current[k] = v;
          changed = true;
        }
      }
      updateActiveBudgetCent(readBudgetCentFromVars(latestVariablesRef.current));
      updateActivePeople(readPeopleFromVars(latestVariablesRef.current));
      if (changed) {
        bridgePropRef.current.reportVariables?.({ ...latestVariablesRef.current });
      }
    },
    [updateActiveBudgetCent, updateActivePeople],
  );

  const handleStateUpdate = useCallback(
    (state: Record<string, unknown>) => {
      const unwrapped = unwrapOpenUiStateMap(state);
      Object.assign(latestVariablesRef.current, unwrapped);
      updateActiveBudgetCent(readBudgetCentFromVars(latestVariablesRef.current));
      updateActivePeople(readPeopleFromVars(latestVariablesRef.current));
      bridgePropRef.current.reportVariables?.({ ...latestVariablesRef.current });
    },
    [updateActiveBudgetCent, updateActivePeople],
  );

  const handleAction = useCallback(
    (event: ActionEvent) => {
      if (event?.formState && typeof event.formState === 'object') {
        Object.assign(latestVariablesRef.current, unwrapOpenUiStateMap(event.formState));
      }
      const prompt = extractOpenUiActionPrompt(event);
      if (prompt) {
        dispatchAssistantAction(prompt);
      }
    },
    [dispatchAssistantAction],
  );

  const readyResetKey = isCodeEmpty ? '' : `${resolvedDraftId}:${readyResetNonceRef.current}`;

  return React.createElement(
    AuthorityContext.Provider,
    { value: resolvedAuthority },
    React.createElement(ReadyNotifier, { onReady: p.onReady, resetKey: readyResetKey }),
    React.createElement(
      CampusOpenUiErrorBoundary,
      {
        code: p.code,
        draftId: resolvedDraftId,
        authority: resolvedAuthority,
      },
      React.createElement(
        ThemeProvider,
        {
          mode: p.mode,
          lightTheme: campusOpenUiLightTheme,
          darkTheme: campusOpenUiDarkTheme,
        },
        React.createElement(
          CartBridgeContext.Provider,
          { value: runtimeBridge },
          React.createElement(Renderer, {
            key: readyResetNonceRef.current,
            response: processedCode,
            library: effectiveLibrary,
            isStreaming: p.streaming,
            onParseResult: handleParseResult,
            onStateUpdate: handleStateUpdate,
            onAction: handleAction,
            onError,
          }),
        ),
      ),
    ),
  );
}

function renderIslandTree(root: Root, p: OpenUiIslandRenderProps) {
  root.render(React.createElement(OpenUiIslandRuntime, { p }));
}

export function mountOpenUiReactIsland(
  container: HTMLElement,
  initial: OpenUiIslandRenderProps,
): OpenUiIslandHandle {
  const root = createRoot(container);
  renderIslandTree(root, initial);
  return {
    update(next: OpenUiIslandRenderProps) {
      renderIslandTree(root, next);
    },
    unmount() {
      root.unmount();
    },
  };
}
