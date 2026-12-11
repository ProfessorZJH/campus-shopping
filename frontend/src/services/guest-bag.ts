import { api } from './api.js';
import { store } from './store.js';

export const GUEST_BAG_STORAGE_KEY = 'campus_guest_bag_v1';

export interface GuestBagItem {
  skuId: string;
  productId: string;
  title: string;
  specKey: string;
  imageUrl: string;
  merchantId: string;
  merchantName: string;
  priceCent: number;
  available: number;
  quantity: number;
  sellable: boolean;
}

export interface GuestBagMergeSummary {
  attempted: number;
  mergedCount: number;
  mergedQty: number;
  failedItems: Array<{ skuId: string; title: string; reason: string }>;
  aborted?: boolean;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeGuestItem(raw: unknown): GuestBagItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const skuId = String(r.skuId || '').trim();
  if (!skuId) return null;
  const qty = Math.max(0, Math.floor(Number(r.quantity || 0)));
  if (qty <= 0) return null;
  const available = Math.max(0, Math.floor(Number(r.available ?? qty)));
  return {
    skuId,
    productId: String(r.productId || ''),
    title: String(r.title || '校园商品'),
    specKey: String(r.specKey || '标准装'),
    imageUrl: String(r.imageUrl || ''),
    merchantId: String(r.merchantId || 'unknown'),
    merchantName: String(r.merchantName || '校内自提门店'),
    priceCent: Math.max(0, Math.floor(Number(r.priceCent || 0))),
    available,
    quantity: available > 0 ? Math.min(qty, available) : qty,
    sellable: r.sellable !== false,
  };
}

export function readGuestBag(storage: Storage | null = getStorage()): GuestBagItem[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(GUEST_BAG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeGuestItem).filter((item): item is GuestBagItem => item !== null);
  } catch {
    return [];
  }
}

export function writeGuestBag(
  items: GuestBagItem[],
  storage: Storage | null = getStorage(),
): GuestBagItem[] {
  const clean = (Array.isArray(items) ? items : [])
    .map(normalizeGuestItem)
    .filter((item): item is GuestBagItem => item !== null);
  if (storage) {
    try {
      if (clean.length) {
        storage.setItem(GUEST_BAG_STORAGE_KEY, JSON.stringify(clean));
      } else {
        storage.removeItem(GUEST_BAG_STORAGE_KEY);
      }
    } catch {
      // ignore quota/private mode errors
    }
  }
  return clean;
}

export function clearGuestBag(storage: Storage | null = getStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(GUEST_BAG_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function countGuestBagQty(items: GuestBagItem[]): number {
  return (Array.isArray(items) ? items : []).reduce((n, item) => n + Number(item.quantity || 0), 0);
}

export function upsertGuestBagItem(
  item: Omit<GuestBagItem, 'quantity' | 'sellable'> & { sellable?: boolean },
  delta = 1,
  storage: Storage | null = getStorage(),
): { items: GuestBagItem[]; nextQuantity: number; capped: boolean } {
  const current = readGuestBag(storage);
  const idx = current.findIndex((entry) => entry.skuId === item.skuId);
  const maxAvail = Math.max(0, Math.floor(Number(item.available || 0)));
  let nextQuantity = 0;
  let capped = false;

  if (idx >= 0) {
    const existing = current[idx];
    const desired = Number(existing.quantity || 0) + Number(delta || 0);
    if (desired <= 0) {
      current.splice(idx, 1);
      nextQuantity = 0;
    } else {
      const cap = maxAvail > 0 ? maxAvail : Number(existing.available || desired);
      nextQuantity = Math.min(desired, cap);
      capped = desired > cap;
      current[idx] = {
        ...existing,
        ...item,
        available: cap,
        sellable: item.sellable !== false,
        quantity: nextQuantity,
      };
    }
  } else if (delta > 0 && maxAvail > 0) {
    nextQuantity = Math.min(Math.floor(delta), maxAvail);
    capped = delta > maxAvail;
    current.push({
      ...item,
      available: maxAvail,
      sellable: item.sellable !== false,
      quantity: nextQuantity,
    });
  }

  const saved = writeGuestBag(current, storage);
  return { items: saved, nextQuantity, capped };
}

export function setGuestBagItemQuantity(
  skuId: string,
  nextQty: number,
  storage: Storage | null = getStorage(),
): GuestBagItem[] {
  const current = readGuestBag(storage);
  const idx = current.findIndex((entry) => entry.skuId === skuId);
  if (idx < 0) return current;
  if (nextQty <= 0) {
    current.splice(idx, 1);
  } else {
    const cap = Math.max(1, Number(current[idx].available || nextQty));
    current[idx] = { ...current[idx], quantity: Math.min(Math.floor(nextQty), cap) };
  }
  return writeGuestBag(current, storage);
}

/** 登录后将未登录本地暂存购物袋安全合并到服务端真实购物车，由后端实时复验库存与价格。 */
export async function mergeGuestBagIntoServerCart(deps?: {
  apiClient?: typeof api;
  storage?: Storage | null;
  storeRef?: {
    identityVersion?: number;
    user?: { userId?: string; id?: string; username?: string } | null;
    cartCount?: number;
  };
}): Promise<GuestBagMergeSummary> {
  const storage = deps?.storage !== undefined ? deps.storage : getStorage();
  const apiClient = deps?.apiClient || api;
  const storeRef = deps?.storeRef || store;

  const pending = readGuestBag(storage);
  if (!pending.length) {
    return { attempted: 0, mergedCount: 0, mergedQty: 0, failedItems: [] };
  }

  const startIdentity = Number(storeRef.identityVersion || 0);
  const startActor = storeRef.user?.userId || storeRef.user?.id || storeRef.user?.username || '';
  if (!startActor) {
    return {
      attempted: pending.length,
      mergedCount: 0,
      mergedQty: 0,
      failedItems: [],
      aborted: true,
    };
  }

  const sameIdentity = () => {
    const nowActor = storeRef.user?.userId || storeRef.user?.id || storeRef.user?.username || '';
    return Number(storeRef.identityVersion || 0) === startIdentity && nowActor === startActor;
  };

  let mergedCount = 0;
  let mergedQty = 0;
  const failedItems: Array<{ skuId: string; title: string; reason: string }> = [];
  const remaining: GuestBagItem[] = [];

  for (const item of pending) {
    if (!sameIdentity()) {
      return {
        attempted: pending.length,
        mergedCount,
        mergedQty,
        failedItems,
        aborted: true,
      };
    }
    try {
      await apiClient('/cart', {
        method: 'POST',
        body: { skuId: item.skuId, quantity: item.quantity },
      });
      mergedCount += 1;
      mergedQty += item.quantity;
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      if (e?.status === 401 || !sameIdentity()) {
        return {
          attempted: pending.length,
          mergedCount,
          mergedQty,
          failedItems,
          aborted: true,
        };
      }
      failedItems.push({
        skuId: item.skuId,
        title: item.title,
        reason: e?.message || '商品已下架或库存不足',
      });
    }
  }

  // 成功或明确服务端拒绝（下架/库存不足）后清理本地暂存，避免下次登录重复写入
  writeGuestBag(remaining, storage);

  if (sameIdentity()) {
    try {
      const serverCart = (await apiClient('/cart')) as Array<{ quantity?: number }> | null;
      if (sameIdentity() && Array.isArray(serverCart)) {
        storeRef.cartCount = serverCart.reduce((n, row) => n + Number(row.quantity || 0), 0);
      }
    } catch {
      // ignore refresh hiccup; Cart/Bag component will re-sync
    }
  }

  return {
    attempted: pending.length,
    mergedCount,
    mergedQty,
    failedItems,
  };
}
