import '../security/zodCspInit.ts';
import 'virtual:openui-static.css';
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { z } from 'zod/v4';
import {
  BuiltinActionType,
  defineComponent,
  defineFunction,
  reactive,
  Renderer,
  useStateField,
  type ActionEvent,
  type ComponentRenderProps,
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

export interface ActiveSkuItemSummary {
  skuId: string;
  title: string;
  qty: number;
  unitPrice: number;
}

export interface AuthoritativeSkuRecord {
  skuId: string;
  productId?: string;
  merchantId?: string;
  merchantName?: string;
  storeName?: string;
  title?: string;
  specKey?: string;
  imageUrl?: string;
  priceCent: number;
  priceLabel?: string;
  available: number;
  tradable?: boolean;
}

export interface OpenUiAuthoritySnapshot {
  itemsBySku?: Record<string, AuthoritativeSkuRecord>;
  items?: AuthoritativeSkuRecord[];
  planTitle?: string;
  proposalId?: string | null;
  proposalStatus?: string;
  budgetMaxCent?: number | null;
}

export interface ReactOpenUiBridge {
  reportSkuQty: (skuId: string, qty: number, meta?: { title?: string; unitPrice?: number }) => void;
  reportBudgetYuan: (yuan: number) => void;
  triggerAssistantAction?: (prompt: string, extraVars?: Record<string, unknown>) => void;
  reportVariables?: (vars: Record<string, unknown>) => void;
  reportOverBudget?: (over: boolean) => void;
  isOverBudget?: () => boolean;
  getActiveItems?: () => ActiveSkuItemSummary[];
  hasReportedAuthoritativeRows?: () => boolean;
}

export interface OpenUiAssistantActionPayload {
  prompt: string;
  variables: Record<string, unknown>;
}

interface AuthorityChannelEntry {
  authority: OpenUiAuthoritySnapshot | null;
  draftId: string;
  listeners: Set<() => void>;
}

const AUTHORITY_CHANNEL_SYMBOL = Symbol.for('campus.iui.authorityChannel');

function getAuthorityChannelMap(): Map<string, AuthorityChannelEntry> {
  const g = globalThis as Record<symbol, Map<string, AuthorityChannelEntry> | undefined>;
  if (!g[AUTHORITY_CHANNEL_SYMBOL]) {
    g[AUTHORITY_CHANNEL_SYMBOL] = new Map<string, AuthorityChannelEntry>();
  }
  return g[AUTHORITY_CHANNEL_SYMBOL]!;
}

export function normalizeAuthorityItemsBySku(
  authority?: OpenUiAuthoritySnapshot | null,
): Record<string, AuthoritativeSkuRecord> {
  const out: Record<string, AuthoritativeSkuRecord> = {};
  if (!authority || typeof authority !== 'object') return out;
  if (authority.itemsBySku && typeof authority.itemsBySku === 'object') {
    for (const [key, raw] of Object.entries(authority.itemsBySku)) {
      if (!raw || typeof raw !== 'object') continue;
      const skuId = String(raw.skuId || key || '').trim();
      if (!skuId) continue;
      const priceCent = Math.max(0, Math.trunc(toNum(raw.priceCent, 0)));
      const available = Math.max(0, Math.trunc(toNum(raw.available, 0)));
      out[skuId] = {
        ...raw,
        skuId,
        priceCent,
        priceLabel: raw.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        storeName: String(raw.storeName || raw.merchantName || '').trim(),
        merchantName: String(raw.merchantName || raw.storeName || '').trim(),
      };
    }
  }
  if (Object.keys(out).length === 0 && Array.isArray(authority.items)) {
    for (const raw of authority.items) {
      if (!raw || typeof raw !== 'object') continue;
      const skuId = String(raw.skuId || '').trim();
      if (!skuId) continue;
      const priceCent = Math.max(0, Math.trunc(toNum(raw.priceCent, 0)));
      const available = Math.max(0, Math.trunc(toNum(raw.available, 0)));
      out[skuId] = {
        ...raw,
        skuId,
        priceCent,
        priceLabel: raw.priceLabel || `¥${(priceCent / 100).toFixed(2)}`,
        available,
        storeName: String(raw.storeName || raw.merchantName || '').trim(),
        merchantName: String(raw.merchantName || raw.storeName || '').trim(),
      };
    }
  }
  return out;
}

export const CartBridgeContext = createContext<ReactOpenUiBridge | null>(null);
export const AuthorityContext = createContext<OpenUiAuthoritySnapshot | null>(null);

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  const s = url.trim();
  return s.startsWith('/media/') || s.startsWith('https://') || s.startsWith('http://');
}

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

export function extractOpenUiActionPrompt(event: ActionEvent | null | undefined): string {
  if (!event) return '';
  const type = String(event.type || '').trim();
  if (
    type &&
    type !== BuiltinActionType.ContinueConversation &&
    type !== 'continue_conversation' &&
    type !== 'to_assistant'
  ) {
    return '';
  }
  const params = (event.params && typeof event.params === 'object' ? event.params : {}) as Record<
    string,
    unknown
  >;
  const directMsg =
    typeof params.message === 'string' && params.message.trim()
      ? params.message.trim()
      : typeof params.prompt === 'string' && params.prompt.trim()
        ? params.prompt.trim()
        : '';
  if (directMsg) return directMsg;
  const humanMsg =
    typeof event.humanFriendlyMessage === 'string' ? event.humanFriendlyMessage.trim() : '';
  const ctxStr = typeof params.context === 'string' ? params.context.trim() : '';
  if (humanMsg && ctxStr && ctxStr !== humanMsg) {
    return ctxStr.length >= humanMsg.length ? ctxStr : `${humanMsg}（${ctxStr}）`;
  }
  return humanMsg || ctxStr;
}

export function formatCampusSleepHour(hour: number, withNextDayPrefix = true): string {
  const clamped = Math.max(8, Math.min(30, toNum(hour, 24)));
  const totalMin = Math.round(clamped * 60);
  const wrappedMin = ((totalMin % 1440) + 1440) % 1440;
  const hh = String(Math.floor(wrappedMin / 60)).padStart(2, '0');
  const mm = String(wrappedMin % 60).padStart(2, '0');
  if (withNextDayPrefix && totalMin > 1440) {
    return `次日 ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

export function computeStoreClosingStatus(
  closingTime?: string,
  now: Date = new Date(),
): { text: string; tone: 'open' | 'urgent' | 'closed' } {
  const raw = typeof closingTime === 'string' ? closingTime.trim() : '';
  if (!raw) {
    return { text: '营业中 · 到店即取', tone: 'open' };
  }
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) {
    return { text: '营业中 · 到店即取', tone: 'open' };
  }
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 24 || mm < 0 || mm > 59) {
    return { text: '营业中 · 到店即取', tone: 'open' };
  }
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  let closeMinutes = hh * 60 + mm;
  if (hh === 0 && mm === 0 && nowMinutes >= 360) {
    closeMinutes = 1440;
  }
  const diff = closeMinutes - nowMinutes;
  if (diff <= 0) {
    return { text: '今日已打烊 · 可预约明日', tone: 'closed' };
  }
  if (diff <= 45) {
    return { text: `距打烊 ${diff}m`, tone: 'urgent' };
  }
  const hours = Math.floor(diff / 60);
  const mins = diff % 60;
  return { text: `距打烊 ${hours}h ${mins}m`, tone: 'open' };
}

export function buildDormAaBillText(
  totalYuan: number,
  peopleCount: number,
  activeItems: ActiveSkuItemSummary[] = [],
): string {
  const people = Math.max(2, Math.trunc(toNum(peopleCount, 2)));
  const totalCent = Math.max(0, Math.round(toNum(totalYuan, 0) * 100));
  const total = totalCent / 100;
  const baseCent = Math.floor(totalCent / people);
  const rem = totalCent % people;
  const baseShare = baseCent / 100;
  const head = `【青柠校园自提 AA 账单】共 ${people} 人 · 合计 ¥${total.toFixed(2)}（人均 ¥${baseShare.toFixed(2)}${rem > 0 ? `，其中 ${rem} 人 ¥${((baseCent + 1) / 100).toFixed(2)}` : ''}）`;
  const validItems = activeItems.filter((it) => it && it.qty > 0 && it.title);
  if (validItems.length === 0) return head;
  const detail = validItems
    .map((it) => `${it.title} ×${it.qty}（¥${(it.unitPrice * it.qty).toFixed(2)}）`)
    .join('、');
  return `${head}\n明细：${detail}`;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to hidden textarea below
    }
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', 'true');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

const CampusProductRowSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  title: z.string().describe('Product title'),
  subtitle: z.string().describe('Store, spec, unit price, and stock summary'),
  priceYuan: z.number().describe('Unit price in yuan'),
  maxStock: z.number().describe('Available stock cap'),
  qty: reactive(z.number().describe('Reactive $variable bound to item quantity stepper')),
  imageUrl: z.string().optional().describe('Optional real product image URL from catalog'),
  swapHint: z.string().optional().describe('Optional inline swap CTA label, e.g. 平替省钱'),
});

const CampusBudgetSliderSchema = z.object({
  label: z.string().describe('Slider label, e.g. 本轮预算上限'),
  min: z.number(),
  max: z.number(),
  step: z.number(),
  unit: z.string().describe('Unit suffix, e.g. 元 or 人'),
  value: reactive(z.number().describe('Reactive $variable bound to this slider')),
});

const CampusBudgetSummarySchema = z.object({
  budgetYuan: z.number().describe('Current budget ceiling in yuan'),
  totalYuan: z.number().describe('Current selected cart total in yuan'),
  people: z.number().optional().describe('Optional headcount to show per-person cost'),
});

const CampusCaffeineSandboxSchema = z.object({
  items: z.array(
    z.object({
      title: z.string(),
      caffeineMg: z.number(),
      qty: z.number(),
    }),
  ),
  sleepHour: reactive(
    z.number().describe('Target bedtime hour 21..27, e.g. 24 for 00:00, 25 for 01:00'),
  ),
  intakeHour: z.number().optional(),
});

const CampusPickupRouteBarSchema = z.object({
  stores: z.array(
    z.object({
      storeName: z.string(),
      zone: z.string().optional(),
      closingTime: z.string().optional(),
      itemCount: z.number(),
    }),
  ),
});

const LegacyStackSchema = z.object({
  children: z.array(z.any()),
  direction: z.string().optional(),
  gap: z.any().optional(),
  align: z.string().optional(),
  justify: z.string().optional(),
});

export function CampusProductRowView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusProductRowSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  const field = useStateField(props.skuId || 'qty', props.qty);
  const [imgFailed, setImgFailed] = useState(false);

  const skuId = String(props.skuId || '').trim();
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const authSku = hasAuthority && skuId ? authorityItemsBySku[skuId] : undefined;
  const isUnverifiedBlocked = hasAuthority && !authSku;

  const rawQty = Math.max(0, Math.trunc(toNum(field.value, 0)));
  const unitPrice = authSku
    ? Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) / 100
    : Math.max(0, toNum(props.priceYuan, 0));
  const rawStock = authSku
    ? Math.max(0, Math.trunc(toNum(authSku.available, 0)))
    : Math.max(0, Math.trunc(toNum(props.maxStock, 20)));
  const isSoldOut = authSku ? rawStock <= 0 || authSku.tradable === false : rawStock <= 0;
  const maxCap = isSoldOut ? 0 : Math.min(20, rawStock);
  const qty = isSoldOut ? 0 : Math.min(rawQty, maxCap);
  const isSelected = qty > 0;
  const lineTotal = qty > 1 ? unitPrice * qty : unitPrice;
  const lowStock = !isSoldOut && rawStock > 0 && rawStock <= 5;
  const resolvedTitle = authSku
    ? String(authSku.title || props.title || skuId).trim()
    : String(props.title || skuId).trim();
  const resolvedStoreLabel = authSku
    ? String(authSku.storeName || authSku.merchantName || '').trim()
    : '';
  const resolvedSubtitle = authSku
    ? [
        resolvedStoreLabel,
        String(authSku.specKey || '').trim(),
        `¥${unitPrice.toFixed(2)}`,
        isSoldOut ? '已售罄' : `库存 ${rawStock}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : String(props.subtitle || '');
  const resolvedImageUrl = authSku?.imageUrl || props.imageUrl;
  const swapHintLabel = typeof props.swapHint === 'string' ? props.swapHint.trim() : '';
  const overBudgetActive = Boolean(bridge?.isOverBudget?.());
  const showSwapPill =
    Boolean(swapHintLabel) || lowStock || isSoldOut || (overBudgetActive && isSelected);

  useEffect(() => {
    setImgFailed(false);
  }, [resolvedImageUrl]);

  useEffect(() => {
    if (isUnverifiedBlocked) return;
    if (bridge && skuId) {
      bridge.reportSkuQty(skuId, qty, {
        title: resolvedTitle || skuId,
        unitPrice,
      });
    }
  }, [bridge, isUnverifiedBlocked, skuId, resolvedTitle, unitPrice, qty]);

  if (isUnverifiedBlocked) {
    return React.createElement(
      'div',
      {
        className: 'iui-unverified-sku-blocked',
        'data-unverified-sku': skuId,
        role: 'status',
        style: {
          padding: '8px 12px',
          borderRadius: '8px',
          fontSize: '12px',
          color: 'var(--openui-text-neutral-tertiary, #6b7280)',
          background: 'var(--openui-sunk, rgba(0, 0, 0, 0.035))',
          border: '1px dashed var(--openui-border-default, rgba(0, 0, 0, 0.12))',
        },
      },
      '未锁定商品已拦截，不计入结算',
    );
  }

  const setQty = (next: number) => {
    const clamped = Math.max(0, Math.min(maxCap, Math.trunc(next)));
    if (clamped !== qty) {
      field.setValue(clamped);
    }
  };

  const showImage = isSafeImageUrl(resolvedImageUrl) && !imgFailed;

  return React.createElement(
    'div',
    {
      className: `iui-row iui-items-center iui-justify-between iui-border-bottom iui-campus-row${isSelected ? ' is-selected' : ' is-zero'}`,
      style: {
        paddingTop: '11px',
        paddingBottom: '11px',
        gap: '12px',
        width: '100%',
        opacity: isSelected ? 1 : 0.56,
        transition: 'opacity 0.16s ease',
      },
    },
    React.createElement(
      'div',
      {
        className: 'iui-row iui-items-center',
        style: { flex: '1', minWidth: '0', gap: '12px' },
      },
      showImage
        ? React.createElement('img', {
            src: resolvedImageUrl,
            alt: resolvedTitle || '商品图',
            loading: 'lazy',
            onError: () => setImgFailed(true),
            style: {
              width: '48px',
              height: '48px',
              borderRadius: '11px',
              objectFit: 'cover',
              flexShrink: 0,
              border: '1px solid var(--openui-border-default, rgba(0, 0, 0, 0.08))',
              background: 'var(--openui-sunk, #f7f7f7)',
            },
          })
        : null,
      React.createElement(
        'div',
        {
          className: 'iui-box iui-display-flex iui-dir-column',
          style: { flex: '1', minWidth: '0', gap: '3px' },
        },
        React.createElement(
          'span',
          {
            className: `iui-text iui-text-sm iui-clamp-1 ${isSelected ? 'iui-weight-semibold iui-tone-primary' : 'iui-weight-medium iui-tone-secondary'}`,
          },
          resolvedTitle,
        ),
        React.createElement(
          'span',
          { className: 'iui-text iui-text-xs iui-tone-tertiary' },
          resolvedSubtitle,
        ),
        isSoldOut || lowStock || showSwapPill
          ? React.createElement(
              'div',
              { className: 'iui-campus-row__tags' },
              isSoldOut
                ? React.createElement('span', { className: 'iui-low-stock-tag' }, '已售罄')
                : lowStock
                  ? React.createElement(
                      'span',
                      { className: 'iui-low-stock-tag' },
                      `紧俏仅剩 ${rawStock} 件`,
                    )
                  : null,
              showSwapPill
                ? React.createElement(
                    'button',
                    {
                      type: 'button',
                      className: 'iui-micro-action-pill is-subtle',
                      onClick: () =>
                        bridge?.triggerAssistantAction?.(
                          `把「${resolvedTitle}」换成同店更划算或库存充足的平替款`,
                        ),
                    },
                    swapHintLabel || '换同店平替 ↻',
                  )
                : null,
            )
          : null,
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-row iui-items-center', style: { gap: '12px', flexShrink: 0 } },
      React.createElement(
        'div',
        {
          className: 'iui-box iui-display-flex iui-dir-column iui-items-end',
          style: { gap: '1px' },
        },
        React.createElement(
          'span',
          {
            className: `iui-text iui-text-sm iui-tabular ${isSelected ? 'iui-weight-semibold iui-tone-primary' : 'iui-weight-medium iui-tone-tertiary'}`,
          },
          isSelected
            ? `¥${lineTotal.toFixed(2)}`
            : `${isSoldOut ? '已售罄' : '未选'} · ¥${unitPrice.toFixed(2)}`,
        ),
        qty > 1
          ? React.createElement(
              'span',
              { className: 'iui-text iui-text-xs iui-tabular iui-tone-tertiary' },
              `¥${unitPrice.toFixed(2)} × ${qty}`,
            )
          : null,
      ),
      React.createElement(
        'span',
        { className: 'iui-stepper iui-stepper-sm' },
        React.createElement(
          'span',
          { className: 'iui-stepper-control' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-stepper-btn',
              'aria-label': '减少',
              disabled: qty <= 0,
              onClick: () => setQty(qty - 1),
            },
            '−',
          ),
          React.createElement('span', { className: 'iui-stepper-value' }, String(qty)),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-stepper-btn',
              'aria-label': '增加',
              disabled: isSoldOut || qty >= maxCap,
              onClick: () => setQty(qty + 1),
            },
            '+',
          ),
        ),
      ),
    ),
  );
}

function CampusBudgetSliderView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSliderSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField(props.label || 'budget', props.value);
  const minVal = toNum(props.min, 0);
  const maxVal = Math.max(minVal + 1, toNum(props.max, 100));
  const stepVal = Math.max(1, toNum(props.step, 1));
  const curVal = toNum(field.value, minVal);
  const pct = Math.max(0, Math.min(100, ((curVal - minVal) / (maxVal - minVal)) * 100));

  useEffect(() => {
    const label = String(props.label || '');
    const unit = String(props.unit || '');
    if (bridge && Number.isFinite(curVal) && (/预算/.test(label) || unit === '元')) {
      bridge.reportBudgetYuan(curVal);
    }
  }, [bridge, props.label, props.unit, curVal]);

  return React.createElement(
    'div',
    { className: 'iui-slider', style: { width: '100%' } },
    React.createElement(
      'div',
      { className: 'iui-slider-head' },
      React.createElement('span', { className: 'iui-control-label' }, props.label),
      React.createElement(
        'span',
        { className: 'iui-slider-value' },
        `${curVal}${props.unit || ''}`,
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-slider-track-wrap' },
      React.createElement(
        'div',
        { className: 'iui-slider-rail', 'aria-hidden': 'true' },
        React.createElement('div', {
          className: 'iui-slider-fill',
          style: { width: `${pct}%` },
        }),
      ),
      React.createElement('input', {
        type: 'range',
        className: 'iui-slider-native',
        min: minVal,
        max: maxVal,
        step: stepVal,
        value: curVal,
        'aria-label': props.label || '滑杆调节',
        onChange: (ev: React.ChangeEvent<HTMLInputElement>) => {
          const next = Number(ev.target.value);
          if (Number.isFinite(next)) {
            field.setValue(next);
          }
        },
      }),
    ),
  );
}

export function CampusBudgetSummaryView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSummarySchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  const [aaCopied, setAaCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const activeItems = bridge?.getActiveItems?.() || [];
  const hasAuthoritativeDraftRows =
    hasAuthority && (Boolean(bridge?.hasReportedAuthoritativeRows?.()) || activeItems.length > 0);
  const budget = Math.max(0, toNum(props.budgetYuan, 0));
  const total = hasAuthoritativeDraftRows
    ? activeItems.reduce((sumCent, item) => {
        const authSku = authorityItemsBySku[item.skuId];
        if (!authSku || authSku.available <= 0 || authSku.tradable === false) {
          return sumCent;
        }
        const priceCent = Math.max(0, Math.trunc(toNum(authSku.priceCent, 0)));
        const q = Math.max(0, Math.trunc(toNum(item.qty, 0)));
        return sumCent + priceCent * q;
      }, 0) / 100
    : Math.max(0, toNum(props.totalYuan, 0));
  const people = Math.max(0, Math.trunc(toNum(props.people, 0)));
  const remain = Number((budget - total).toFixed(2));
  const over = budget > 0 && total > budget;
  const rawPct = budget > 0 ? Math.round((total / budget) * 100) : 0;
  const fillPct = Math.max(0, Math.min(100, rawPct));
  const perPerson = people > 1 ? total / people : 0;
  const budgetLabel = Number.isInteger(budget) ? String(budget) : budget.toFixed(2);

  const totalCent = Math.round(total * 100);
  const baseCent = people > 1 ? Math.floor(totalCent / people) : 0;
  const remCent = people > 1 ? totalCent % people : 0;

  useEffect(() => {
    bridge?.reportOverBudget?.(over);
  }, [bridge, over]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  const handleCopyAaBill = async () => {
    if (people <= 1 || total <= 0) return;
    const billText = buildDormAaBillText(total, people, bridge?.getActiveItems?.() || []);
    const copied = await copyTextWithFallback(billText);
    if (copied || typeof document !== 'undefined') {
      setAaCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        setAaCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    }
  };

  return React.createElement(
    'div',
    { className: 'iui-dil-summary' },
    React.createElement(
      'div',
      { className: 'iui-dil-summary__grid' },
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement('span', { className: 'iui-dil-summary__label' }, '当前预算'),
        React.createElement('span', { className: 'iui-dil-summary__val' }, `¥${budget.toFixed(2)}`),
      ),
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement(
          'span',
          { className: 'iui-dil-summary__label' },
          people > 1 ? `商品合计 · 人均 ¥${perPerson.toFixed(2)}` : '商品合计',
        ),
        React.createElement(
          'span',
          { className: `iui-dil-summary__val${over ? ' is-danger' : ''}` },
          `¥${total.toFixed(2)}`,
        ),
      ),
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement(
          'span',
          { className: 'iui-dil-summary__label' },
          over ? `超出预算 (${rawPct}%)` : `剩余预算 (${rawPct}%)`,
        ),
        React.createElement(
          'span',
          { className: `iui-dil-summary__val ${over ? 'is-danger' : 'is-success'}` },
          over ? `-¥${Math.abs(remain).toFixed(2)}` : `¥${remain.toFixed(2)}`,
        ),
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-dil-summary__track', 'aria-hidden': 'true' },
      React.createElement('div', {
        className: `iui-dil-summary__fill${over ? ' is-danger' : ''}`,
        style: { width: `${fillPct}%` },
      }),
    ),
    over
      ? React.createElement(
          'div',
          { className: 'iui-dil-summary__over-row', role: 'alert' },
          React.createElement(
            'span',
            { className: 'iui-dil-summary__over' },
            `超出预算 ¥${Math.abs(remain).toFixed(2)}，可调减件数或一键压回预算内。`,
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-micro-action-pill is-danger',
              onClick: () =>
                bridge?.triggerAssistantAction?.(
                  `帮我把当前方案调整或平替到 ${budgetLabel} 元预算以内`,
                ),
            },
            `一键压回 ¥${budgetLabel} 预算内`,
          ),
        )
      : null,
    people > 1 && total > 0
      ? React.createElement(
          'div',
          { className: 'iui-dil-summary__aa-bar' },
          React.createElement(
            'span',
            { className: 'iui-dil-summary__aa-meta' },
            `群收款实算：人均 ¥${(baseCent / 100).toFixed(2)}${remCent > 0 ? `（其中 ${remCent} 人 ¥${((baseCent + 1) / 100).toFixed(2)}）` : ''}`,
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              className: `iui-micro-action-pill${aaCopied ? ' is-copied' : ''}`,
              onClick: handleCopyAaBill,
            },
            aaCopied ? '已复制 ✓' : '复制群 AA 账单',
          ),
        )
      : null,
  );
}

function CampusCaffeineSandboxView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusCaffeineSandboxSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField('sleepHour', props.sleepHour);
  const rawSleep = toNum(field.value, 24);
  const sleepHour = Math.max(21, Math.min(27, rawSleep));
  const sliderVal = Math.max(22, Math.min(27, sleepHour));
  const startHour =
    props.intakeHour !== undefined && Number.isFinite(Number(props.intakeHour))
      ? Math.max(8, Math.min(23, toNum(props.intakeHour, 20)))
      : 20;

  const list = Array.isArray(props.items) ? props.items : [];
  const totalMg = list.reduce(
    (sum, it) => sum + Math.max(0, toNum(it?.caffeineMg, 0)) * Math.max(0, toNum(it?.qty, 0)),
    0,
  );
  const elapsedToSleep = Math.max(0, sleepHour - startHour);
  const residualMg = Math.round(totalMg * Math.pow(0.5, elapsedToSleep / 5.0));

  useEffect(() => {
    bridge?.reportVariables?.({ $sleepHour: sleepHour });
  }, [bridge, sleepHour]);

  let statusText = '安睡友好';
  let statusClass = 'is-calm';
  if (residualMg > 85) {
    statusText = '睡前偏高 · 建议减半或换无糖茶';
    statusClass = 'is-high';
  } else if (residualMg > 45) {
    statusText = '微提神 · 敏感者留意';
    statusClass = 'is-warn';
  }

  const windowSpan = Math.max(9, Math.min(14, Math.max(9, sleepHour - startHour + 1.5)));
  const yMax = Math.max(120, Math.ceil(Math.max(totalMg, 65) / 20) * 20);
  const padL = 12;
  const padR = 12;
  const padT = 16;
  const plotW = 360 - padL - padR;
  const plotH = 74;
  const baseY = padT + plotH;

  const mapX = (t: number) => padL + Math.max(0, Math.min(1, (t - startHour) / windowSpan)) * plotW;
  const mapY = (mg: number) => baseY - Math.max(0, Math.min(1, mg / yMax)) * plotH;

  const stepsCount = 24;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= stepsCount; i += 1) {
    const t = startHour + (windowSpan * i) / stepsCount;
    const mg = totalMg * Math.pow(0.5, Math.max(0, t - startHour) / 5.0);
    pts.push({ x: Number(mapX(t).toFixed(1)), y: Number(mapY(mg).toFixed(1)) });
  }

  const lineD = pts.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`).join(' ');
  const areaD = `${lineD} L ${pts[pts.length - 1].x} ${baseY} L ${pts[0].x} ${baseY} Z`;
  const y50 = Number(mapY(50).toFixed(1));
  const bedX = Number(mapX(sleepHour).toFixed(1));
  const bedY = Number(mapY(residualMg).toFixed(1));
  const bedLabelAnchor = bedX > 290 ? 'end' : bedX < 70 ? 'start' : 'middle';
  const sliderPct = Math.max(0, Math.min(100, ((sliderVal - 22) / (27 - 22)) * 100));

  return React.createElement(
    'div',
    { className: 'iui-caffeine-sandbox' },
    React.createElement(
      'div',
      { className: 'iui-caffeine-sandbox__head' },
      React.createElement(
        'div',
        { className: 'iui-caffeine-sandbox__metrics' },
        React.createElement(
          'span',
          { className: 'iui-caffeine-sandbox__total' },
          `${Math.round(totalMg)}mg 咖啡因`,
        ),
        React.createElement(
          'span',
          { className: 'iui-caffeine-sandbox__residual' },
          `${formatCampusSleepHour(sleepHour, false)} 入睡残余 ${residualMg}mg`,
        ),
      ),
      React.createElement(
        'span',
        { className: `iui-caffeine-sandbox__pill ${statusClass}` },
        statusText,
      ),
    ),
    React.createElement(
      'svg',
      {
        className: 'iui-caffeine-sandbox__svg',
        viewBox: '0 0 360 112',
        role: 'img',
        'aria-label': `咖啡因代谢半衰期曲线，拟入睡时间残余 ${residualMg} 毫克`,
      },
      React.createElement('line', {
        className: 'iui-caffeine-sandbox__safe-line',
        x1: padL,
        y1: y50,
        x2: padL + plotW,
        y2: y50,
        strokeDasharray: '3 3',
      }),
      React.createElement(
        'text',
        {
          className: 'iui-caffeine-sandbox__axis-note',
          x: padL + 4,
          y: Math.max(11, y50 - 4),
        },
        '50mg 安睡线',
      ),
      React.createElement('path', {
        className: `iui-caffeine-sandbox__area ${statusClass}`,
        d: areaD,
      }),
      React.createElement('path', {
        className: `iui-caffeine-sandbox__curve ${statusClass}`,
        d: lineD,
      }),
      React.createElement('line', {
        className: 'iui-caffeine-sandbox__bed-line',
        x1: bedX,
        y1: padT,
        x2: bedX,
        y2: baseY,
        strokeDasharray: '2 2',
      }),
      React.createElement('circle', {
        className: `iui-caffeine-sandbox__bed-dot ${statusClass}`,
        cx: bedX,
        cy: bedY,
        r: 4,
      }),
      React.createElement(
        'text',
        {
          className: 'iui-caffeine-sandbox__axis-note',
          x: padL,
          y: 106,
        },
        `${formatCampusSleepHour(startHour, false)} 饮用`,
      ),
      React.createElement(
        'text',
        {
          className: 'iui-caffeine-sandbox__bed-label',
          x: bedX,
          y: 106,
          textAnchor: bedLabelAnchor,
        },
        `${formatCampusSleepHour(sleepHour, false)} 拟入睡`,
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-slider', style: { width: '100%' } },
      React.createElement(
        'div',
        { className: 'iui-slider-head' },
        React.createElement('span', { className: 'iui-control-label' }, '拟入睡时间'),
        React.createElement(
          'span',
          { className: 'iui-slider-value' },
          formatCampusSleepHour(sleepHour, true),
        ),
      ),
      React.createElement(
        'div',
        { className: 'iui-slider-track-wrap' },
        React.createElement(
          'div',
          { className: 'iui-slider-rail', 'aria-hidden': 'true' },
          React.createElement('div', {
            className: 'iui-slider-fill',
            style: { width: `${sliderPct}%` },
          }),
        ),
        React.createElement('input', {
          type: 'range',
          className: 'iui-slider-native',
          min: 22,
          max: 27,
          step: 0.5,
          value: sliderVal,
          'aria-label': '拟入睡时间',
          onChange: (ev: React.ChangeEvent<HTMLInputElement>) => {
            const next = Number(ev.target.value);
            if (Number.isFinite(next)) {
              field.setValue(next);
            }
          },
        }),
      ),
    ),
  );
}

function CampusPickupRouteBarView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusPickupRouteBarSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const activeStores = (Array.isArray(props.stores) ? props.stores : []).filter(
    (s) => s && toNum(s.itemCount, 0) > 0,
  );
  if (activeStores.length === 0) return null;

  const isMultiStore = activeStores.length >= 2;
  const now = new Date();

  return React.createElement(
    'div',
    { className: 'iui-pickup-route-bar' },
    React.createElement(
      'div',
      { className: 'iui-pickup-route-bar__head' },
      React.createElement(
        'span',
        { className: `iui-pickup-route-bar__badge${isMultiStore ? ' is-multi' : ' is-single'}` },
        isMultiStore ? `跨 ${activeStores.length} 店自提` : '单店一站取齐 · 免跑两趟',
      ),
      isMultiStore
        ? React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-micro-action-pill is-accent',
              onClick: () =>
                bridge?.triggerAssistantAction?.(
                  '帮我把当前方案合并成同一家校内门店自提，少跑一趟',
                ),
            },
            '少跑一趟 · 并为同店',
          )
        : null,
    ),
    React.createElement(
      'div',
      { className: 'iui-pickup-route-bar__list' },
      ...activeStores.map((store, idx) => {
        const closing = computeStoreClosingStatus(store.closingTime, now);
        const count = Math.max(1, Math.trunc(toNum(store.itemCount, 1)));
        const zoneText =
          typeof store.zone === 'string' && store.zone.trim() ? ` · ${store.zone.trim()}` : '';
        return React.createElement(
          'div',
          {
            key: `${store.storeName}-${idx}`,
            className: 'iui-pickup-route-bar__store',
          },
          React.createElement(
            'span',
            { className: 'iui-pickup-route-bar__name' },
            `${store.storeName}${zoneText}（${count}件）`,
          ),
          React.createElement(
            'span',
            { className: `iui-pickup-route-bar__closing is-${closing.tone}` },
            closing.text,
          ),
        );
      }),
    ),
  );
}

const CampusBudgetSummary = defineComponent({
  name: 'CampusBudgetSummary',
  description:
    'OpenAI DIL minimalist borderless 3-column budget KPI + 3px progress bar + conditional borderless over-budget warning.',
  props: CampusBudgetSummarySchema,
  component: CampusBudgetSummaryView,
});

const CampusProductRow = defineComponent({
  name: 'CampusProductRow',
  description:
    'Authoritative campus product row with optional real thumbnail, line subtotal, and interactive stepper bound to $qN.',
  props: CampusProductRowSchema,
  component: CampusProductRowView,
});

const CampusBudgetSlider = defineComponent({
  name: 'CampusBudgetSlider',
  description:
    'Single-number interactive slider bound two-way to a $number variable (e.g. $budget or $people).',
  props: CampusBudgetSliderSchema,
  component: CampusBudgetSliderView,
});

const CampusCaffeineSandbox = defineComponent({
  name: 'CampusCaffeineSandbox',
  description:
    'Interactive SVG pharmacokinetic half-life caffeine decay sandbox (T1/2 = 5.0h) with 0ms bedtime slider bound to $sleepHour.',
  props: CampusCaffeineSandboxSchema,
  component: CampusCaffeineSandboxView,
});

const CampusPickupRouteBar = defineComponent({
  name: 'CampusPickupRouteBar',
  description:
    'Campus store pickup route & closing-time status bar with 1-click multi-store merge assistant action.',
  props: CampusPickupRouteBarSchema,
  component: CampusPickupRouteBarView,
});

const LegacyStackCompat = defineComponent({
  name: 'Stack',
  description: 'Legacy compatibility flex stack container (prefer Col or Row for new layouts).',
  props: LegacyStackSchema,
  component: ({ props, renderNode }) =>
    React.createElement(
      'div',
      {
        className: 'openui-legacy-stack',
        style: {
          display: 'flex',
          flexDirection: props.direction === 'row' ? 'row' : 'column',
          gap: '12px',
          width: '100%',
        },
      },
      renderNode(props.children),
    ),
});

const Yuan = defineFunction({
  name: 'Yuan',
  description: 'Format a numeric yuan amount as ¥XX.XX or -¥XX.XX',
  params: z.object({ amount: z.number() }),
  returns: z.string(),
  fn: ({ amount }) => {
    const n = toNum(amount, 0);
    return n < 0 ? `-¥${Math.abs(n).toFixed(2)}` : `¥${n.toFixed(2)}`;
  },
});

const Mul = defineFunction({
  name: 'Mul',
  description: 'Multiply two numbers',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => Number((toNum(a, 0) * toNum(b, 0)).toFixed(2)),
});

const Sub = defineFunction({
  name: 'Sub',
  description: 'Subtract b from a',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => Number((toNum(a, 0) - toNum(b, 0)).toFixed(2)),
});

const Div = defineFunction({
  name: 'Div',
  description: 'Divide a by b safely',
  params: z.object({ a: z.number(), b: z.number() }),
  returns: z.number(),
  fn: ({ a, b }) => {
    const denom = toNum(b, 0);
    return denom > 0 ? Number((toNum(a, 0) / denom).toFixed(2)) : 0;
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

function buildAuthoritativeHostFunctions(itemsBySku: Record<string, AuthoritativeSkuRecord>) {
  const AuthPrice = defineFunction({
    name: 'AuthPrice',
    description: 'Return authoritative unit price in yuan from locked catalog (0 if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = itemsBySku[String(skuId || '').trim()];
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
      const row = itemsBySku[String(skuId || '').trim()];
      if (!row) return 0;
      const priceCent = Math.max(0, Math.trunc(toNum(row.priceCent, 0)));
      const q = Math.max(0, Math.trunc(toNum(qty, 0)));
      return Math.round(priceCent * q) / 100;
    },
  });

  const AuthStock = defineFunction({
    name: 'AuthStock',
    description: 'Return authoritative available stock count from locked catalog (0 if unlocked)',
    params: z.object({ skuId: z.string() }),
    returns: z.number(),
    fn: ({ skuId }) => {
      const row = itemsBySku[String(skuId || '').trim()];
      if (!row) return 0;
      return Math.max(0, Math.trunc(toNum(row.available, 0)));
    },
  });

  return [AuthPrice, LineTotal, AuthStock] as const;
}

const [DefaultAuthPrice, DefaultLineTotal, DefaultAuthStock] = buildAuthoritativeHostFunctions({});

export const campusReactOpenUiLibrary = baseIntelligentLibrary.extend({
  components: {
    remove: ['HtmlView', 'YouTube'],
    add: [
      CampusBudgetSummary,
      CampusProductRow,
      CampusBudgetSlider,
      CampusCaffeineSandbox,
      CampusPickupRouteBar,
      LegacyStackCompat,
    ],
  },
  functions: {
    add: [
      Yuan,
      Mul,
      Sub,
      Div,
      Pct,
      Gt,
      Eq,
      If,
      DefaultAuthPrice,
      DefaultLineTotal,
      DefaultAuthStock,
    ],
  },
});

export function createAuthoritativeOpenUiLibrary(
  itemsBySku: Record<string, AuthoritativeSkuRecord>,
) {
  const [AuthPrice, LineTotal, AuthStock] = buildAuthoritativeHostFunctions(itemsBySku);
  const baseFunctions = (campusReactOpenUiLibrary.functions || {}) as Record<string, unknown>;
  return {
    ...campusReactOpenUiLibrary,
    functions: {
      ...baseFunctions,
      AuthPrice,
      LineTotal,
      AuthStock,
    },
  };
}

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

export interface CampusOpenUiErrorBoundaryProps {
  code: string;
  draftId: string;
  authority: OpenUiAuthoritySnapshot | null;
  children?: React.ReactNode;
}

interface CampusOpenUiErrorBoundaryState {
  hasError: boolean;
  resetKey: string;
}

export class CampusOpenUiErrorBoundary extends React.Component<
  CampusOpenUiErrorBoundaryProps,
  CampusOpenUiErrorBoundaryState
> {
  constructor(props: CampusOpenUiErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      resetKey: `${props.draftId || ''}::${props.code || ''}`,
    };
  }

  static getDerivedStateFromError(): Partial<CampusOpenUiErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    nextProps: CampusOpenUiErrorBoundaryProps,
    prevState: CampusOpenUiErrorBoundaryState,
  ): Partial<CampusOpenUiErrorBoundaryState> | null {
    const nextResetKey = `${nextProps.draftId || ''}::${nextProps.code || ''}`;
    if (prevState.resetKey !== nextResetKey) {
      return { hasError: false, resetKey: nextResetKey };
    }
    return null;
  }

  componentDidCatch(error: unknown) {
    console.warn(
      '[CampusOpenUiErrorBoundary] Render error captured, showing authoritative catalog fallback',
      error,
    );
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children ?? null;
    }
    const items = Object.values(normalizeAuthorityItemsBySku(this.props.authority));
    const planTitle = String(this.props.authority?.planTitle || '校内实时核验方案').trim();
    return React.createElement(
      'div',
      {
        className: 'iui-error-boundary-fallback iui-fallback-card',
        'data-testid': 'iui-error-boundary-fallback',
        role: 'region',
        'aria-label': planTitle,
      },
      React.createElement(
        'div',
        { className: 'iui-fallback-head' },
        React.createElement('span', { className: 'iui-fallback-title' }, planTitle),
        React.createElement('span', { className: 'iui-fallback-tag' }, '实时报价'),
      ),
      items.length > 0
        ? React.createElement(
            'div',
            { className: 'iui-fallback-list' },
            items.map((item) => {
              const storeLabel = String(item.storeName || item.merchantName || '').trim();
              const metaText = [
                storeLabel,
                String(item.specKey || '').trim(),
                item.available > 0 ? `库存 ${item.available}` : '已售罄',
              ]
                .filter(Boolean)
                .join(' · ');
              const priceLabel =
                item.priceLabel ||
                `¥${(Math.max(0, Math.trunc(toNum(item.priceCent, 0))) / 100).toFixed(2)}`;
              return React.createElement(
                'div',
                { key: item.skuId, className: 'iui-fallback-row' },
                React.createElement(
                  'div',
                  { className: 'iui-fallback-meta' },
                  React.createElement(
                    'span',
                    { className: 'iui-fallback-name' },
                    item.title || item.skuId,
                  ),
                  React.createElement('span', { className: 'iui-fallback-sub' }, metaText),
                ),
                React.createElement('span', { className: 'iui-fallback-price' }, priceLabel),
              );
            }),
          )
        : React.createElement(
            'div',
            { className: 'iui-fallback-sub' },
            '交互画布暂时不可用，请查看文字说明或稍后重试。',
          ),
    );
  }
}

function ReadyNotifier({ onReady }: { onReady?: () => void }) {
  const notifiedRef = useRef(false);
  useEffect(() => {
    if (!notifiedRef.current && typeof onReady === 'function') {
      notifiedRef.current = true;
      onReady();
    }
  }, [onReady]);
  return null;
}

function readChannelSnapshot(channelId: string): {
  authority: OpenUiAuthoritySnapshot | null;
  draftId: string;
} | null {
  if (!channelId) return null;
  const entry = getAuthorityChannelMap().get(channelId);
  if (!entry) return null;
  return { authority: entry.authority, draftId: entry.draftId };
}

export function OpenUiIslandRuntime({
  p,
  channelId = '',
}: {
  p: OpenUiIslandRenderProps;
  channelId?: string;
}) {
  const latestVariablesRef = useRef<Record<string, unknown>>({});
  const activeItemsRef = useRef<Map<string, ActiveSkuItemSummary>>(new Map());
  const reportedAuthoritativeSkusRef = useRef<Set<string>>(new Set());
  const [overBudget, setOverBudget] = useState(false);
  const [, setCartTick] = useState(0);
  const [channelState, setChannelState] = useState<{
    authority: OpenUiAuthoritySnapshot | null;
    draftId: string;
  } | null>(() => (p.authority ? null : readChannelSnapshot(channelId)));

  useEffect(() => {
    if (p.authority || !channelId) return;
    const map = getAuthorityChannelMap();
    const sync = () => {
      const next = readChannelSnapshot(channelId);
      setChannelState(next);
    };
    sync();
    let entry = map.get(channelId);
    if (!entry) {
      entry = { authority: null, draftId: '', listeners: new Set() };
      map.set(channelId, entry);
    }
    entry.listeners.add(sync);
    return () => {
      entry?.listeners.delete(sync);
    };
  }, [channelId, p.authority]);

  const resolvedAuthority = p.authority ?? channelState?.authority ?? null;
  const resolvedDraftId = String(
    p.draftId ?? channelState?.draftId ?? resolvedAuthority?.proposalId ?? '',
  );
  const authorityItemsBySku = useMemo(
    () => normalizeAuthorityItemsBySku(resolvedAuthority),
    [resolvedAuthority],
  );
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const effectiveLibrary = useMemo(
    () =>
      hasAuthority
        ? createAuthoritativeOpenUiLibrary(authorityItemsBySku)
        : campusReactOpenUiLibrary,
    [hasAuthority, authorityItemsBySku],
  );

  const dispatchAssistantAction = (prompt: string, extraVars?: Record<string, unknown>) => {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) return;
    const variables: Record<string, unknown> = {
      ...latestVariablesRef.current,
      ...(extraVars || {}),
    };
    if (typeof p.onAssistantAction === 'function') {
      p.onAssistantAction({ prompt: cleanPrompt, variables });
    } else {
      p.bridge.triggerAssistantAction?.(cleanPrompt, variables);
    }
  };

  const runtimeBridge: ReactOpenUiBridge = {
    reportSkuQty(skuId, qty, meta) {
      const cleanSkuId = String(skuId || '').trim();
      if (!cleanSkuId) return;
      if (hasAuthority) {
        const authSku = authorityItemsBySku[cleanSkuId];
        if (!authSku) {
          // Never register or forward unlocked/hallucinated SKUs into the cart bridge.
          return;
        }
        const authPriceYuan = Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) / 100;
        const authStock = Math.max(0, Math.trunc(toNum(authSku.available, 0)));
        const clampedQty =
          authStock <= 0 || authSku.tradable === false ? 0 : Math.max(0, Math.min(authStock, qty));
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
          setCartTick((t) => t + 1);
        }
        p.bridge.reportSkuQty(cleanSkuId, clampedQty, {
          title: authTitle,
          unitPrice: authPriceYuan,
        });
        return;
      }
      if (qty > 0) {
        const prev = activeItemsRef.current.get(cleanSkuId);
        activeItemsRef.current.set(cleanSkuId, {
          skuId: cleanSkuId,
          title: meta?.title || prev?.title || cleanSkuId,
          qty,
          unitPrice: meta?.unitPrice ?? prev?.unitPrice ?? 0,
        });
      } else {
        activeItemsRef.current.delete(cleanSkuId);
      }
      p.bridge.reportSkuQty(cleanSkuId, qty, meta);
    },
    reportBudgetYuan(yuan) {
      p.bridge.reportBudgetYuan(yuan);
    },
    reportVariables(vars) {
      if (vars && typeof vars === 'object') {
        Object.assign(latestVariablesRef.current, unwrapOpenUiStateMap(vars));
        p.bridge.reportVariables?.({ ...latestVariablesRef.current });
      }
    },
    reportOverBudget(nextOver) {
      setOverBudget((prev) => (prev === nextOver ? prev : nextOver));
      p.bridge.reportOverBudget?.(nextOver);
    },
    isOverBudget() {
      return overBudget;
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
  };

  const onError = (errors: OpenUIError[]) => {
    if (errors.length > 0 && !p.streaming) {
      console.warn('[OpenUI IntelligentUI]', errors);
    }
  };

  const handleParseResult = (res: ParseResult | null) => {
    const decls = res?.stateDeclarations;
    if (!decls || typeof decls !== 'object') return;
    let changed = false;
    for (const [k, v] of Object.entries(decls)) {
      if (!(k in latestVariablesRef.current)) {
        latestVariablesRef.current[k] = v;
        changed = true;
      }
    }
    if (changed) {
      p.bridge.reportVariables?.({ ...latestVariablesRef.current });
    }
  };

  const handleStateUpdate = (state: Record<string, unknown>) => {
    const unwrapped = unwrapOpenUiStateMap(state);
    Object.assign(latestVariablesRef.current, unwrapped);
    p.bridge.reportVariables?.({ ...latestVariablesRef.current });
  };

  const handleAction = (event: ActionEvent) => {
    if (event?.formState && typeof event.formState === 'object') {
      Object.assign(latestVariablesRef.current, unwrapOpenUiStateMap(event.formState));
    }
    const prompt = extractOpenUiActionPrompt(event);
    if (prompt) {
      dispatchAssistantAction(prompt);
    }
  };

  return React.createElement(
    AuthorityContext.Provider,
    { value: resolvedAuthority },
    React.createElement(ReadyNotifier, { onReady: p.onReady }),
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
            response: p.code,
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

function renderIslandTree(root: Root, p: OpenUiIslandRenderProps, channelId: string) {
  root.render(React.createElement(OpenUiIslandRuntime, { p, channelId }));
}

export function mountOpenUiReactIsland(
  container: HTMLElement,
  initial: OpenUiIslandRenderProps,
): OpenUiIslandHandle {
  const root = createRoot(container);
  const channelId =
    typeof container?.closest === 'function'
      ? String(container.closest('[data-iui-block-id]')?.getAttribute('data-iui-block-id') || '')
      : '';
  renderIslandTree(root, initial, channelId);
  return {
    update(next: OpenUiIslandRenderProps) {
      renderIslandTree(root, next, channelId);
    },
    unmount() {
      root.unmount();
    },
  };
}
