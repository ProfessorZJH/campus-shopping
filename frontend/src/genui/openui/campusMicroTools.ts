import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { z } from 'zod/v4';
import {
  BuiltinActionType,
  defineComponent,
  reactive,
  useStateField,
  type ActionEvent,
  type ComponentRenderProps,
} from '@openuidev/react-lang';
import {
  isSafeImageUrl,
  normalizeAuthorityItemsBySku,
  sanitizeUnlockedDisplayText,
  toNum,
  type ActiveSkuItemSummary,
  type OpenUiAuthoritySnapshot,
  type ReactOpenUiBridge,
} from './authorityGuard.ts';

export const CartBridgeContext = createContext<ReactOpenUiBridge | null>(null);
export const AuthorityContext = createContext<OpenUiAuthoritySnapshot | null>(null);

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' && typeof document !== 'undefined' ? useLayoutEffect : useEffect;

const NOOP_UNSUBSCRIBE = () => {};
const SERVER_CART_SNAPSHOT = () => 0;

function useCartBridgeTick(bridge: ReactOpenUiBridge | null): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) => bridge?.subscribeCart?.(onStoreChange) ?? NOOP_UNSUBSCRIBE,
    [bridge],
  );
  const getSnapshot = useCallback(() => bridge?.getCartVersion?.() ?? 0, [bridge]);
  return useSyncExternalStore(subscribe, getSnapshot, SERVER_CART_SNAPSHOT);
}

function extractSanitizedSellingPoint(
  rawSubtitle: unknown,
  storeLabel: string,
  specKey: string,
  title: string,
): string {
  const raw = typeof rawSubtitle === 'string' ? rawSubtitle.trim() : '';
  if (!raw) return '';
  const cleaned = sanitizeUnlockedDisplayText(raw);
  const parts = cleaned
    .split(/[·|｜/]+/)
    .map((part) => part.trim())
    .filter((part) => {
      if (!part || part.length < 2) return false;
      if (part.includes('实时锁定价') || part.includes('实时库存')) return false;
      if (part === storeLabel || part === specKey || part === title) return false;
      if (/^(?:假店|假库存|黑店|库存|余量)\b/.test(part)) return false;
      return true;
    });
  return parts.join(' · ');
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

export async function copyTextWithFallback(text: string): Promise<boolean> {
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

const QtyStepperSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  qty: reactive(z.number().describe('Reactive $variable bound to item quantity')),
});

const ProductThumbSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  aspectRatio: z
    .number()
    .optional()
    .describe('Optional width/height ratio for the thumbnail frame (default 1)'),
});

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

export function QtyStepperView({ props }: ComponentRenderProps<z.infer<typeof QtyStepperSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  const field = useStateField(props.skuId || 'qty', props.qty);

  const skuId = String(props.skuId || '').trim();
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const authSku = hasAuthority && skuId ? authorityItemsBySku[skuId] : undefined;
  const isUnknown = hasAuthority && !authSku;

  const rawStock = authSku
    ? Math.max(0, Math.trunc(toNum(authSku.available, 0)))
    : isUnknown
      ? 0
      : 20;
  const isSoldOut = isUnknown || (authSku ? rawStock <= 0 || authSku.tradable === false : false);
  const maxCap = isSoldOut ? 0 : Math.min(20, rawStock);
  const rawQty = Math.max(0, Math.trunc(toNum(field.value, 0)));
  const qty = isSoldOut ? 0 : Math.min(rawQty, maxCap);
  const unitPrice = authSku ? Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) / 100 : 0;
  const resolvedTitle = authSku ? String(authSku.title || skuId).trim() : skuId || '商品';
  const lastReportedRef = useRef<string>('');

  useIsomorphicLayoutEffect(() => {
    if (isUnknown || !bridge || !skuId) return;
    const sig = `${skuId}|${qty}|${resolvedTitle}|${unitPrice}`;
    if (lastReportedRef.current === sig) return;
    lastReportedRef.current = sig;
    bridge.reportSkuQty(skuId, qty, {
      title: resolvedTitle,
      unitPrice,
    });
  }, [bridge, isUnknown, skuId, resolvedTitle, unitPrice, qty]);

  const setQty = (next: number) => {
    if (isSoldOut || isUnknown) return;
    const clamped = Math.max(0, Math.min(maxCap, Math.trunc(next)));
    if (clamped !== qty) {
      field.setValue(clamped);
    }
  };

  return React.createElement(
    'span',
    {
      className: `iui-atomic-stepper${isSoldOut ? ' is-disabled' : ''}`,
      'data-sku-id': skuId,
      ...(isUnknown ? { 'data-unverified-sku': skuId } : {}),
      ...(isSoldOut && !isUnknown ? { 'data-sold-out': 'true' } : {}),
    },
    React.createElement(
      'button',
      {
        type: 'button',
        className: 'iui-stepper-btn',
        'aria-label': `减少 ${resolvedTitle} 数量`,
        disabled: isSoldOut || qty <= 0,
        onClick: () => setQty(qty - 1),
      },
      '−',
    ),
    React.createElement(
      'span',
      { className: 'iui-stepper-value iui-tabular', 'aria-live': 'polite' },
      String(qty),
    ),
    React.createElement(
      'button',
      {
        type: 'button',
        className: 'iui-stepper-btn',
        'aria-label': `增加 ${resolvedTitle} 数量`,
        disabled: isSoldOut || qty >= maxCap,
        onClick: () => setQty(qty + 1),
      },
      '+',
    ),
    isSoldOut
      ? React.createElement(
          'span',
          { className: 'iui-atomic-stepper__note' },
          isUnknown ? '未核验' : '已售罄',
        )
      : null,
  );
}

export function ProductThumbView({
  props,
}: ComponentRenderProps<z.infer<typeof ProductThumbSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  const [imgFailed, setImgFailed] = useState(false);

  const skuId = String(props.skuId || '').trim();
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const authSku = skuId ? authorityItemsBySku[skuId] : undefined;
  const rawImageUrl = authSku ? String(authSku.imageUrl || '').trim() : '';
  const showImage = Boolean(authSku) && isSafeImageUrl(rawImageUrl) && !imgFailed;
  const resolvedTitle = authSku ? String(authSku.title || skuId).trim() : skuId || '商品';
  const ratio =
    props.aspectRatio !== undefined &&
    Number.isFinite(Number(props.aspectRatio)) &&
    Number(props.aspectRatio) > 0
      ? Math.max(0.5, Math.min(2.5, Number(props.aspectRatio)))
      : 1;
  const fallbackChar = resolvedTitle.replace(/[\s【】[\]()（）]/g, '').slice(0, 1) || '品';

  useEffect(() => {
    setImgFailed(false);
  }, [rawImageUrl]);

  return React.createElement(
    'button',
    {
      type: 'button',
      className: `iui-product-thumb${showImage ? ' has-image' : ' is-fallback'}`,
      'data-sku-id': skuId,
      'aria-label': `查看 ${resolvedTitle} 详情`,
      disabled: !authSku,
      style: { aspectRatio: String(ratio) },
      onClick: () => {
        if (authSku) {
          bridge?.inspectSku?.(skuId, resolvedTitle);
        }
      },
    },
    showImage
      ? React.createElement('img', {
          className: 'iui-product-thumb__img',
          src: rawImageUrl,
          alt: resolvedTitle,
          loading: 'lazy',
          onError: () => setImgFailed(true),
        })
      : React.createElement(
          'span',
          { className: 'iui-product-thumb__fallback', 'aria-hidden': 'true' },
          fallbackChar,
        ),
  );
}

export function CampusProductRowView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusProductRowSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  useCartBridgeTick(bridge);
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
  const resolvedSpecKey = authSku ? String(authSku.specKey || '').trim() : '';
  const lockedMetaSubtitle = authSku
    ? [
        resolvedStoreLabel,
        resolvedSpecKey,
        `¥${unitPrice.toFixed(2)}`,
        isSoldOut ? '已售罄' : `库存 ${rawStock}`,
      ]
        .filter(Boolean)
        .join(' · ')
    : String(props.subtitle || '');
  const sanitizedSellingPoint = authSku
    ? extractSanitizedSellingPoint(
        props.subtitle,
        resolvedStoreLabel,
        resolvedSpecKey,
        resolvedTitle,
      )
    : '';
  const resolvedSubtitle = sanitizedSellingPoint
    ? `${lockedMetaSubtitle} · ${sanitizedSellingPoint}`
    : lockedMetaSubtitle;
  const resolvedImageUrl = authSku
    ? String(authSku.imageUrl || '').trim()
    : hasAuthority
      ? ''
      : String(props.imageUrl || '');
  const rawSwapHintLabel = typeof props.swapHint === 'string' ? props.swapHint.trim() : '';
  const swapHintLabel =
    hasAuthority && rawSwapHintLabel
      ? sanitizeUnlockedDisplayText(rawSwapHintLabel)
      : rawSwapHintLabel;
  const overBudgetActive = Boolean(bridge?.isOverBudget?.());
  const showSwapPill =
    Boolean(swapHintLabel) || lowStock || isSoldOut || (overBudgetActive && isSelected);

  useEffect(() => {
    setImgFailed(false);
  }, [resolvedImageUrl]);

  const lastReportedRef = useRef<string>('');
  useIsomorphicLayoutEffect(() => {
    if (isUnverifiedBlocked || !bridge || !skuId) return;
    const sig = `${skuId}|${qty}|${resolvedTitle}|${unitPrice}`;
    if (lastReportedRef.current === sig) return;
    lastReportedRef.current = sig;
    bridge.reportSkuQty(skuId, qty, {
      title: resolvedTitle || skuId,
      unitPrice,
    });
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
          fontSize: '13px',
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

  const handleInspect = () => {
    if (skuId) {
      bridge?.inspectSku?.(skuId, resolvedTitle || skuId);
    }
  };

  const showImage = isSafeImageUrl(resolvedImageUrl) && !imgFailed;

  return React.createElement(
    'div',
    {
      className: `iui-row iui-items-center iui-justify-between iui-border-bottom iui-campus-row${isSelected ? ' is-selected' : ' is-zero'}`,
      style: {
        paddingTop: '10px',
        paddingBottom: '10px',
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
        ? React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-campus-row__thumb-btn',
              'aria-label': `查看 ${resolvedTitle} 详情`,
              onClick: handleInspect,
              style: {
                padding: 0,
                border: 0,
                background: 'transparent',
                cursor: 'pointer',
                flexShrink: 0,
                lineHeight: 0,
              },
            },
            React.createElement('img', {
              src: resolvedImageUrl,
              alt: resolvedTitle || '商品图',
              loading: 'lazy',
              onError: () => setImgFailed(true),
              style: {
                width: '48px',
                height: '48px',
                borderRadius: '11px',
                objectFit: 'cover',
                display: 'block',
                border: '1px solid var(--openui-border-default, rgba(0, 0, 0, 0.08))',
                background: 'var(--openui-sunk, #f7f7f7)',
              },
            }),
          )
        : null,
      React.createElement(
        'div',
        {
          className: 'iui-box iui-display-flex iui-dir-column',
          style: { flex: '1', minWidth: '0', gap: '4px' },
        },
        React.createElement(
          'button',
          {
            type: 'button',
            className: `iui-campus-row__title-btn iui-text iui-text-sm iui-clamp-1 ${isSelected ? 'iui-weight-semibold iui-tone-primary' : 'iui-weight-medium iui-tone-secondary'}`,
            onClick: handleInspect,
            style: {
              padding: 0,
              border: 0,
              background: 'transparent',
              textAlign: 'left',
              cursor: 'pointer',
              font: 'inherit',
              color: 'inherit',
            },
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

function computeAuthoritativeCartTotals(
  authority: OpenUiAuthoritySnapshot | null,
  authorityItemsBySku: Record<string, any>,
  bridge: ReactOpenUiBridge | null,
  fallbackPropTotal = 0,
): { totalYuan: number; selectedQtyCount: number } {
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const activeItems = bridge?.getActiveItems?.() || [];
  const hasAuthoritativeDraftRows =
    hasAuthority && (Boolean(bridge?.hasReportedAuthoritativeRows?.()) || activeItems.length > 0);

  if (hasAuthoritativeDraftRows) {
    let sumCent = 0;
    let qtySum = 0;
    for (const item of activeItems) {
      const authSku = authorityItemsBySku[item.skuId];
      if (!authSku || authSku.available <= 0 || authSku.tradable === false) {
        continue;
      }
      const priceCent = Math.max(0, Math.trunc(toNum(authSku.priceCent, 0)));
      const q = Math.max(0, Math.trunc(toNum(item.qty, 0)));
      sumCent += priceCent * q;
      qtySum += q;
    }
    return { totalYuan: sumCent / 100, selectedQtyCount: qtySum };
  }

  if (hasAuthority) {
    const qtyMap =
      authority?.proposalQuantities && typeof authority.proposalQuantities === 'object'
        ? authority.proposalQuantities
        : {};
    const defaultIds =
      Array.isArray(authority?.defaultSkuIds) && authority.defaultSkuIds.length > 0
        ? authority.defaultSkuIds
        : Object.keys(qtyMap).length > 0
          ? Object.keys(qtyMap)
          : [];
    let sumCent = 0;
    for (const rawId of defaultIds) {
      const authSku = authorityItemsBySku[String(rawId || '').trim()];
      if (!authSku || authSku.available <= 0 || authSku.tradable === false) continue;
      const rawQty = qtyMap[authSku.skuId];
      const q =
        typeof rawQty === 'number' && Number.isFinite(rawQty)
          ? Math.max(0, Math.min(authSku.available, Math.trunc(rawQty)))
          : 1;
      sumCent += Math.max(0, Math.trunc(toNum(authSku.priceCent, 0))) * q;
    }
    const fallbackQty = Object.values(qtyMap).reduce(
      (sum, q) => sum + Math.max(0, Math.trunc(toNum(q, 0))),
      0,
    );
    if (sumCent > 0) {
      return { totalYuan: sumCent / 100, selectedQtyCount: fallbackQty };
    }
    if (
      typeof authority?.totalCent === 'number' &&
      Number.isFinite(authority.totalCent) &&
      authority.totalCent >= 0
    ) {
      return { totalYuan: Math.trunc(authority.totalCent) / 100, selectedQtyCount: fallbackQty };
    }
    return { totalYuan: 0, selectedQtyCount: fallbackQty };
  }

  return { totalYuan: Math.max(0, toNum(fallbackPropTotal, 0)), selectedQtyCount: 0 };
}

/**
 * Frame-rate-independent exponential spring interpolator for 60/120fps visual fluidity.
 * Initializes synchronously to `target` so SSR (`renderToStaticMarkup`) and first paint are exact,
 * snaps instantaneously when `immediate` is true (active pointer drag), and springs smoothly on discrete jumps.
 */
function useSpringNumber(
  target: number,
  speed = 24,
  immediate = false,
): { value: number; moving: boolean } {
  const safeTarget = Number.isFinite(target) ? target : 0;
  const [state, setState] = useState<{ value: number; moving: boolean }>({
    value: safeTarget,
    moving: false,
  });
  const currentRef = useRef(safeTarget);
  const targetRef = useRef(safeTarget);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number | null>(null);

  targetRef.current = safeTarget;

  useEffect(() => {
    if (
      immediate ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    ) {
      if (rafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
        lastTsRef.current = null;
      }
      currentRef.current = safeTarget;
      setState((prev) =>
        prev.value === safeTarget && !prev.moving ? prev : { value: safeTarget, moving: false },
      );
      return;
    }
    if (Math.abs(safeTarget - currentRef.current) < 0.004) {
      if (currentRef.current !== safeTarget || state.moving) {
        currentRef.current = safeTarget;
        setState({ value: safeTarget, moving: false });
      }
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastTsRef.current = null;
    const step = (ts: number) => {
      const prevTs = lastTsRef.current ?? ts - 16.67;
      lastTsRef.current = ts;
      const dtSec = Math.min(0.064, Math.max(0.001, (ts - prevTs) / 1000));
      const dest = targetRef.current;
      const diff = dest - currentRef.current;
      if (Math.abs(diff) < 0.008) {
        currentRef.current = dest;
        rafRef.current = null;
        lastTsRef.current = null;
        setState({ value: dest, moving: false });
        return;
      }
      const alpha = 1 - Math.exp(-speed * dtSec);
      currentRef.current += diff * alpha;
      setState({ value: currentRef.current, moving: true });
      rafRef.current = window.requestAnimationFrame(step);
    };

    rafRef.current = window.requestAnimationFrame(step);
  }, [safeTarget, speed, immediate]);

  useEffect(
    () => () => {
      if (rafRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  return immediate ? { value: safeTarget, moving: false } : state;
}

export function CampusBudgetSliderView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSliderSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  useCartBridgeTick(bridge);
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const field = useStateField(props.label || 'budget', props.value);
  const minVal = toNum(props.min, 0);
  const maxVal = Math.max(minVal + 1, toNum(props.max, 100));
  const rawStepVal = Math.max(0.5, toNum(props.step, 1));
  const rawLabel = String(props.label || '').trim();
  const cleanLabel =
    rawLabel
      .replace(/\s*[（(][^）)]*(?:24\s*点|表示|凌晨|可选|范围|示例)[^）)]*[）)]\s*/g, '')
      .trim() || rawLabel;
  const unitStr = String(props.unit || '').trim();
  const isSleepSlider =
    /入睡|睡觉|作息|就寝/.test(cleanLabel) ||
    (/^(?:点|时|小时|h)$/i.test(unitStr) && minVal >= 18 && maxVal >= 24 && maxVal <= 30);
  const isBudgetSlider = !isSleepSlider && (/预算/.test(cleanLabel) || unitStr === '元');
  // Smooth 1-yuan fine-grain drag resolution on budget sliders instead of jerky 5-yuan staircase jumps
  const stepVal = isBudgetSlider ? Math.min(rawStepVal, 1) : rawStepVal;
  const authFallbackBudget =
    isBudgetSlider &&
    typeof authority?.budgetMaxCent === 'number' &&
    Number.isFinite(authority.budgetMaxCent) &&
    authority.budgetMaxCent > 0
      ? Math.trunc(authority.budgetMaxCent) / 100
      : minVal;
  const propFallbackVal =
    props.value !== undefined && props.value !== null
      ? toNum(props.value, authFallbackBudget)
      : authFallbackBudget;
  const curVal =
    field.value !== undefined && field.value !== null
      ? toNum(field.value, propFallbackVal)
      : propFallbackVal;
  const span = Math.max(0.0001, maxVal - minVal);
  const pct = Math.max(0, Math.min(100, ((curVal - minVal) / span) * 100));

  const { totalYuan } = computeAuthoritativeCartTotals(authority, authorityItemsBySku, bridge, 0);
  const hasCostPin = isBudgetSlider && totalYuan > 0 && totalYuan > minVal && totalYuan < maxVal;
  const costPct = hasCostPin
    ? Math.max(2, Math.min(98, ((totalYuan - minVal) / span) * 100))
    : null;
  const breakevenVal = isBudgetSlider && totalYuan > 0 ? Math.ceil(totalYuan) : null;

  const [isDragging, setIsDragging] = useState(false);
  const [isSnapped, setIsSnapped] = useState(false);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isOver = isBudgetSlider && totalYuan > 0 && curVal < totalYuan;
  const headroomRatio =
    isBudgetSlider && curVal > 0 && totalYuan > 0 ? (curVal - totalYuan) / curVal : 1;
  const toneClass = !isBudgetSlider
    ? 'is-neutral'
    : isOver
      ? 'is-danger'
      : headroomRatio < 0.22
        ? 'is-tight'
        : 'is-abundant';

  const displayValueText = isSleepSlider
    ? formatCampusSleepHour(curVal)
    : `${Number.isInteger(curVal) ? curVal : curVal.toFixed(1)}${unitStr}`;

  useEffect(() => {
    if (bridge && Number.isFinite(curVal) && isBudgetSlider) {
      bridge.reportBudgetYuan(curVal);
    }
  }, [bridge, isBudgetSlider, curVal]);

  useEffect(
    () => () => {
      if (snapTimerRef.current !== null) clearTimeout(snapTimerRef.current);
      if (isBudgetSlider) {
        bridge?.reportBudgetDragging?.(false);
      }
    },
    [bridge, isBudgetSlider],
  );

  const handleDragStart = () => {
    setIsDragging(true);
    if (isBudgetSlider) {
      bridge?.reportBudgetDragging?.(true);
    }
  };

  const handleDragEnd = () => {
    setIsDragging(false);
    if (isBudgetSlider) {
      bridge?.reportBudgetDragging?.(false);
    }
  };

  const handleSliderChange = (ev: React.ChangeEvent<HTMLInputElement>) => {
    let next = Number(ev.target.value);
    if (!Number.isFinite(next)) return;

    // Pseudo-haptic magnetic detent right at the breakeven integer ceiling
    if (
      isBudgetSlider &&
      breakevenVal !== null &&
      breakevenVal >= minVal &&
      breakevenVal <= maxVal &&
      Math.abs(next - breakevenVal) <= 0.55 &&
      curVal !== breakevenVal
    ) {
      next = breakevenVal;
      setIsSnapped(true);
      if (snapTimerRef.current !== null) clearTimeout(snapTimerRef.current);
      snapTimerRef.current = setTimeout(() => {
        setIsSnapped(false);
        snapTimerRef.current = null;
      }, 320);
    }

    field.setValue(next);
  };

  const baseFillPct = costPct !== null ? Math.min(pct, costPct) : pct;
  const cushionLeftPct = costPct !== null && pct > costPct ? costPct : 0;
  const cushionWidthPct = costPct !== null && pct > costPct ? pct - costPct : 0;
  const deficitLeftPct = costPct !== null && pct < costPct ? pct : 0;
  const deficitWidthPct = costPct !== null && pct < costPct ? costPct - pct : 0;
  const costPinLabel =
    totalYuan > 0
      ? `花费 ¥${Number.isInteger(totalYuan) ? totalYuan : totalYuan.toFixed(2).replace(/0$/, '')}`
      : '';

  return React.createElement(
    'div',
    {
      className: `iui-slider ${toneClass}${isDragging ? ' is-dragging' : ''}${isSnapped ? ' is-snapped' : ''}`,
      style: { width: '100%' },
    },
    React.createElement(
      'div',
      { className: 'iui-slider-head', style: { gap: '8px', flexWrap: 'nowrap' } },
      React.createElement(
        'div',
        {
          className: 'iui-slider-title-group',
          style: { minWidth: 0, flexWrap: 'nowrap', overflow: 'hidden' },
        },
        React.createElement(
          'span',
          { className: 'iui-control-label', style: { whiteSpace: 'nowrap', flexShrink: 0 } },
          cleanLabel,
        ),
        costPct !== null
          ? React.createElement(
              'span',
              {
                className: `iui-slider-anchor-hint ${toneClass}`,
                style: {
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  fontVariantNumeric: 'tabular-nums',
                },
              },
              isOver
                ? `距花费线差 ¥${(totalYuan - curVal).toFixed(2)}`
                : Math.abs(curVal - (breakevenVal ?? 0)) < 0.01
                  ? '已磁吸对齐花费临界线'
                  : `花费基准 ¥${totalYuan.toFixed(2)}`,
            )
          : null,
      ),
      React.createElement(
        'span',
        {
          className: `iui-slider-value ${toneClass}`,
          style: { whiteSpace: 'nowrap', flexShrink: 0, fontVariantNumeric: 'tabular-nums' },
        },
        displayValueText,
      ),
    ),
    React.createElement(
      'div',
      {
        className: `iui-slider-track-wrap${hasCostPin ? ' has-cost-pin' : ''}`,
      },
      React.createElement(
        'div',
        { className: 'iui-slider-rail', 'aria-hidden': 'true' },
        React.createElement('div', {
          className: `iui-slider-fill${costPct !== null ? ' is-coupled-base' : ''}`,
          style: { width: `${baseFillPct.toFixed(2)}%` },
        }),
        cushionWidthPct > 0.05
          ? React.createElement('div', {
              className: `iui-slider-cushion ${toneClass}`,
              style: {
                left: `${cushionLeftPct.toFixed(2)}%`,
                width: `${cushionWidthPct.toFixed(2)}%`,
              },
            })
          : null,
        deficitWidthPct > 0.05
          ? React.createElement('div', {
              className: 'iui-slider-deficit',
              style: {
                left: `${deficitLeftPct.toFixed(2)}%`,
                width: `${deficitWidthPct.toFixed(2)}%`,
              },
            })
          : null,
      ),
      costPct !== null
        ? React.createElement(
            'div',
            {
              className: `iui-slider-cost-pin ${toneClass}`,
              style: {
                left: `calc(${costPct.toFixed(2)}% + ${((50 - costPct) * 0.2).toFixed(2)}px)`,
              },
              'aria-hidden': 'true',
            },
            React.createElement('span', { className: 'iui-slider-cost-pin__tick' }),
            React.createElement(
              'span',
              {
                className: 'iui-slider-cost-pin__tag',
                style:
                  costPct < 10
                    ? { left: '0', transform: 'none' }
                    : costPct > 90
                      ? { right: '0', left: 'auto', transform: 'none' }
                      : undefined,
              },
              costPinLabel,
            ),
          )
        : null,
      React.createElement(
        'div',
        {
          className: `iui-slider-thumb-visual ${toneClass}${isDragging ? ' is-dragging' : ''}${isSnapped ? ' is-snapped' : ''}`,
          style: {
            left: `calc(${pct.toFixed(2)}% + ${((50 - pct) * 0.2).toFixed(2)}px)`,
          },
          'aria-hidden': 'true',
        },
        React.createElement('span', { className: 'iui-slider-thumb-visual__core' }),
      ),
      React.createElement('input', {
        type: 'range',
        className: 'iui-slider-native is-custom-thumb',
        min: minVal,
        max: maxVal,
        step: stepVal,
        value: curVal,
        'aria-label': cleanLabel || '滑杆调节',
        onPointerDown: handleDragStart,
        onPointerUp: handleDragEnd,
        onPointerCancel: handleDragEnd,
        onBlur: handleDragEnd,
        onChange: handleSliderChange,
      }),
    ),
  );
}

export function CampusBudgetSummaryView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSummarySchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  useCartBridgeTick(bridge);
  const [aaCopyState, setAaCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [overBump, setOverBump] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevOverRef = useRef(false);
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const authFallbackBudgetYuan =
    typeof authority?.budgetMaxCent === 'number' &&
    Number.isFinite(authority.budgetMaxCent) &&
    authority.budgetMaxCent > 0
      ? Math.trunc(authority.budgetMaxCent) / 100
      : 0;
  const budget =
    props.budgetYuan === undefined || props.budgetYuan === null
      ? authFallbackBudgetYuan
      : Math.max(0, toNum(props.budgetYuan, 0));
  const { totalYuan: total, selectedQtyCount } = computeAuthoritativeCartTotals(
    authority,
    authorityItemsBySku,
    bridge,
    toNum(props.totalYuan, 0),
  );
  const people = Math.max(0, Math.trunc(toNum(props.people, 0)));
  const hasBudget = budget > 0;
  const remain = Number((budget - total).toFixed(2));
  const over = hasBudget && total > budget;

  // Instant 1:1 tracking while dragging slider; smooth spring settle on discrete jumps
  const isBudgetDragging = Boolean(bridge?.isBudgetDragging?.());
  const budgetSpring = useSpringNumber(budget, 26, isBudgetDragging);
  const totalSpring = useSpringNumber(total, 26, false);
  const animBudget = hasBudget ? Math.max(0.01, budgetSpring.value) : 0;
  const animTotal = Math.max(0, totalSpring.value);
  const animRemain = animBudget - animTotal;
  const isLiquidMoving = budgetSpring.moving || totalSpring.moving;

  const rawPct = hasBudget ? Math.round((total / budget) * 100) : 0;
  const remainPct = hasBudget ? Math.max(0, 100 - rawPct) : 0;
  const overPct = over ? Math.max(1, rawPct - 100) : 0;

  // Continuous sub-pixel ratios for the dual-chamber liquid energy tank
  const animOver = hasBudget && animTotal > animBudget + 0.005;
  const spendSharePct = !hasBudget
    ? 0
    : animOver
      ? Math.max(6, Math.min(96, (animBudget / Math.max(0.01, animTotal)) * 100))
      : Math.max(0, Math.min(100, (animTotal / animBudget) * 100));
  const headroomSharePct = !hasBudget || animOver ? 0 : Math.max(0, 100 - spendSharePct);
  const spillSharePct = animOver ? Math.max(4, 100 - spendSharePct) : 0;
  const headroomTone = over ? 'is-danger' : remainPct < 22 ? 'is-tight' : 'is-abundant';

  const perPerson = people > 1 ? total / people : 0;
  const budgetLabel = Number.isInteger(budget) ? String(budget) : budget.toFixed(2);

  const totalCent = Math.round(total * 100);
  const baseCent = people > 1 ? Math.floor(totalCent / people) : 0;
  const remCent = people > 1 ? totalCent % people : 0;

  useEffect(() => {
    bridge?.reportOverBudget?.(over);
    if (over && !prevOverRef.current) {
      setOverBump(true);
      if (bumpTimerRef.current !== null) clearTimeout(bumpTimerRef.current);
      bumpTimerRef.current = setTimeout(() => {
        setOverBump(false);
        bumpTimerRef.current = null;
      }, 360);
    }
    prevOverRef.current = over;
  }, [bridge, over]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      if (bumpTimerRef.current !== null) {
        clearTimeout(bumpTimerRef.current);
      }
    },
    [],
  );

  const handleCopyAaBill = async () => {
    if (people <= 1 || total <= 0) return;
    const billText = buildDormAaBillText(total, people, bridge?.getActiveItems?.() || []);
    const copied = await copyTextWithFallback(billText);
    setAaCopyState(copied ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setAaCopyState('idle');
      copyTimerRef.current = null;
    }, 2000);
  };

  const aaCopyBtnClass = `iui-micro-action-pill${
    aaCopyState === 'copied' ? ' is-copied' : aaCopyState === 'failed' ? ' is-danger' : ''
  }`;
  const aaCopyBtnText =
    aaCopyState === 'copied'
      ? '已复制 ✓'
      : aaCopyState === 'failed'
        ? '复制失败，请手动复制'
        : '复制群 AA 账单';

  if (!hasBudget) {
    return React.createElement(
      'div',
      { className: 'iui-dil-summary is-no-budget' },
      React.createElement(
        'div',
        { className: 'iui-dil-summary__grid is-no-budget' },
        React.createElement(
          'div',
          { className: 'iui-dil-summary__cell' },
          React.createElement('span', { className: 'iui-dil-summary__label' }, '方案合计'),
          React.createElement(
            'span',
            { className: 'iui-dil-summary__val' },
            `¥${animTotal.toFixed(2)}`,
          ),
        ),
        React.createElement(
          'div',
          { className: 'iui-dil-summary__cell' },
          React.createElement(
            'span',
            { className: 'iui-dil-summary__label' },
            people > 1 ? `人均分摊 (${people}人)` : '当前选配',
          ),
          React.createElement(
            'span',
            { className: 'iui-dil-summary__val is-meta' },
            people > 1
              ? `¥${perPerson.toFixed(2)}`
              : `${selectedQtyCount > 0 ? `${selectedQtyCount} 件现货` : '按需加减'} · 校内自提`,
          ),
        ),
      ),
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
                className: aaCopyBtnClass,
                onClick: handleCopyAaBill,
              },
              aaCopyBtnText,
            ),
          )
        : null,
    );
  }

  return React.createElement(
    'div',
    {
      className: `iui-dil-summary ${headroomTone}${isLiquidMoving ? ' is-flowing' : ''}${overBump ? ' is-bumping' : ''}`,
    },
    React.createElement(
      'div',
      { className: 'iui-dil-summary__grid' },
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement('span', { className: 'iui-dil-summary__label' }, '当前预算'),
        React.createElement(
          'span',
          { className: 'iui-dil-summary__val' },
          `¥${animBudget.toFixed(2)}`,
        ),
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
          `¥${animTotal.toFixed(2)}`,
        ),
      ),
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell is-right-aligned' },
        React.createElement(
          'span',
          { className: 'iui-dil-summary__label' },
          over ? `超出预算 (+${overPct}%)` : `剩余预算 (${remainPct}%)`,
        ),
        React.createElement(
          'span',
          {
            className: `iui-dil-summary__val ${
              over ? 'is-danger' : remainPct < 22 ? 'is-tight' : 'is-success'
            }`,
          },
          over
            ? `-¥${Math.abs(isLiquidMoving ? animRemain : remain).toFixed(2)}`
            : `¥${Math.max(0, isLiquidMoving ? animRemain : remain).toFixed(2)}`,
        ),
      ),
    ),
    React.createElement(
      'div',
      {
        className: `iui-dil-summary__track ${headroomTone}${isLiquidMoving ? ' is-flowing' : ''}`,
        'aria-hidden': 'true',
      },
      React.createElement('div', {
        className: 'iui-energy-spend',
        style: { width: `${spendSharePct.toFixed(2)}%` },
      }),
      !animOver && headroomSharePct > 0.2
        ? React.createElement(
            'div',
            {
              className: `iui-energy-headroom ${headroomTone}`,
              style: {
                left: `${spendSharePct.toFixed(2)}%`,
                width: `${headroomSharePct.toFixed(2)}%`,
              },
            },
            React.createElement('span', { className: 'iui-energy-sheen' }),
          )
        : null,
      animOver && spillSharePct > 0.2
        ? React.createElement('div', {
            className: 'iui-energy-spill',
            style: {
              left: `${spendSharePct.toFixed(2)}%`,
              width: `${spillSharePct.toFixed(2)}%`,
            },
          })
        : null,
      spendSharePct > 1.5 && spendSharePct < 98.5
        ? React.createElement('span', {
            className: `iui-energy-meniscus${animOver ? ' is-ceiling-gate' : ''}`,
            style: { left: `${spendSharePct.toFixed(2)}%` },
          })
        : null,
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
              className: aaCopyBtnClass,
              onClick: handleCopyAaBill,
            },
            aaCopyBtnText,
          ),
        )
      : null,
  );
}

export function CampusCaffeineSandboxView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusCaffeineSandboxSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField('sleepHour', props.sleepHour);
  const rawSleep = toNum(field.value, 24);
  const sleepHour = Math.max(21, Math.min(27, rawSleep));
  const sliderVal = sleepHour;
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

  // Keep X-axis window fixed (independent of sleepHour) so dragging only moves the vertical marker line
  const windowSpan = Math.max(9, Math.min(14, 28 - startHour));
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
  const sliderPct = Math.max(0, Math.min(100, ((sliderVal - 21) / (27 - 21)) * 100));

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
            style: { width: `${sliderPct.toFixed(2)}%` },
          }),
        ),
        React.createElement(
          'div',
          {
            className: 'iui-slider-thumb-visual is-neutral',
            style: {
              left: `calc(${sliderPct.toFixed(2)}% + ${((50 - sliderPct) * 0.2).toFixed(2)}px)`,
            },
            'aria-hidden': 'true',
          },
          React.createElement('span', { className: 'iui-slider-thumb-visual__core' }),
        ),
        React.createElement('input', {
          type: 'range',
          className: 'iui-slider-native is-custom-thumb',
          min: 21,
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

export function CampusPickupRouteBarView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusPickupRouteBarSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const authority = useContext(AuthorityContext);
  const cartTick = useCartBridgeTick(bridge);
  const authorityItemsBySku = useMemo(() => normalizeAuthorityItemsBySku(authority), [authority]);
  const hasAuthority = Object.keys(authorityItemsBySku).length > 0;
  const rawPropStores = Array.isArray(props.stores) ? props.stores : [];

  const activeStores = useMemo(() => {
    void cartTick;
    if (!hasAuthority) {
      return rawPropStores.filter((s) => s && toNum(s.itemCount, 0) > 0);
    }
    const propMetaByStore = new Map<string, { zone?: string; closingTime?: string }>();
    for (const ps of rawPropStores) {
      const sName = typeof ps?.storeName === 'string' ? ps.storeName.trim() : '';
      if (sName) {
        propMetaByStore.set(sName, { zone: ps.zone, closingTime: ps.closingTime });
      }
    }
    const activeItems = bridge?.getActiveItems?.() || [];
    const useLiveRows = Boolean(bridge?.hasReportedAuthoritativeRows?.()) || activeItems.length > 0;
    const skuQtyPairs: Array<[string, number]> = [];
    if (useLiveRows) {
      for (const it of activeItems) {
        if (it && it.skuId && toNum(it.qty, 0) > 0) {
          skuQtyPairs.push([it.skuId, Math.max(1, Math.trunc(toNum(it.qty, 1)))]);
        }
      }
    } else {
      const qtyMap =
        authority?.proposalQuantities && typeof authority.proposalQuantities === 'object'
          ? authority.proposalQuantities
          : {};
      const defaultIds =
        Array.isArray(authority?.defaultSkuIds) && authority.defaultSkuIds.length > 0
          ? authority.defaultSkuIds
          : Object.keys(authorityItemsBySku);
      for (const sid of defaultIds) {
        const q = Math.trunc(toNum(qtyMap[sid], 1));
        if (q > 0) skuQtyPairs.push([sid, q]);
      }
    }
    const grouped = new Map<
      string,
      { storeName: string; zone?: string; closingTime?: string; itemCount: number }
    >();
    for (const [sid, qty] of skuQtyPairs) {
      const authSku = authorityItemsBySku[sid];
      if (!authSku || authSku.available <= 0 || authSku.tradable === false) continue;
      const storeName = String(authSku.storeName || authSku.merchantName || '').trim();
      if (!storeName) continue;
      const propMeta = propMetaByStore.get(storeName);
      const zone =
        (typeof authSku.pickupZone === 'string' && authSku.pickupZone.trim()) ||
        propMeta?.zone ||
        undefined;
      const closingTime =
        (typeof authSku.closingTime === 'string' && authSku.closingTime.trim()) ||
        propMeta?.closingTime ||
        undefined;
      const existing = grouped.get(storeName);
      if (existing) {
        existing.itemCount += qty;
        if (!existing.zone && zone) existing.zone = zone;
        if (!existing.closingTime && closingTime) existing.closingTime = closingTime;
      } else {
        grouped.set(storeName, { storeName, zone, closingTime, itemCount: qty });
      }
    }
    if (grouped.size > 0) {
      return Array.from(grouped.values());
    }
    return rawPropStores.filter((s) => s && toNum(s.itemCount, 0) > 0);
  }, [hasAuthority, authorityItemsBySku, authority, bridge, rawPropStores, cartTick]);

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

const QtyStepper = defineComponent({
  name: 'QtyStepper',
  description:
    'Ultra-thin borderless 36x36 quantity stepper bound to $qty and synchronized with authoritative cart totals.',
  props: QtyStepperSchema,
  component: QtyStepperView,
});

const ProductThumb = defineComponent({
  name: 'ProductThumb',
  description:
    'Authoritative product thumbnail reading imageUrl strictly from locked snapshot; clicks open SKU detail.',
  props: ProductThumbSchema,
  component: ProductThumbView,
});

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

export const campusMicroToolComponents = [
  QtyStepper,
  ProductThumb,
  CampusBudgetSummary,
  CampusProductRow,
  CampusBudgetSlider,
  CampusCaffeineSandbox,
  CampusPickupRouteBar,
  LegacyStackCompat,
];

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
