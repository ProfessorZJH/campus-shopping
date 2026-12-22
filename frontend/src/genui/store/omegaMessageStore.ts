import { computed, ref, triggerRef } from 'vue';
import type { ExtractedSlotSeed } from '../protocol/openuiParser';
import { ALLOWED_OMEGA_ACTIONS, isAllowedUrl } from '../security/guardrails';

/**
 * 权威商品快照（严格来源于 Java/MySQL 实时报价与库存，前端绝不信任 LLM 数值）。
 */
export interface OmegaAuthoritativeItem {
  skuId: string;
  productId: string;
  merchantId: string;
  merchantName: string;
  storeName: string;
  title: string;
  specKey: string;
  categoryCode: string;
  categoryName: string;
  imageUrl: string;
  priceCent: number;
  available: number;
  quoteVersion: number;
  tradable: boolean;
  attributes: Record<string, string>;
}

export interface OmegaAuthoritativeCitation {
  documentId: string;
  title: string;
  snippet: string;
}

export interface OmegaAuthorityPayload {
  itemsBySku: Record<string, OmegaAuthoritativeItem>;
  citationsByDocId: Record<string, OmegaAuthoritativeCitation>;
  defaultSkuIds: string[];
  budgetMaxCent: number | null;
  proposalId: string | null;
  proposalStatus: string;
  expiresAt: string | null;
  commitReady: boolean;
  verificationStage: string;
  sameStoreUnavailable: boolean;
}

export interface OmegaSlotState {
  slotId: string;
  originalSkuId: string;
  currentSkuId: string;
  quantity: number;
  selected: boolean;
  locked: boolean;
  reason: string;
  badge: string;
  groupTitle?: string;
  userModified: {
    quantity?: boolean;
    selected?: boolean;
    locked?: boolean;
    swap?: boolean;
  };
}

export interface OmegaMessageRuntimeState {
  messageId: string;
  revision: number;
  streaming: boolean;
  authority: OmegaAuthorityPayload;
  slots: Record<string, OmegaSlotState>;
  slotOrder: string[];
  budgetCent: number | null;
  budgetUserModified: boolean;
  sameStoreOnly: boolean;
  diffOnly: boolean;
  activeTabByNodeId: Record<string, number>;
  lastFeedback: string;
}

export interface OmegaStoreCallbacks {
  onConfirmProposal?: (selection: {
    selectedSkuIds: string[];
    itemQuantities: Record<string, number>;
  }) => void;
  onRejectProposal?: () => void;
  onFollowupPrompt?: (prompt: string) => void;
  onInspectSku?: (skuId: string, label: string) => void;
  onInspectCite?: (citeId: string, label: string) => void;
  onOpenDetail?: (item: OmegaAuthoritativeItem) => void;
  onOpenCanvas?: (tab: 'proposal' | 'compare' | 'bag') => void;
  onReplaceItem?: (item: OmegaAuthoritativeItem, slotId: string) => void;
}

export interface OmegaBreakdown {
  selectedSlotCount: number;
  selectedUnits: number;
  selectedCent: number;
  budgetCent: number | null;
  remainingCent: number | null;
  overBudget: boolean;
  budgetRatio: number;
  merchantCount: number;
  sameStore: boolean;
}

const EMPTY_AUTHORITY: OmegaAuthorityPayload = {
  itemsBySku: {},
  citationsByDocId: {},
  defaultSkuIds: [],
  budgetMaxCent: null,
  proposalId: null,
  proposalStatus: 'PENDING',
  expiresAt: null,
  commitReady: false,
  verificationStage: 'SNAPSHOT',
  sameStoreUnavailable: false,
};

/**
 * 生产级按消息隔离的 GenUI Ω 状态容器（`slotId` 稳定标识）：
 * - 清晰区分：消息流式状态 / Java 权威商品快照 / 槽位级状态 / 用户显式编辑态；
 * - 同一 SKU 出现在多个组件位置时拥有独立 `slotId`，状态互不覆盖；
 * - 用户显式编辑（quantity / selected / locked / budget）永远优先于后续流式模型默认值；
 * - SSE 旧 revision 严禁覆盖新 revision；
 * - `streaming === true` 或 `commitReady === false` 时严禁触发真实提案确认写入。
 */
export function createOmegaMessageStore(
  messageId: string,
  initialAuthority?: Partial<OmegaAuthorityPayload>,
  callbacks: OmegaStoreCallbacks = {},
) {
  const stateRef = ref<OmegaMessageRuntimeState>({
    messageId,
    revision: 1,
    streaming: false,
    authority: normalizeAuthority(initialAuthority),
    slots: {},
    slotOrder: [],
    budgetCent: initialAuthority?.budgetMaxCent ?? null,
    budgetUserModified: false,
    sameStoreOnly: false,
    diffOnly: false,
    activeTabByNodeId: {},
    lastFeedback: '',
  });

  function normalizeAuthority(raw?: Partial<OmegaAuthorityPayload> | null): OmegaAuthorityPayload {
    if (!raw || typeof raw !== 'object') return { ...EMPTY_AUTHORITY };
    const itemsBySku: Record<string, OmegaAuthoritativeItem> = {};
    if (raw.itemsBySku && typeof raw.itemsBySku === 'object') {
      for (const [k, v] of Object.entries(raw.itemsBySku)) {
        if (!v || typeof v !== 'object') continue;
        const priceCent = Math.max(0, Math.round(Number(v.priceCent) || 0));
        const available = Math.max(0, Math.round(Number(v.available) || 0));
        itemsBySku[k] = {
          skuId: String(v.skuId || k),
          productId: String(v.productId || ''),
          merchantId: String(v.merchantId || ''),
          merchantName: String(v.merchantName || v.storeName || '校内严选店'),
          storeName: String(v.storeName || v.merchantName || '校内严选店'),
          title: String(v.title || ''),
          specKey: String(v.specKey || ''),
          categoryCode: String(v.categoryCode || ''),
          categoryName: String(v.categoryName || ''),
          imageUrl: String(v.imageUrl || ''),
          priceCent,
          available,
          quoteVersion: Math.max(0, Math.round(Number(v.quoteVersion) || 0)),
          tradable: v.tradable !== false && priceCent > 0 && available > 0,
          attributes: v.attributes && typeof v.attributes === 'object' ? { ...v.attributes } : {},
        };
      }
    }
    const citationsByDocId: Record<string, OmegaAuthoritativeCitation> = {};
    if (raw.citationsByDocId && typeof raw.citationsByDocId === 'object') {
      for (const [k, v] of Object.entries(raw.citationsByDocId)) {
        if (!v || typeof v !== 'object') continue;
        citationsByDocId[k] = {
          documentId: String(v.documentId || k),
          title: String(v.title || '商城规则'),
          snippet: String(v.snippet || ''),
        };
      }
    }
    return {
      itemsBySku,
      citationsByDocId,
      defaultSkuIds: Array.isArray(raw.defaultSkuIds) ? raw.defaultSkuIds.map(String) : [],
      budgetMaxCent:
        typeof raw.budgetMaxCent === 'number' &&
        Number.isFinite(raw.budgetMaxCent) &&
        raw.budgetMaxCent > 0
          ? Math.round(raw.budgetMaxCent)
          : null,
      proposalId:
        typeof raw.proposalId === 'string' && raw.proposalId.trim() ? raw.proposalId.trim() : null,
      proposalStatus: String(raw.proposalStatus || 'PENDING'),
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
      commitReady: Boolean(raw.commitReady),
      verificationStage: String(
        raw.verificationStage || (raw.commitReady ? 'COMMITTED' : 'SNAPSHOT'),
      ),
      sameStoreUnavailable: Boolean(raw.sameStoreUnavailable),
    };
  }

  function syncFromPayload(opts: {
    authority?: Partial<OmegaAuthorityPayload> | null;
    slotSeeds: ExtractedSlotSeed[];
    declaredBudgetCent?: number | null;
    streaming: boolean;
    revision?: number;
  }) {
    const s = stateRef.value;
    // SSE revision 单调防倒退守卫：旧 revision 严禁覆盖新状态！
    if (typeof opts.revision === 'number' && opts.revision < s.revision) {
      return false;
    }
    if (typeof opts.revision === 'number' && opts.revision > s.revision) {
      s.revision = opts.revision;
    }
    s.streaming = Boolean(opts.streaming);
    if (opts.authority) {
      s.authority = normalizeAuthority(opts.authority);
    }

    // 预算优先级：用户显式调节 > Java 权威预算 > 模型声明预算
    if (!s.budgetUserModified) {
      const nextBudget = s.authority.budgetMaxCent ?? opts.declaredBudgetCent ?? null;
      if (nextBudget !== null && nextBudget > 0) {
        s.budgetCent = nextBudget;
      }
    }

    // 槽位水合与合并：仅接纳存在于 Java 权威池中的有效 SKU，且严禁覆写用户显式编辑！
    const nextSlots: Record<string, OmegaSlotState> = {};
    const nextOrder: string[] = [];

    for (const seed of opts.slotSeeds) {
      const authItem = s.authority.itemsBySku[seed.skuId];
      if (!authItem) continue; // 拦截幻觉或未授权 SKU

      const prev = s.slots[seed.slotId];
      const userModified = prev?.userModified ? { ...prev.userModified } : {};
      const currentSkuId =
        userModified.swap && prev && s.authority.itemsBySku[prev.currentSkuId]
          ? prev.currentSkuId
          : seed.skuId;
      const effectiveAuth = s.authority.itemsBySku[currentSkuId] || authItem;
      const maxStock = Math.max(1, effectiveAuth.available || 1);

      const resolvedQty =
        userModified.quantity && prev
          ? Math.max(1, Math.min(maxStock, prev.quantity))
          : Math.max(1, Math.min(maxStock, seed.quantity));
      const resolvedSelected = userModified.selected && prev ? prev.selected : true;
      const resolvedLocked = userModified.locked && prev ? prev.locked : seed.locked;

      nextSlots[seed.slotId] = {
        slotId: seed.slotId,
        originalSkuId: prev?.originalSkuId || seed.skuId,
        currentSkuId,
        quantity: resolvedQty,
        selected: resolvedSelected,
        locked: resolvedLocked,
        reason: seed.reason || prev?.reason || '',
        badge: seed.badge || prev?.badge || '',
        groupTitle: seed.groupTitle,
        userModified,
      };
      nextOrder.push(seed.slotId);
    }

    s.slots = nextSlots;
    s.slotOrder = nextOrder;
    triggerRef(stateRef);
    return true;
  }

  function getItemForSlot(slotId: string): OmegaAuthoritativeItem | null {
    const s = stateRef.value;
    const slot = s.slots[slotId];
    if (!slot) return null;
    return s.authority.itemsBySku[slot.currentSkuId] || null;
  }

  function setActiveTab(nodeId: string, tabIndex: number) {
    stateRef.value.activeTabByNodeId = {
      ...stateRef.value.activeTabByNodeId,
      [nodeId]: Math.max(0, Math.round(tabIndex)),
    };
    triggerRef(stateRef);
  }

  function dispatchAction(type: string, payload: Record<string, any> = {}): boolean {
    if (!ALLOWED_OMEGA_ACTIONS.has(type)) {
      return false;
    }
    const s = stateRef.value;

    if (type === 'toggle_select') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot) return false;
      slot.selected = typeof payload.selected === 'boolean' ? payload.selected : !slot.selected;
      slot.userModified.selected = true;
      triggerRef(stateRef);
      return true;
    }

    if (type === 'set_qty') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot) return false;
      const item = s.authority.itemsBySku[slot.currentSkuId];
      if (!item || !item.tradable) return false;
      const rawQty = Math.round(Number(payload.quantity));
      if (!Number.isFinite(rawQty)) return false;
      slot.quantity = Math.max(1, Math.min(Math.max(1, item.available), rawQty));
      slot.userModified.quantity = true;
      triggerRef(stateRef);
      return true;
    }

    if (type === 'toggle_lock') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot) return false;
      slot.locked = !slot.locked;
      slot.userModified.locked = true;
      triggerRef(stateRef);
      return true;
    }

    if (type === 'replace_slot') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot || slot.locked) return false;
      const item = s.authority.itemsBySku[slot.currentSkuId];
      if (!item) return false;
      callbacks.onReplaceItem?.(item, slot.slotId);
      return true;
    }

    if (type === 'set_budget') {
      const next = Math.round(Number(payload.budgetCent));
      if (!Number.isFinite(next) || next < 100 || next > 10_000_000) return false;
      s.budgetCent = next;
      s.budgetUserModified = true;
      triggerRef(stateRef);
      return true;
    }

    if (type === 'toggle_setting') {
      if (payload.setting === 'sameStoreOnly') {
        s.sameStoreOnly = !s.sameStoreOnly;
        triggerRef(stateRef);
        return true;
      }
      if (payload.setting === 'diffOnly') {
        s.diffOnly = !s.diffOnly;
        triggerRef(stateRef);
        return true;
      }
      return false;
    }

    if (type === 'ask_followup') {
      const prompt = String(payload.prompt || '').trim();
      if (!prompt) return false;
      callbacks.onFollowupPrompt?.(prompt);
      return true;
    }

    if (type === 'open_detail') {
      const skuId = String(payload.skuId || '');
      const item = s.authority.itemsBySku[skuId];
      if (!item) return false;
      callbacks.onOpenDetail?.(item);
      return true;
    }

    if (type === 'open_canvas') {
      const tab = payload.tab === 'compare' || payload.tab === 'bag' ? payload.tab : 'proposal';
      callbacks.onOpenCanvas?.(tab);
      return true;
    }

    if (type === 'inspect_sku') {
      const skuId = String(payload.skuId || '');
      if (!s.authority.itemsBySku[skuId]) return false;
      callbacks.onInspectSku?.(skuId, String(payload.label || s.authority.itemsBySku[skuId].title));
      return true;
    }

    if (type === 'inspect_cite') {
      const citeId = String(payload.citeId || '');
      if (!s.authority.citationsByDocId[citeId]) return false;
      callbacks.onInspectCite?.(
        citeId,
        String(payload.label || s.authority.citationsByDocId[citeId].title),
      );
      return true;
    }

    if (type === 'confirm_proposal') {
      // 核心安全红线：流式生成中或 Java 提案尚未落库（commitReady=false）严禁触发真实交易写入！
      if (s.streaming || !s.authority.commitReady || !s.authority.proposalId) {
        s.lastFeedback = '方案核验尚未完成，暂不可提交加购';
        triggerRef(stateRef);
        return false;
      }
      if (s.authority.proposalStatus !== 'PENDING') {
        s.lastFeedback =
          s.authority.proposalStatus === 'CONFIRMED'
            ? '该方案已确认加入购物车'
            : '当前方案状态不可提交';
        triggerRef(stateRef);
        return false;
      }
      // 按 SKU 汇总已勾选且属于当前已落库提案（defaultSkuIds）的槽位数量，交由 Java ProposalConfirmationCaseImpl 同库事务原子核验与加购
      const proposalSkuSet =
        s.authority.defaultSkuIds.length > 0 ? new Set(s.authority.defaultSkuIds) : null;
      const qtyBySku: Record<string, number> = {};
      for (const sid of s.slotOrder) {
        const slot = s.slots[sid];
        if (!slot || !slot.selected) continue;
        const item = s.authority.itemsBySku[slot.currentSkuId];
        if (!item || !item.tradable) continue;
        if (proposalSkuSet && !proposalSkuSet.has(item.skuId)) continue;
        qtyBySku[item.skuId] = Math.min(
          item.available,
          (qtyBySku[item.skuId] || 0) + slot.quantity,
        );
      }
      if (Object.keys(qtyBySku).length === 0 && proposalSkuSet) {
        for (const skuId of proposalSkuSet) {
          const item = s.authority.itemsBySku[skuId];
          if (item && item.tradable) {
            qtyBySku[skuId] = 1;
          }
        }
      }
      const selectedSkuIds = Object.keys(qtyBySku);
      if (selectedSkuIds.length === 0) {
        s.lastFeedback = '请先勾选至少一件可售商品';
        triggerRef(stateRef);
        return false;
      }
      callbacks.onConfirmProposal?.({ selectedSkuIds, itemQuantities: qtyBySku });
      return true;
    }

    if (type === 'reject_proposal') {
      if (s.streaming || !s.authority.commitReady || !s.authority.proposalId) return false;
      callbacks.onRejectProposal?.();
      return true;
    }

    if (type === 'open_url') {
      return isAllowedUrl(payload.url);
    }

    return false;
  }

  const breakdown = computed<OmegaBreakdown>(() => {
    const s = stateRef.value;
    let selectedSlotCount = 0;
    let selectedUnits = 0;
    let selectedCent = 0;
    const merchants = new Set<string>();

    // 若存在多槽位重复引用同一 SKU，仍以槽位汇总（同时对未勾选状态保持精确隔离）
    for (const slotId of s.slotOrder) {
      const slot = s.slots[slotId];
      if (!slot || !slot.selected) continue;
      const item = s.authority.itemsBySku[slot.currentSkuId];
      if (!item || !item.tradable) continue;
      selectedSlotCount += 1;
      selectedUnits += slot.quantity;
      selectedCent += item.priceCent * slot.quantity;
      if (item.merchantId) merchants.add(item.merchantId);
    }

    const budgetCent = s.budgetCent;
    const remainingCent = budgetCent !== null ? budgetCent - selectedCent : null;
    const overBudget = budgetCent !== null && selectedCent > budgetCent;
    const budgetRatio =
      budgetCent !== null && budgetCent > 0
        ? Math.min(100, Math.round((selectedCent * 100) / budgetCent))
        : 0;

    return {
      selectedSlotCount,
      selectedUnits,
      selectedCent,
      budgetCent,
      remainingCent,
      overBudget,
      budgetRatio,
      merchantCount: merchants.size,
      sameStore: merchants.size <= 1,
    };
  });

  return {
    messageId,
    state: stateRef,
    breakdown,
    syncFromPayload,
    getItemForSlot,
    setActiveTab,
    dispatchAction,
  };
}

export type OmegaMessageStore = ReturnType<typeof createOmegaMessageStore>;
