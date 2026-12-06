export const PICKUP_CACHE_KEY_PREFIX = 'campus_offline_pickup_v1:';

export function resolvePickupStorage(customStorage) {
  if (customStorage !== undefined) return customStorage;
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

export function pickupCacheStorageKey(userId) {
  const normalized = String(userId ?? '').trim();
  return normalized ? PICKUP_CACHE_KEY_PREFIX + encodeURIComponent(normalized) : '';
}

export function clearUserPickupCache(userId, options = {}) {
  const key = pickupCacheStorageKey(userId);
  const storage = resolvePickupStorage(options?.storage);
  if (!key || !storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // 浏览器隐私模式或受限存储下静默忽略，不阻塞会话切换。
  }
}

export function clearAllPickupCache(options = {}) {
  const storage = resolvePickupStorage(options?.storage);
  if (!storage) return;
  try {
    const keysToDelete = [];
    if (typeof storage.length === 'number' && typeof storage.key === 'function') {
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (typeof key === 'string' && key.startsWith(PICKUP_CACHE_KEY_PREFIX)) {
          keysToDelete.push(key);
        }
      }
    } else {
      for (const key of Object.keys(storage)) {
        if (key.startsWith(PICKUP_CACHE_KEY_PREFIX)) {
          keysToDelete.push(key);
        }
      }
    }
    for (const key of keysToDelete) {
      storage.removeItem(key);
    }
  } catch {
    // 存储异常不阻塞退出登录链路。
  }
}
