import { computed, onUnmounted, shallowRef, watch, type ComputedRef, type ShallowRef } from 'vue';
import { isAllowedAction, isSafeUrl } from '../security';
import type { GenUiAction, GenUiActionType, GenUiSurfaceStore } from '../types';

export const FALLBACK_IMAGE_URL = './images/product-placeholder.svg';

export interface SelectOption {
  label: string;
  value: string;
  description?: string;
}

export interface HydratedSkuData {
  skuId: string;
  productId: string;
  merchantId: string;
  merchantName: string;
  title: string;
  specKey: string;
  priceCent?: number;
  available?: number;
  imageUrl: string;
  attributes: Record<string, unknown>;
  hydrated: boolean;
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

export function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function asBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function formatCent(cent: unknown, fallback = '核验中…'): string {
  const num = asNumber(cent);
  if (num === undefined || num < 0) return fallback;
  return '¥' + (num / 100).toFixed(2).replace(/\.00$/, '');
}

export function resolveSafeImageUrl(raw: unknown): string {
  return typeof raw === 'string' && isSafeUrl(raw) ? raw.trim() : FALLBACK_IMAGE_URL;
}

export function resolveSkuKey(skuRef: unknown, skuId?: unknown): string {
  const raw = asString(skuRef).trim() || asString(skuId).trim();
  if (!raw) return '';
  return raw.startsWith('sku:') ? raw : `sku:${raw}`;
}

export function extractSkuIdFromRef(skuRef: unknown, skuId?: unknown): string {
  const direct = asString(skuId).trim();
  if (direct) return direct;
  const refStr = asString(skuRef).trim();
  return refStr.startsWith('sku:') ? refStr.slice(4) : refStr;
}

export function parseHydratedSku(raw: unknown, fallbackSkuId = ''): HydratedSkuData {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      skuId: fallbackSkuId,
      productId: '',
      merchantId: '',
      merchantName: '',
      title: '核验中…',
      specKey: '',
      priceCent: undefined,
      available: undefined,
      imageUrl: FALLBACK_IMAGE_URL,
      attributes: {},
      hydrated: false,
    };
  }
  const title = asString(rec.title).trim();
  const priceCent = asNumber(rec.priceCent);
  const available = asNumber(rec.available);
  return {
    skuId: asString(rec.skuId, fallbackSkuId),
    productId: asString(rec.productId),
    merchantId: asString(rec.merchantId),
    merchantName: asString(rec.merchantName),
    title: title || '核验中…',
    specKey: asString(rec.specKey),
    priceCent,
    available,
    imageUrl: resolveSafeImageUrl(rec.imageUrl),
    attributes: asRecord(rec.attributes) ?? {},
    hydrated: Boolean(title || priceCent !== undefined || available !== undefined),
  };
}

export function normalizeOptions(raw: unknown): SelectOption[] {
  return asArray(raw)
    .map((item): SelectOption | null => {
      if (typeof item === 'string' || typeof item === 'number') {
        const text = String(item);
        return { label: text, value: text };
      }
      const rec = asRecord(item);
      if (!rec) return null;
      const value = asString(rec.value ?? rec.id ?? rec.label ?? rec.title);
      const label = asString(rec.label ?? rec.title ?? rec.value, value);
      if (!value && !label) return null;
      const description = asString(rec.description ?? rec.hint);
      return {
        label: label || value,
        value: value || label,
        description: description || undefined,
      };
    })
    .filter((entry): entry is SelectOption => entry !== null);
}

export function toneModifier(tone: unknown): string {
  const t = asString(tone).toLowerCase();
  if (
    t === 'muted' ||
    t === 'secondary' ||
    t === 'brand' ||
    t === 'success' ||
    t === 'warning' ||
    t === 'danger'
  ) {
    return `is-tone-${t}`;
  }
  return 'is-tone-default';
}

export function gapModifier(gap: unknown, fallback = 'md'): string {
  const g = asString(gap, fallback).toLowerCase();
  if (g === 'none' || g === 'xs' || g === 'sm' || g === 'md' || g === 'lg') {
    return `is-gap-${g}`;
  }
  return `is-gap-${fallback}`;
}

export function buildActionPayload(
  type: unknown,
  nodeId: string,
  extra?: Partial<Omit<GenUiAction, 'type' | 'nodeId'>>,
): GenUiAction | null {
  if (!isAllowedAction(type)) return null;
  const action: GenUiAction = {
    type: type as GenUiActionType,
    nodeId,
  };
  if (extra?.skuId) action.skuId = extra.skuId;
  if (extra?.productId) action.productId = extra.productId;
  if (extra?.payload) action.payload = extra.payload;
  return action;
}

export function useDataRef(store: GenUiSurfaceStore, getKey: () => string): ComputedRef<unknown> {
  let activeKey = getKey();
  const tickHolder = shallowRef<{ key: string; source: ShallowRef<number> | null }>({
    key: activeKey,
    source: activeKey ? store.subscribeData(activeKey) : null,
  });

  watch(getKey, (nextKey) => {
    if (nextKey === activeKey) return;
    if (activeKey) store.unsubscribeData(activeKey);
    activeKey = nextKey;
    tickHolder.value = {
      key: nextKey,
      source: nextKey ? store.subscribeData(nextKey) : null,
    };
  });

  onUnmounted(() => {
    if (activeKey) store.unsubscribeData(activeKey);
  });

  return computed(() => {
    const holder = tickHolder.value;
    if (!holder.key) return undefined;
    if (holder.source) void holder.source.value;
    return store.getData(holder.key);
  });
}

export function useDataMap(
  store: GenUiSurfaceStore,
  getKeys: () => readonly string[],
): ComputedRef<Record<string, unknown>> {
  const subs = new Map<string, ShallowRef<number>>();
  const version = shallowRef(0);

  function syncKeys(keys: readonly string[]) {
    const target = new Set(keys.filter((k) => k.length > 0));
    let changed = false;
    for (const existing of [...subs.keys()]) {
      if (!target.has(existing)) {
        store.unsubscribeData(existing);
        subs.delete(existing);
        changed = true;
      }
    }
    for (const key of target) {
      if (!subs.has(key)) {
        subs.set(key, store.subscribeData(key));
        changed = true;
      }
    }
    if (changed) version.value += 1;
  }

  syncKeys(getKeys());

  watch(
    () => getKeys().join('\0'),
    () => syncKeys(getKeys()),
  );

  onUnmounted(() => {
    for (const key of subs.keys()) store.unsubscribeData(key);
    subs.clear();
  });

  return computed(() => {
    void version.value;
    const out: Record<string, unknown> = {};
    for (const [key, tick] of subs.entries()) {
      void tick.value;
      const val = store.getData(key);
      if (val !== undefined) out[key] = val;
    }
    return out;
  });
}
