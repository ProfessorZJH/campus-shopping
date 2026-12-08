/**
 * 共享基础设施层统一出口（Phase 4B 目录收敛）：
 * 单连接实时中心、跨标签页收藏同步、全局会话存储与离线自提缓存。
 */
export {
  createRealtimeHub,
  realtimeHub,
  type RealtimeHub,
  type RealtimeHubOptions,
  type RealtimeHubSubscribeOptions,
  type RealtimeHubSubscription,
  type RealtimeSignalPayload,
} from '../services/realtime-hub';
export {
  FAVORITES_BROADCAST_CHANNEL,
  createFavoritesSync,
  type BroadcastChannelLike,
  type FavoritesBroadcastMessage,
  type FavoritesSyncController,
  type FavoritesSyncOptions,
} from '../services/favorites-store';
export {
  store,
  preview,
  money,
  skuOf,
  available,
  shopName,
  notify,
  go,
  replaceSession,
  setFavoriteIds,
  updateFavoriteId,
  switchMerchantContext,
} from '../services/store.js';
