/**
 * 跨标签页收藏状态一致性同步（CR-10 / Phase 4B）：
 * - 使用 BroadcastChannel 在同源标签页间实时广播收藏增删与全量刷新。
 * - 严格按 actorId 隔离，切换账号或退出登录时绝不跨用户污染收藏状态。
 */

export const FAVORITES_BROADCAST_CHANNEL = 'campus-shopping:favorites';

export type FavoritesBroadcastMessage =
  | { type: 'FAVORITE_TOGGLED'; actorId: string; productId: string; favorited: boolean }
  | { type: 'FAVORITES_REPLACED'; actorId: string; ids: string[] }
  | { type: 'FAVORITES_CLEARED'; actorId: string };

export interface BroadcastChannelLike {
  postMessage: (message: unknown) => void;
  addEventListener?: (type: 'message', listener: (event: MessageEvent<unknown>) => void) => void;
  removeEventListener?: (type: 'message', listener: (event: MessageEvent<unknown>) => void) => void;
  onmessage?:
    | ((this: BroadcastChannel, ev: MessageEvent<unknown>) => unknown)
    | ((event: { data: unknown }) => void)
    | null;
  close?: () => void;
}

export interface FavoritesSyncOptions {
  getActorId: () => string;
  onToggle: (productId: string, favorited: boolean) => void;
  onReplace: (ids: string[]) => void;
  onClear: () => void;
  channelFactory?: (name: string) => BroadcastChannelLike | null;
}

export interface FavoritesSyncController {
  broadcastToggle: (actorId: string, productId: string, favorited: boolean) => void;
  broadcastReplace: (actorId: string, ids: string[]) => void;
  broadcastClear: (actorId: string) => void;
  close: () => void;
}

function defaultChannelFactory(name: string): BroadcastChannelLike | null {
  if (typeof globalThis.BroadcastChannel !== 'function') return null;
  try {
    const channel = new globalThis.BroadcastChannel(name);
    // Node.js 环境中解除事件循环引用，避免单测进程因常驻 BroadcastChannel 无法退出。
    const maybeUnref = (channel as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') {
      maybeUnref.call(channel);
    }
    return channel as unknown as BroadcastChannelLike;
  } catch {
    return null;
  }
}

export function createFavoritesSync(options: FavoritesSyncOptions): FavoritesSyncController {
  const factory = options.channelFactory ?? defaultChannelFactory;
  const channel = factory(FAVORITES_BROADCAST_CHANNEL);

  function handleMessage(event: { data: unknown }): void {
    const msg = event?.data as Partial<FavoritesBroadcastMessage> | null;
    if (!msg || typeof msg !== 'object' || typeof msg.actorId !== 'string' || !msg.actorId) return;
    const currentActor = options.getActorId();
    if (!currentActor || msg.actorId !== currentActor) return;
    if (
      msg.type === 'FAVORITE_TOGGLED' &&
      typeof msg.productId === 'string' &&
      typeof msg.favorited === 'boolean'
    ) {
      options.onToggle(msg.productId, msg.favorited);
    } else if (msg.type === 'FAVORITES_REPLACED' && Array.isArray(msg.ids)) {
      options.onReplace(
        msg.ids.filter((id): id is string => typeof id === 'string' && Boolean(id)),
      );
    } else if (msg.type === 'FAVORITES_CLEARED') {
      options.onClear();
    }
  }

  if (channel) {
    if (typeof channel.addEventListener === 'function') {
      channel.addEventListener('message', handleMessage);
    } else {
      channel.onmessage = handleMessage;
    }
  }

  function safePost(payload: FavoritesBroadcastMessage): void {
    if (!channel || !payload.actorId) return;
    try {
      channel.postMessage(payload);
    } catch {
      // 忽略已关闭频道或受限上下文异常
    }
  }

  return {
    broadcastToggle(actorId: string, productId: string, favorited: boolean): void {
      if (!actorId || !productId) return;
      safePost({ type: 'FAVORITE_TOGGLED', actorId, productId, favorited });
    },
    broadcastReplace(actorId: string, ids: string[]): void {
      if (!actorId) return;
      safePost({ type: 'FAVORITES_REPLACED', actorId, ids: [...new Set(ids)] });
    },
    broadcastClear(actorId: string): void {
      if (!actorId) return;
      safePost({ type: 'FAVORITES_CLEARED', actorId });
    },
    close(): void {
      if (!channel) return;
      try {
        if (typeof channel.removeEventListener === 'function') {
          channel.removeEventListener('message', handleMessage);
        } else {
          channel.onmessage = null;
        }
        channel.close?.();
      } catch {
        // ignore
      }
    },
  };
}
