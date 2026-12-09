import { api } from './api.js';
import { store } from './store.js';

export interface ReorderOrderItem {
  skuId?: string;
  title?: string;
  specKey?: string;
  unitPriceCent?: number;
  quantity?: number;
}

export interface ReorderSuccessItem {
  skuId: string;
  title: string;
  specKey: string;
  quantity: number;
  priceChanged: boolean;
  oldPriceCent: number;
  currentPriceCent: number;
}

export interface ReorderFailedItem {
  skuId: string;
  title: string;
  specKey: string;
  reason: string;
}

export interface ReorderOutcome {
  added: ReorderSuccessItem[];
  failed: ReorderFailedItem[];
  totalAddedQty: number;
  summaryMessage: string;
}

export function buildReorderSummary(
  added: ReorderSuccessItem[],
  failed: ReorderFailedItem[],
): string {
  const addedQty = added.reduce((sum, item) => sum + item.quantity, 0);
  const changedCount = added.filter((item) => item.priceChanged).length;
  if (added.length > 0 && failed.length === 0) {
    return changedCount > 0
      ? `已将 ${addedQty} 件商品加入购物车（其中 ${changedCount} 件当前售价已更新，请核对后下单）`
      : `已将 ${addedQty} 件商品加入购物车，正在前往核对结算`;
  }
  if (added.length > 0 && failed.length > 0) {
    const failedNames = failed
      .slice(0, 2)
      .map((f) => `${f.title}（${f.reason}）`)
      .join('、');
    const suffix = failed.length > 2 ? ` 等 ${failed.length} 种` : '';
    return `已加购 ${addedQty} 件现货；暂不可购：${failedNames}${suffix}`;
  }
  if (failed.length > 0) {
    const first = failed[0];
    return `暂无法复购：${first.title}（${first.reason}）`;
  }
  return '该订单没有可复购的商品明细';
}

/**
 * 订单一键复购：逐项通过服务端 POST /api/v1/cart 实库加购，绝不跳过 MySQL 实时库存与上架状态复验。
 * 加购完成后拉取最新购物车同步数量与当前实时售价变化。
 */
export async function executeOrderReorder(
  items: ReorderOrderItem[] | null | undefined,
  deps?: {
    request?: typeof api;
    onCartCount?: (count: number) => void;
    getIdentity?: () => string | number;
  },
): Promise<ReorderOutcome> {
  const req = deps?.request || api;
  const getIdentity =
    deps?.getIdentity ||
    (() => `${store.identityVersion}:${(store.user as { userId?: string } | null)?.userId || ''}`);
  const startIdentity = getIdentity();
  const stillSameIdentity = () => getIdentity() === startIdentity;
  const list = Array.isArray(items) ? items : [];
  const added: ReorderSuccessItem[] = [];
  const failed: ReorderFailedItem[] = [];

  for (const raw of list) {
    // 批量复购过程中若用户退出或切换账号，必须立即停止，禁止将剩余商品写入新账号购物车。
    if (!stillSameIdentity()) break;
    const skuId = String(raw?.skuId || '').trim();
    const title = String(raw?.title || '商品').trim();
    const specKey = String(raw?.specKey || '标准装').trim();
    const qty = Math.max(1, Math.min(99, Math.trunc(Number(raw?.quantity) || 1)));
    const oldPrice = Math.max(0, Math.trunc(Number(raw?.unitPriceCent) || 0));
    if (!skuId) {
      failed.push({ skuId: '', title, specKey, reason: '规格标识缺失' });
      continue;
    }
    try {
      await req('/cart', {
        method: 'POST',
        body: { skuId, quantity: qty },
      });
      if (!stillSameIdentity()) break;
      added.push({
        skuId,
        title,
        specKey,
        quantity: qty,
        priceChanged: false,
        oldPriceCent: oldPrice,
        currentPriceCent: oldPrice,
      });
    } catch (err: unknown) {
      if (!stillSameIdentity()) break;
      const e = err as { message?: string };
      failed.push({
        skuId,
        title,
        specKey,
        reason: e?.message || '库存不足或已下架',
      });
    }
  }

  if (added.length > 0 && stillSameIdentity()) {
    try {
      const latestCart = (await req('/cart')) as Array<{
        skuId?: string;
        quantity?: number;
        priceCent?: number;
      }> | null;
      if (!stillSameIdentity()) {
        return {
          added: [],
          failed: [],
          totalAddedQty: 0,
          summaryMessage: '',
        };
      }
      if (Array.isArray(latestCart)) {
        const nextCount = latestCart.reduce(
          (sum, row) => sum + Math.max(0, Number(row?.quantity || 0)),
          0,
        );
        if (deps?.onCartCount) {
          deps.onCartCount(nextCount);
        } else {
          store.cartCount = nextCount;
        }
        const bySku = new Map(latestCart.map((row) => [String(row?.skuId || ''), row]));
        for (const item of added) {
          const live = bySku.get(item.skuId);
          if (live && Number.isFinite(Number(live.priceCent))) {
            item.currentPriceCent = Math.trunc(Number(live.priceCent));
            item.priceChanged =
              item.oldPriceCent > 0 && item.currentPriceCent !== item.oldPriceCent;
          }
        }
      }
    } catch {
      // 购物车刷新失败不影响已落库加购结果，由目标页重新加载。
    }
  }

  const totalAddedQty = added.reduce((sum, item) => sum + item.quantity, 0);
  return {
    added,
    failed,
    totalAddedQty,
    summaryMessage: buildReorderSummary(added, failed),
  };
}
