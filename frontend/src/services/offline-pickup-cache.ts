import {
  PICKUP_CACHE_KEY_PREFIX,
  clearAllPickupCache as rawClearAllPickupCache,
  clearUserPickupCache as rawClearUserPickupCache,
  pickupCacheStorageKey,
  resolvePickupStorage,
} from './offline-pickup-cache-keys.js';

export { PICKUP_CACHE_KEY_PREFIX };

export const PICKUP_CACHE_TTL_MS = 30 * 60 * 1000;
export const PICKUP_CACHE_MAX_ENTRIES = 20;
const PICKUP_CACHE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const OFFLINE_PICKUP_WARNING =
  '当前网络不可用，以下为离线缓存自提快照，最终核销以门店实时状态为准';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

/**
 * 校园弱网离线自提展示快照（严格只保留非敏感展示字段）。
 * 严禁缓存会话凭据、CSRF Token、密码或动态核销密钥（token / qrPayload / pinCode）。
 */
export interface OfflinePickupSnapshot {
  orderId: string;
  pickupStoreName: string;
  pickupLocation: string;
  pickupCode: string;
  status: string;
  expiresAt: string | null;
  cachedAt: number;
}

export interface OfflinePickupSnapshotInput {
  orderId: string;
  pickupStoreName?: string | null;
  pickupLocation?: string | null;
  pickupCode?: string | null;
  status?: string | null;
  expiresAt?: string | null;
  cachedAt?: number;
}

export interface OrderLikeForPickupCache {
  orderId?: string | null;
  merchantId?: string | null;
  merchantName?: string | null;
  status?: string | null;
  pickupStoreName?: string | null;
  pickupLocation?: string | null;
  pickup?: {
    status?: string | null;
    pickupCode?: string | null;
    expiresAt?: string | null;
  } | null;
  afterSale?: {
    status?: string | null;
  } | null;
}

export interface PickupCacheOptions {
  storage?: StorageLike | null;
  now?: number;
  ttlMs?: number;
  maxEntries?: number;
  resolveStoreName?: (order: OrderLikeForPickupCache) => string;
}

function currentTimestamp(options?: PickupCacheOptions): number {
  return typeof options?.now === 'number' && Number.isFinite(options.now)
    ? options.now
    : Date.now();
}

function effectiveTtl(options?: PickupCacheOptions): number {
  return typeof options?.ttlMs === 'number' && options.ttlMs > 0
    ? options.ttlMs
    : PICKUP_CACHE_TTL_MS;
}

function effectiveMaxEntries(options?: PickupCacheOptions): number {
  return typeof options?.maxEntries === 'number' && options.maxEntries >= 1
    ? Math.floor(options.maxEntries)
    : PICKUP_CACHE_MAX_ENTRIES;
}

function sanitizeStoredEntry(raw: unknown): OfflinePickupSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const orderId = typeof candidate.orderId === 'string' ? candidate.orderId.trim() : '';
  const cachedAt = typeof candidate.cachedAt === 'number' ? candidate.cachedAt : NaN;
  if (!orderId || !Number.isFinite(cachedAt)) return null;
  const rawExpires =
    typeof candidate.expiresAt === 'string' && candidate.expiresAt.trim()
      ? candidate.expiresAt.trim()
      : null;
  return {
    orderId,
    pickupStoreName:
      typeof candidate.pickupStoreName === 'string' ? candidate.pickupStoreName.trim() : '',
    pickupLocation:
      typeof candidate.pickupLocation === 'string' ? candidate.pickupLocation.trim() : '',
    pickupCode: typeof candidate.pickupCode === 'string' ? candidate.pickupCode.trim() : '',
    status: typeof candidate.status === 'string' ? candidate.status.trim() : 'READY',
    expiresAt: rawExpires,
    cachedAt,
  };
}

export function isPickupSnapshotExpired(
  entry: OfflinePickupSnapshot,
  now: number,
  ttlMs: number = PICKUP_CACHE_TTL_MS,
): boolean {
  if (
    !Number.isFinite(entry.cachedAt) ||
    now - entry.cachedAt >= ttlMs ||
    entry.cachedAt - now > PICKUP_CACHE_MAX_FUTURE_SKEW_MS
  ) {
    return true;
  }
  if (entry.expiresAt) {
    const expiresMs = Date.parse(entry.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= now) {
      return true;
    }
  }
  return false;
}

function readRawEntries(
  userId: string,
  options?: PickupCacheOptions,
): {
  key: string;
  storage: StorageLike | null;
  entries: OfflinePickupSnapshot[];
  mutated: boolean;
} {
  const key = pickupCacheStorageKey(userId);
  const storage = resolvePickupStorage(options?.storage) as StorageLike | null;
  if (!key || !storage) {
    return { key: '', storage: null, entries: [], mutated: false };
  }
  let rawText: string | null = null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return { key, storage, entries: [], mutated: false };
  }
  if (!rawText) {
    return { key, storage, entries: [], mutated: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // 忽略只读存储移除异常
    }
    return { key, storage, entries: [], mutated: false };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null;
  if (!list) {
    try {
      storage.removeItem(key);
    } catch {
      // 忽略异常
    }
    return { key, storage, entries: [], mutated: false };
  }
  const now = currentTimestamp(options);
  const ttlMs = effectiveTtl(options);
  const maxEntries = effectiveMaxEntries(options);
  const seen = new Set<string>();
  const valid: OfflinePickupSnapshot[] = [];
  let mutated = !Array.isArray(parsed);

  for (const item of list) {
    const clean = sanitizeStoredEntry(item);
    if (!clean) {
      mutated = true;
      continue;
    }
    if (isPickupSnapshotExpired(clean, now, ttlMs) || seen.has(clean.orderId)) {
      mutated = true;
      continue;
    }
    seen.add(clean.orderId);
    valid.push(clean);
  }
  if (valid.length > maxEntries) {
    valid.length = maxEntries;
    mutated = true;
  }
  return { key, storage, entries: valid, mutated };
}

function writeEntries(
  key: string,
  storage: StorageLike | null,
  entries: OfflinePickupSnapshot[],
): boolean {
  if (!key || !storage) return false;
  try {
    if (!entries.length) {
      storage.removeItem(key);
      return true;
    }
    // 写入前再次按白名单投影，确保任何动态凭据不可能落盘。
    const payload = entries.map((entry) => ({
      orderId: entry.orderId,
      pickupStoreName: entry.pickupStoreName,
      pickupLocation: entry.pickupLocation,
      pickupCode: entry.pickupCode,
      status: entry.status,
      expiresAt: entry.expiresAt,
      cachedAt: entry.cachedAt,
    }));
    storage.setItem(key, JSON.stringify(payload));
    return true;
  } catch {
    // 配额满或隐私限制下静默降级，不影响主交易流程。
    return false;
  }
}

export function upsertPickupSnapshot(
  userId: string,
  input: OfflinePickupSnapshotInput,
  options?: PickupCacheOptions,
): OfflinePickupSnapshot | null {
  const orderId = String(input?.orderId ?? '').trim();
  if (!orderId) return null;
  const now = currentTimestamp(options);
  const ttlMs = effectiveTtl(options);
  const maxEntries = effectiveMaxEntries(options);
  const { key, storage, entries } = readRawEntries(userId, options);
  if (!key || !storage) return null;

  const snapshot: OfflinePickupSnapshot = {
    orderId,
    pickupStoreName: String(input.pickupStoreName ?? '').trim(),
    pickupLocation: String(input.pickupLocation ?? '').trim(),
    pickupCode: String(input.pickupCode ?? '').trim(),
    status: String(input.status ?? 'READY').trim() || 'READY',
    expiresAt:
      typeof input.expiresAt === 'string' && input.expiresAt.trim() ? input.expiresAt.trim() : null,
    cachedAt:
      typeof input.cachedAt === 'number' && Number.isFinite(input.cachedAt) ? input.cachedAt : now,
  };

  if (isPickupSnapshotExpired(snapshot, now, ttlMs)) {
    const remaining = entries.filter((item) => item.orderId !== orderId);
    writeEntries(key, storage, remaining);
    return null;
  }

  const next = [snapshot, ...entries.filter((item) => item.orderId !== orderId)].slice(
    0,
    maxEntries,
  );
  return writeEntries(key, storage, next) ? { ...snapshot } : null;
}

export function removePickupSnapshot(
  userId: string,
  orderId: string,
  options?: PickupCacheOptions,
): void {
  const normalizedOrderId = String(orderId ?? '').trim();
  if (!normalizedOrderId) return;
  const { key, storage, entries } = readRawEntries(userId, options);
  if (!key || !storage) return;
  const filtered = entries.filter((item) => item.orderId !== normalizedOrderId);
  if (filtered.length !== entries.length) {
    writeEntries(key, storage, filtered);
  }
}

export function getPickupSnapshot(
  userId: string,
  orderId: string,
  options?: PickupCacheOptions,
): OfflinePickupSnapshot | null {
  const normalizedOrderId = String(orderId ?? '').trim();
  if (!normalizedOrderId) return null;
  const { key, storage, entries, mutated } = readRawEntries(userId, options);
  if (!key || !storage) return null;
  const index = entries.findIndex((item) => item.orderId === normalizedOrderId);
  if (index < 0) {
    if (mutated) writeEntries(key, storage, entries);
    return null;
  }
  const hit = entries[index];
  if (index > 0 || mutated) {
    const reordered = [hit, ...entries.slice(0, index), ...entries.slice(index + 1)];
    writeEntries(key, storage, reordered);
  }
  return { ...hit };
}

export function listPickupSnapshots(
  userId: string,
  options?: PickupCacheOptions,
): OfflinePickupSnapshot[] {
  const { key, storage, entries, mutated } = readRawEntries(userId, options);
  if (mutated && key && storage) {
    writeEntries(key, storage, entries);
  }
  return entries.map((item) => ({ ...item }));
}

export function syncOrdersPickupCache(
  userId: string,
  orders: OrderLikeForPickupCache[],
  options?: PickupCacheOptions,
): void {
  const normalizedUser = String(userId ?? '').trim();
  if (!normalizedUser || !Array.isArray(orders) || !orders.length) return;
  const now = currentTimestamp(options);
  const ttlMs = effectiveTtl(options);
  const maxEntries = effectiveMaxEntries(options);
  const { key, storage, entries } = readRawEntries(normalizedUser, options);
  if (!key || !storage) return;

  let current = [...entries];
  for (const order of orders) {
    const orderId = String(order?.orderId ?? '').trim();
    if (!orderId) continue;
    const orderStatus = String(order?.status ?? '').trim();
    const pickupStatus = String(order?.pickup?.status ?? '').trim();
    const afterSaleStatus = String(order?.afterSale?.status ?? '').trim();
    const refundBlocking = ['REQUESTED', 'DISPUTED', 'APPROVED'].includes(afterSaleStatus);
    const closedOrder =
      orderStatus !== 'PAID' ||
      refundBlocking ||
      ['CONSUMED', 'VERIFIED', 'COMPLETED', 'CANCELED'].includes(pickupStatus);

    if (closedOrder) {
      current = current.filter((item) => item.orderId !== orderId);
      continue;
    }

    const pickupCode = String(order?.pickup?.pickupCode ?? '').trim();
    if (pickupStatus !== 'READY' && !pickupCode) continue;

    const storeName =
      String(order?.pickupStoreName ?? '').trim() ||
      (options?.resolveStoreName ? String(options.resolveStoreName(order) ?? '').trim() : '') ||
      String(order?.merchantName ?? '').trim() ||
      '校内自提门店';

    const snapshot: OfflinePickupSnapshot = {
      orderId,
      pickupStoreName: storeName,
      pickupLocation: String(order?.pickupLocation ?? '').trim(),
      pickupCode,
      status: pickupStatus || 'READY',
      expiresAt:
        typeof order?.pickup?.expiresAt === 'string' && order.pickup.expiresAt.trim()
          ? order.pickup.expiresAt.trim()
          : null,
      cachedAt: now,
    };

    if (!isPickupSnapshotExpired(snapshot, now, ttlMs)) {
      current = [snapshot, ...current.filter((item) => item.orderId !== orderId)];
    } else {
      current = current.filter((item) => item.orderId !== orderId);
    }
  }

  writeEntries(key, storage, current.slice(0, maxEntries));
}

export function clearUserPickupCache(userId: string, options?: PickupCacheOptions): void {
  rawClearUserPickupCache(userId, options);
}

export function clearAllPickupCache(options?: PickupCacheOptions): void {
  rawClearAllPickupCache(options);
}
