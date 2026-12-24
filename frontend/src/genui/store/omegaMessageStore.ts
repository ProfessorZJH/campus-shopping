import { computed, ref, triggerRef } from 'vue';
import type {
  OmegaProductRole,
  OmegaSelectionMode,
  OmegaTrustedMetricBinding,
} from '../protocol/catalogSpec';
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
  /** 当前已落库交易提案包含的 SKU 白名单（唯一可被 /ai/proposals/{id}/confirm 接受的 SKU 集合）。 */
  defaultSkuIds: string[];
  /** 当前已落库交易提案中经过后端业务校验的默认数量。 */
  proposalQuantities: Record<string, number>;
  budgetMaxCent: number | null;
  headcount: number | null;
  proposalId: string | null;
  proposalRevision: string | null;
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
  /** 经过后端提案边界约束后的有效商品角色。 */
  role: OmegaProductRole;
  /** 所属选择分组 ID（用于 SINGLE 互斥切换）。 */
  selectionGroup?: string;
  /** 所属选择分组模式。 */
  selectionMode: OmegaSelectionMode;
  /** 是否允许参与勾选与合计（COMPARE_ONLY / REFERENCE_ONLY / DISPLAY_ONLY 为 false）。 */
  selectable: boolean;
  /** 当前槽位 SKU 是否属于已落库提案白名单。 */
  inProposal: boolean;
  userModified: {
    quantity?: boolean;
    selected?: boolean;
    locked?: boolean;
    swap?: boolean;
  };
}

export type OmegaBlockedReasonCode =
  | 'NOT_IN_PROPOSAL'
  | 'OUT_OF_STOCK'
  | 'STOCK_CONFLICT'
  | 'STREAMING'
  | 'NOT_COMMIT_READY'
  | 'NO_PROPOSAL'
  | 'PROPOSAL_NOT_PENDING'
  | 'EMPTY_SELECTION';

export interface OmegaBlockedSlotDetail {
  slotId: string;
  skuId: string;
  title: string;
  code: 'NOT_IN_PROPOSAL' | 'OUT_OF_STOCK' | 'STOCK_CONFLICT';
  requestedQty: number;
  available: number;
  message: string;
}

/**
 * 唯一可提交选择计算结果（Single Source of Truth）：
 * 供当前有效商品列表、选中数量、商品金额、合计、预算、确认按钮、提交 SKU、
 * 提交数量、交易预览、可信指标绑定与确认后核对共同消费。
 */
export interface OmegaCommitSelection {
  selectedSlotIds: string[];
  selectedSkuIds: string[];
  itemQuantities: Record<string, number>;
  submittableSkuIds: string[];
  submittableQuantities: Record<string, number>;
  nonProposalSkuIds: string[];
  stockConflictSkuIds: string[];
  unavailableSkuIds: string[];
  blockedSlots: OmegaBlockedSlotDetail[];
  blockedReasonCodes: OmegaBlockedReasonCode[];
  selectedSlotCount: number;
  selectedProductCount: number;
  selectedUnits: number;
  selectedCent: number;
  merchantCount: number;
  sameStore: boolean;
  requiresRequote: boolean;
  hasStockConflict: boolean;
  hasUnavailable: boolean;
  canConfirm: boolean;
  blockingMessage: string;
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
  headcount: number | null;
  sameStoreOnly: boolean;
  diffOnly: boolean;
  activeTabByNodeId: Record<string, number>;
  lastFeedback: string;
}

export interface OmegaStoreCallbacks {
  onConfirmProposal?: (selection: {
    selectedSkuIds: string[];
    itemQuantities: Record<string, number>;
    proposalId: string | null;
    proposalRevision: string | null;
    totalCent: number;
  }) => void;
  onRequoteSelection?: (selection: {
    selectedSkuIds: string[];
    itemQuantities: Record<string, number>;
    nonProposalSkuIds: string[];
    prompt: string;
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
  selectedProductCount: number;
  selectedUnits: number;
  selectedCent: number;
  budgetCent: number | null;
  remainingCent: number | null;
  overBudget: boolean;
  budgetRatio: number;
  headcount: number | null;
  perPersonCent: number | null;
  merchantCount: number;
  sameStore: boolean;
}

export interface OmegaUnitPriceInfo {
  unitPriceCent: number;
  unitLabel: string;
  formatted: string;
  basis: 'count' | 'volume_100ml' | 'weight_100g';
}

export interface OmegaResolvedMetric {
  label: string;
  value: string;
  hint: string;
  verified: boolean;
  binding?: OmegaTrustedMetricBinding;
}

export interface OmegaVerifiedConstraint {
  label: string;
  value: string;
  status: 'verified_met' | 'verified_unmet' | 'advisory';
  detail?: string;
}

const EMPTY_AUTHORITY: OmegaAuthorityPayload = {
  itemsBySku: {},
  citationsByDocId: {},
  defaultSkuIds: [],
  proposalQuantities: {},
  budgetMaxCent: null,
  headcount: null,
  proposalId: null,
  proposalRevision: null,
  proposalStatus: 'PENDING',
  expiresAt: null,
  commitReady: false,
  verificationStage: 'SNAPSHOT',
  sameStoreUnavailable: false,
};

/** 检测未绑定 Metric 的字符串是否包含不可信业务事实（金额/库存/件数/人均/单价/预算/核验结论）。 */
const UNTRUSTED_METRIC_FACT_RE =
  /[¥￥]|元|\d+\s*(?:分|件|瓶|盒|包|袋|支|罐|桶|人|家|店|ml|mL|L|g|kg)|人均|单价|折合|合计|总价|预算|剩余|省|库存|有货|缺货|现货|已核验|满足|达标|不超/i;

/**
 * 从权威价格与权威规格确定性计算单位价格（禁止猜测；规格无法解析时返回 null）。
 * 支持：`550ml×6` / `6瓶` / `8支盒装` / `500ml` / `1.5L` / `120g` / `1kg`。
 */
export function computeAuthoritativeUnitPrice(
  item: Pick<OmegaAuthoritativeItem, 'priceCent' | 'specKey'> | null | undefined,
): OmegaUnitPriceInfo | null {
  if (!item || !Number.isFinite(item.priceCent) || item.priceCent <= 0) return null;
  const spec = String(item.specKey || '').trim();
  if (!spec) return null;

  // 1. 多件组合装（如 550ml×6、6瓶、8支盒装、12袋/盒）
  const multiMatch =
    spec.match(/[x×*]\s*(\d{1,3})/i) || spec.match(/(\d{1,3})\s*(瓶|盒|支|袋|包|罐|杯|个|桶)/);
  if (multiMatch) {
    const count = Number(multiMatch[1]);
    if (Number.isFinite(count) && count >= 2 && count <= 200) {
      const unitLabel = multiMatch[2] || (spec.match(/ml|升|L/i) ? '瓶' : '件');
      const unitPriceCent = Math.round(item.priceCent / count);
      return {
        unitPriceCent,
        unitLabel,
        formatted: `¥${(unitPriceCent / 100).toFixed(2)}/${unitLabel}`,
        basis: 'count',
      };
    }
  }

  // 2. 单件液体容量（ml / L）-> 折合每 100ml
  const mlMatch = spec.match(/(\d+(?:\.\d+)?)\s*(ml|mL|毫升)/i);
  if (mlMatch) {
    const ml = Number(mlMatch[1]);
    if (Number.isFinite(ml) && ml >= 10 && ml <= 50_000) {
      const per100 = Math.round((item.priceCent * 100) / ml);
      return {
        unitPriceCent: per100,
        unitLabel: '100ml',
        formatted: `¥${(per100 / 100).toFixed(2)}/100ml`,
        basis: 'volume_100ml',
      };
    }
  }
  const literMatch = spec.match(/(\d+(?:\.\d+)?)\s*(L|升)/);
  if (literMatch) {
    const ml = Number(literMatch[1]) * 1000;
    if (Number.isFinite(ml) && ml >= 100 && ml <= 50_000) {
      const per100 = Math.round((item.priceCent * 100) / ml);
      return {
        unitPriceCent: per100,
        unitLabel: '100ml',
        formatted: `¥${(per100 / 100).toFixed(2)}/100ml`,
        basis: 'volume_100ml',
      };
    }
  }

  // 3. 单件重量（g / kg）-> 折合每 100g
  const kgMatch = spec.match(/(\d+(?:\.\d+)?)\s*(kg|千克|公斤)/i);
  if (kgMatch) {
    const grams = Number(kgMatch[1]) * 1000;
    if (Number.isFinite(grams) && grams >= 10 && grams <= 50_000) {
      const per100 = Math.round((item.priceCent * 100) / grams);
      return {
        unitPriceCent: per100,
        unitLabel: '100g',
        formatted: `¥${(per100 / 100).toFixed(2)}/100g`,
        basis: 'weight_100g',
      };
    }
  }
  const gMatch = spec.match(/(\d+(?:\.\d+)?)\s*(g|克)/i);
  if (gMatch) {
    const grams = Number(gMatch[1]);
    if (Number.isFinite(grams) && grams >= 10 && grams <= 50_000) {
      const per100 = Math.round((item.priceCent * 100) / grams);
      return {
        unitPriceCent: per100,
        unitLabel: '100g',
        formatted: `¥${(per100 / 100).toFixed(2)}/100g`,
        basis: 'weight_100g',
      };
    }
  }

  return null;
}

function isDisplayOnlyRole(role: OmegaProductRole, mode: OmegaSelectionMode): boolean {
  return role === 'COMPARE_ONLY' || role === 'REFERENCE_ONLY' || mode === 'DISPLAY_ONLY';
}

function formatYuan(cent: number): string {
  return `¥${(cent / 100).toFixed(2)}`;
}

/**
 * 生产级按消息隔离的 GenUI Ω 状态容器（`slotId` 稳定标识，Phase 01.1 完整选择一致性与购物语义版）：
 * - 单源真相 `selection`（OmegaCommitSelection）：UI 汇总、预算、指标、确认按钮与提交载荷严格同源；
 * - 购物角色与选择分组受后端提案白名单边界约束：备选/附加默认不选中，对比/参考不参与合计，同 SKU 多槽位不重复默认加购；
 * - 彻底禁止隐式回填 defaultSkuIds、禁止静默忽略已勾选提案外商品、禁止提交时静默截断多槽位超库存数量；
 * - 用户显式编辑永远优先于后续流式模型默认值，SSE 旧 revision 严禁覆盖新 revision。
 */
export function createOmegaMessageStore(
  messageId: string,
  initialAuthority?: Partial<OmegaAuthorityPayload>,
  callbacks: OmegaStoreCallbacks = {},
) {
  const normalizedInit = normalizeAuthority(initialAuthority);
  const stateRef = ref<OmegaMessageRuntimeState>({
    messageId,
    revision: 1,
    streaming: false,
    authority: normalizedInit,
    slots: {},
    slotOrder: [],
    budgetCent: normalizedInit.budgetMaxCent ?? null,
    budgetUserModified: false,
    headcount: normalizedInit.headcount ?? null,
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
    const proposalQuantities: Record<string, number> = {};
    if (raw.proposalQuantities && typeof raw.proposalQuantities === 'object') {
      for (const [k, v] of Object.entries(raw.proposalQuantities)) {
        const n = Math.round(Number(v));
        if (k && Number.isFinite(n) && n >= 1 && n <= 99) {
          proposalQuantities[k] = n;
        }
      }
    }
    return {
      itemsBySku,
      citationsByDocId,
      defaultSkuIds: Array.isArray(raw.defaultSkuIds)
        ? [...new Set(raw.defaultSkuIds.map(String).filter(Boolean))]
        : [],
      proposalQuantities,
      budgetMaxCent:
        typeof raw.budgetMaxCent === 'number' &&
        Number.isFinite(raw.budgetMaxCent) &&
        raw.budgetMaxCent > 0
          ? Math.round(raw.budgetMaxCent)
          : null,
      headcount:
        typeof raw.headcount === 'number' &&
        Number.isFinite(raw.headcount) &&
        raw.headcount >= 1 &&
        raw.headcount <= 99
          ? Math.round(raw.headcount)
          : null,
      proposalId:
        typeof raw.proposalId === 'string' && raw.proposalId.trim() ? raw.proposalId.trim() : null,
      proposalRevision:
        typeof raw.proposalRevision === 'string' && raw.proposalRevision.trim()
          ? raw.proposalRevision.trim()
          : null,
      proposalStatus: String(raw.proposalStatus || 'PENDING'),
      expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
      commitReady: Boolean(raw.commitReady),
      verificationStage: String(
        raw.verificationStage || (raw.commitReady ? 'COMMITTED' : 'SNAPSHOT'),
      ),
      sameStoreUnavailable: Boolean(raw.sameStoreUnavailable),
    };
  }

  /**
   * 结合模型声明角色与 Java 权威提案边界计算槽位有效角色与默认选中态：
   * 1. 模型不得通过声明 PRIMARY/BUNDLE_ITEM 绕过后端提案白名单；
   * 2. ALTERNATIVE / OPTIONAL_ADDON 默认不选中；COMPARE_ONLY / REFERENCE_ONLY 不可选中；
   * 3. 同一 SKU 多槽位展示时仅首个合法槽位默认选中，绝不重复加购；
   * 4. SINGLE 互斥组内仅允许首个合法槽位默认选中。
   */
  function syncFromPayload(opts: {
    authority?: Partial<OmegaAuthorityPayload> | null;
    slotSeeds: ExtractedSlotSeed[];
    declaredBudgetCent?: number | null;
    declaredHeadcount?: number | null;
    streaming: boolean;
    revision?: number;
  }) {
    const s = stateRef.value;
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

    if (!s.budgetUserModified) {
      const nextBudget = s.authority.budgetMaxCent ?? opts.declaredBudgetCent ?? null;
      if (nextBudget !== null && nextBudget > 0) {
        s.budgetCent = nextBudget;
      }
    }
    if (s.authority.headcount !== null) {
      s.headcount = s.authority.headcount;
    } else if (
      typeof opts.declaredHeadcount === 'number' &&
      Number.isFinite(opts.declaredHeadcount) &&
      opts.declaredHeadcount >= 1
    ) {
      s.headcount = Math.round(opts.declaredHeadcount);
    }

    const proposalSkuSet =
      s.authority.defaultSkuIds.length > 0 ? new Set(s.authority.defaultSkuIds) : null;
    const isSingleProposalRecommendation = s.authority.defaultSkuIds.length === 1;

    const nextSlots: Record<string, OmegaSlotState> = {};
    const nextOrder: string[] = [];
    const defaultSelectedSkuSeen = new Set<string>();
    const defaultSelectedGroupSeen = new Set<string>();

    for (const seed of opts.slotSeeds) {
      const authItem = s.authority.itemsBySku[seed.skuId];
      if (!authItem) continue;

      const prev = s.slots[seed.slotId];
      const userModified = prev?.userModified ? { ...prev.userModified } : {};
      const currentSkuId =
        userModified.swap && prev && s.authority.itemsBySku[prev.currentSkuId]
          ? prev.currentSkuId
          : seed.skuId;
      const effectiveAuth = s.authority.itemsBySku[currentSkuId] || authItem;
      const maxStock = Math.max(1, effectiveAuth.available || 1);

      const inProposal = proposalSkuSet ? proposalSkuSet.has(currentSkuId) : true;

      // 确定受后端提案边界约束的有效商品角色与选择模式（不依赖中文关键词模糊匹配）
      const declaredRole = seed.role;
      let effectiveRole: OmegaProductRole;
      if (declaredRole === 'COMPARE_ONLY' || declaredRole === 'REFERENCE_ONLY') {
        effectiveRole = declaredRole;
      } else if (declaredRole === 'ALTERNATIVE' || declaredRole === 'OPTIONAL_ADDON') {
        effectiveRole = declaredRole;
      } else if (!inProposal) {
        // 后端提案边界：提案外候选商品不可因模型省略或误标 PRIMARY 而被自动作为主推/套餐默认勾选
        effectiveRole = 'ALTERNATIVE';
      } else if (declaredRole === 'PRIMARY' || declaredRole === 'BUNDLE_ITEM') {
        effectiveRole = declaredRole;
      } else {
        effectiveRole = isSingleProposalRecommendation ? 'PRIMARY' : 'BUNDLE_ITEM';
      }

      const effectiveMode: OmegaSelectionMode =
        seed.selectionMode ||
        (effectiveRole === 'COMPARE_ONLY' || effectiveRole === 'REFERENCE_ONLY'
          ? 'DISPLAY_ONLY'
          : isSingleProposalRecommendation &&
              (effectiveRole === 'PRIMARY' || effectiveRole === 'ALTERNATIVE')
            ? 'SINGLE'
            : 'MULTIPLE');

      // 单品主推+备选自动归入同一互斥组，确保切换备选时正确替换当前商品
      const effectiveGroup =
        seed.selectionGroup ||
        (effectiveMode === 'SINGLE' ? 'omega-primary-choice' : undefined);

      const selectable = !isDisplayOnlyRole(effectiveRole, effectiveMode);

      // 数量优先级：用户显式编辑 > 后端已校验提案数量（对提案内商品） > 种子数量
      const proposalVerifiedQty = s.authority.proposalQuantities[currentSkuId];
      const defaultQty =
        inProposal && typeof proposalVerifiedQty === 'number' && proposalVerifiedQty >= 1
          ? proposalVerifiedQty
          : seed.quantity;
      const resolvedQty =
        userModified.quantity && prev
          ? Math.max(1, Math.min(maxStock, prev.quantity))
          : Math.max(1, Math.min(maxStock, defaultQty));

      // 默认选中态规则：
      // - 不可选角色（COMPARE_ONLY / REFERENCE_ONLY / DISPLAY_ONLY）强制 false
      // - 若用户主动修改过，严格尊重用户选择
      // - 否则仅允许提案内 PRIMARY / BUNDLE_ITEM（或 ALL 组内合法提案商品）默认选中
      // - 且同一 SKU 或同一 SINGLE 组只默认选中第一个，杜绝重复加购与主推+备选同选
      let resolvedSelected = false;
      if (!selectable) {
        resolvedSelected = false;
      } else if (userModified.selected && prev) {
        resolvedSelected = prev.selected;
      } else if (
        effectiveAuth.tradable &&
        inProposal &&
        (effectiveRole === 'PRIMARY' ||
          effectiveRole === 'BUNDLE_ITEM' ||
          effectiveMode === 'ALL')
      ) {
        const skuAlreadySelected = defaultSelectedSkuSeen.has(currentSkuId);
        const groupAlreadySelected =
          effectiveMode === 'SINGLE' &&
          effectiveGroup !== undefined &&
          defaultSelectedGroupSeen.has(effectiveGroup);
        if (!skuAlreadySelected && !groupAlreadySelected) {
          resolvedSelected = true;
          defaultSelectedSkuSeen.add(currentSkuId);
          if (effectiveGroup) defaultSelectedGroupSeen.add(effectiveGroup);
        }
      }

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
        role: effectiveRole,
        selectionGroup: effectiveGroup,
        selectionMode: effectiveMode,
        selectable,
        inProposal,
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

  /**
   * 唯一可提交选择计算结果（Single Source of Truth）。
   */
  const selection = computed<OmegaCommitSelection>(() => {
    const s = stateRef.value;
    const proposalSkuSet =
      s.authority.defaultSkuIds.length > 0 ? new Set(s.authority.defaultSkuIds) : null;

    const selectedSlotIds: string[] = [];
    const itemQuantities: Record<string, number> = {};
    const submittableQuantities: Record<string, number> = {};
    const nonProposalSkuSet = new Set<string>();
    const unavailableSkuSet = new Set<string>();
    const stockConflictSkuSet = new Set<string>();
    const blockedSlots: OmegaBlockedSlotDetail[] = [];
    const merchants = new Set<string>();
    const slotsBySku: Record<string, OmegaSlotState[]> = {};

    let selectedUnits = 0;
    let selectedCent = 0;

    for (const sid of s.slotOrder) {
      const slot = s.slots[sid];
      if (!slot || !slot.selectable || !slot.selected) continue;
      const item = s.authority.itemsBySku[slot.currentSkuId];
      if (!item) continue;

      selectedSlotIds.push(sid);
      selectedUnits += slot.quantity;
      selectedCent += item.priceCent * slot.quantity;
      if (item.merchantId) merchants.add(item.merchantId);

      itemQuantities[item.skuId] = (itemQuantities[item.skuId] || 0) + slot.quantity;
      if (!slotsBySku[item.skuId]) slotsBySku[item.skuId] = [];
      slotsBySku[item.skuId].push(slot);

      if (!item.tradable || item.available <= 0) {
        unavailableSkuSet.add(item.skuId);
        blockedSlots.push({
          slotId: sid,
          skuId: item.skuId,
          title: item.title,
          code: 'OUT_OF_STOCK',
          requestedQty: slot.quantity,
          available: item.available,
          message: `「${item.title}」当前缺货或不可售`,
        });
      } else if (proposalSkuSet && !proposalSkuSet.has(item.skuId)) {
        nonProposalSkuSet.add(item.skuId);
        blockedSlots.push({
          slotId: sid,
          skuId: item.skuId,
          title: item.title,
          code: 'NOT_IN_PROPOSAL',
          requestedQty: slot.quantity,
          available: item.available,
          message: `「${item.title}」不在当前核价提案内，需重新核价后加入购物车`,
        });
      }
    }

    // 检查同一 SKU 被多个槽位引用时汇总数量是否超过库存（绝不静默截断）
    for (const [skuId, totalQty] of Object.entries(itemQuantities)) {
      const item = s.authority.itemsBySku[skuId];
      if (!item) continue;
      if (item.tradable && item.available > 0 && totalQty > item.available) {
        stockConflictSkuSet.add(skuId);
        for (const sl of slotsBySku[skuId] || []) {
          blockedSlots.push({
            slotId: sl.slotId,
            skuId,
            title: item.title,
            code: 'STOCK_CONFLICT',
            requestedQty: totalQty,
            available: item.available,
            message: `「${item.title}」在多个位置合计选择 ${totalQty} 件，超过当前库存 ${item.available} 件`,
          });
        }
      } else if (
        item.tradable &&
        item.available > 0 &&
        (!proposalSkuSet || proposalSkuSet.has(skuId))
      ) {
        submittableQuantities[skuId] = totalQty;
      }
    }

    const selectedSkuIds = Object.keys(itemQuantities);
    const submittableSkuIds = Object.keys(submittableQuantities);
    const nonProposalSkuIds = [...nonProposalSkuSet];
    const stockConflictSkuIds = [...stockConflictSkuSet];
    const unavailableSkuIds = [...unavailableSkuSet];

    const blockedReasonCodes: OmegaBlockedReasonCode[] = [];
    if (s.streaming) blockedReasonCodes.push('STREAMING');
    if (!s.authority.commitReady) blockedReasonCodes.push('NOT_COMMIT_READY');
    if (!s.authority.proposalId) blockedReasonCodes.push('NO_PROPOSAL');
    if (s.authority.proposalId && s.authority.proposalStatus !== 'PENDING') {
      blockedReasonCodes.push('PROPOSAL_NOT_PENDING');
    }
    if (selectedSkuIds.length === 0) blockedReasonCodes.push('EMPTY_SELECTION');
    if (unavailableSkuIds.length > 0) blockedReasonCodes.push('OUT_OF_STOCK');
    if (stockConflictSkuIds.length > 0) blockedReasonCodes.push('STOCK_CONFLICT');
    if (nonProposalSkuIds.length > 0) blockedReasonCodes.push('NOT_IN_PROPOSAL');

    const requiresRequote = nonProposalSkuIds.length > 0;
    const hasStockConflict = stockConflictSkuIds.length > 0;
    const hasUnavailable = unavailableSkuIds.length > 0;
    const canConfirm = blockedReasonCodes.length === 0;

    let blockingMessage = '';
    if (s.streaming || !s.authority.commitReady) {
      blockingMessage = '方案核验尚未完成，暂不可提交加购';
    } else if (s.authority.proposalStatus === 'CONFIRMED') {
      blockingMessage = '该方案已确认加入购物车';
    } else if (s.authority.proposalStatus === 'EXPIRED') {
      blockingMessage = '当前方案已过期，请重新生成方案';
    } else if (s.authority.proposalStatus !== 'PENDING' && s.authority.proposalId) {
      blockingMessage = '当前方案状态不可提交';
    } else if (selectedSkuIds.length === 0) {
      blockingMessage = '请先勾选至少一件可售商品';
    } else if (hasUnavailable) {
      blockingMessage = blockedSlots.find((b) => b.code === 'OUT_OF_STOCK')?.message || '所选商品暂时缺货';
    } else if (hasStockConflict) {
      blockingMessage =
        blockedSlots.find((b) => b.code === 'STOCK_CONFLICT')?.message ||
        '多位置合计数量超出当前库存，请调减数量后再提交';
    } else if (requiresRequote) {
      blockingMessage = '所选商品包含提案外候选商品，请先重新核价后再加入购物车';
    } else if (!s.authority.proposalId) {
      blockingMessage = '当前视图无已落库核价提案，请重新生成方案';
    }

    return {
      selectedSlotIds,
      selectedSkuIds,
      itemQuantities,
      submittableSkuIds,
      submittableQuantities,
      nonProposalSkuIds,
      stockConflictSkuIds,
      unavailableSkuIds,
      blockedSlots,
      blockedReasonCodes,
      selectedSlotCount: selectedSlotIds.length,
      selectedProductCount: selectedSkuIds.length,
      selectedUnits,
      selectedCent,
      merchantCount: merchants.size,
      sameStore: merchants.size <= 1,
      requiresRequote,
      hasStockConflict,
      hasUnavailable,
      canConfirm,
      blockingMessage,
    };
  });

  const breakdown = computed<OmegaBreakdown>(() => {
    const s = stateRef.value;
    const sel = selection.value;
    const budgetCent = s.budgetCent;
    const remainingCent = budgetCent !== null ? budgetCent - sel.selectedCent : null;
    const overBudget = budgetCent !== null && sel.selectedCent > budgetCent;
    const budgetRatio =
      budgetCent !== null && budgetCent > 0
        ? Math.min(100, Math.round((sel.selectedCent * 100) / budgetCent))
        : 0;
    const headcount = s.headcount && s.headcount >= 1 ? s.headcount : null;
    const perPersonCent = headcount !== null ? Math.round(sel.selectedCent / headcount) : null;

    return {
      selectedSlotCount: sel.selectedSlotCount,
      selectedProductCount: sel.selectedProductCount,
      selectedUnits: sel.selectedUnits,
      selectedCent: sel.selectedCent,
      budgetCent,
      remainingCent,
      overBudget,
      budgetRatio,
      headcount,
      perPersonCent,
      merchantCount: sel.merchantCount,
      sameStore: sel.sameStore,
    };
  });

  /**
   * 受控业务指标绑定解析器（严禁执行任意表达式）：
   * - 命中白名单 `binding` 时 100% 从权威状态确定性计算；
   * - 未绑定 `binding` 时，若字符串包含金额/数量/库存/预算等事实，拒绝将其作为可信指标展示。
   */
  function resolveTrustedMetric(props: {
    label: string;
    value?: string;
    hint?: string;
    binding?: OmegaTrustedMetricBinding;
    skuId?: string;
    headcount?: number;
  }): OmegaResolvedMetric | null {
    const s = stateRef.value;
    const sel = selection.value;
    const bd = breakdown.value;
    const label = props.label || '';
    const hint = props.hint || '';

    if (props.binding) {
      switch (props.binding) {
        case 'proposal.totalCent':
          return { label, value: formatYuan(sel.selectedCent), hint, verified: true, binding: props.binding };
        case 'proposal.remainingCent':
          return {
            label,
            value:
              bd.remainingCent === null
                ? '未设预算'
                : bd.remainingCent < 0
                  ? `超支 ${formatYuan(Math.abs(bd.remainingCent))}`
                  : formatYuan(bd.remainingCent),
            hint,
            verified: true,
            binding: props.binding,
          };
        case 'proposal.selectedUnits':
          return { label, value: `${sel.selectedUnits} 件`, hint, verified: true, binding: props.binding };
        case 'proposal.selectedProductCount':
          return { label, value: `${sel.selectedProductCount} 款`, hint, verified: true, binding: props.binding };
        case 'proposal.storeCount':
          return {
            label,
            value: bd.merchantCount > 0 ? `${bd.merchantCount} 家门店` : '0 家门店',
            hint,
            verified: true,
            binding: props.binding,
          };
        case 'proposal.perPersonCent': {
          const hc =
            typeof props.headcount === 'number' && props.headcount >= 1
              ? Math.round(props.headcount)
              : bd.headcount;
          if (!hc || hc <= 0) {
            return { label, value: '数据不足', hint: '未提供有效人数', verified: false, binding: props.binding };
          }
          return {
            label,
            value: `${formatYuan(Math.round(sel.selectedCent / hc))}/人`,
            hint: hint || `按 ${hc} 人均摊`,
            verified: true,
            binding: props.binding,
          };
        }
        case 'proposal.withinBudget':
          if (bd.budgetCent === null) {
            return { label, value: '未设预算', hint, verified: true, binding: props.binding };
          }
          return {
            label,
            value: bd.overBudget ? '超出预算' : '预算内',
            hint: hint || `${formatYuan(sel.selectedCent)} / ${formatYuan(bd.budgetCent)}`,
            verified: true,
            binding: props.binding,
          };
        case 'product.priceCent': {
          const item = props.skuId ? s.authority.itemsBySku[props.skuId] : null;
          if (!item) return { label, value: '数据不足', hint, verified: false, binding: props.binding };
          return { label, value: formatYuan(item.priceCent), hint, verified: true, binding: props.binding };
        }
        case 'product.available': {
          const item = props.skuId ? s.authority.itemsBySku[props.skuId] : null;
          if (!item) return { label, value: '数据不足', hint, verified: false, binding: props.binding };
          return {
            label,
            value: item.available > 0 ? `${item.available} 件` : '缺货',
            hint,
            verified: true,
            binding: props.binding,
          };
        }
        case 'product.unitPriceCent': {
          const item = props.skuId ? s.authority.itemsBySku[props.skuId] : null;
          const up = computeAuthoritativeUnitPrice(item);
          if (!up) {
            return { label, value: '数据不足', hint: '规格暂不支持折算单价', verified: false, binding: props.binding };
          }
          return { label, value: up.formatted, hint: hint || item?.specKey || '', verified: true, binding: props.binding };
        }
      }
    }

    // 未声明受控 binding：若内容涉及货币/数量/库存/预算/核验结论，不信任模型字符串
    const rawVal = String(props.value || '').trim();
    if (!rawVal) return null;
    if (UNTRUSTED_METRIC_FACT_RE.test(`${label} ${rawVal}`)) {
      return null;
    }
    return {
      label,
      value: rawVal,
      hint: hint || '参考说明',
      verified: false,
    };
  }

  /**
   * 约束核验（严禁盲信模型输出的 met:true）：
   * 仅对能够基于权威状态确定性验证的约束给出 verified_met / verified_unmet，
   * 其余软性建议显式标记为 advisory（普通建议，非已核验状态）。
   */
  function verifyConstraint(c: {
    label: string;
    value: string;
    kind?: string;
    modelClaimedMet?: boolean;
  }): OmegaVerifiedConstraint {
    const bd = breakdown.value;
    const sel = selection.value;
    const text = `${c.label} ${c.value}`;

    // 1. 预算约束：严格依据当前实时选中总额与权威预算上限判定
    if (c.kind === 'budget' || /预算|元以内|不超过|单品价格/i.test(text)) {
      if (bd.budgetCent !== null) {
        const met = sel.selectedCent <= bd.budgetCent;
        return {
          label: c.label,
          value: `${formatYuan(sel.selectedCent)} / ${formatYuan(bd.budgetCent)}`,
          status: met ? 'verified_met' : 'verified_unmet',
        };
      }
      return { label: c.label, value: c.value, status: 'advisory' };
    }

    // 2. 同店自提约束
    if (c.kind === 'same_store' || /同店|同一门店|单店/i.test(text)) {
      if (sel.selectedSlotCount === 0) {
        return { label: c.label, value: '未选商品', status: 'advisory' };
      }
      return {
        label: c.label,
        value: bd.sameStore ? '已满足（同一门店）' : `跨 ${bd.merchantCount} 家门店`,
        status: bd.sameStore ? 'verified_met' : 'verified_unmet',
      };
    }

    // 3. 库存/可售约束
    if (c.kind === 'stock' || /库存|现货|有货/i.test(text)) {
      const met = !sel.hasUnavailable && !sel.hasStockConflict;
      return {
        label: c.label,
        value: met ? '当前所选库存充足' : '存在缺货或库存冲突',
        status: met ? 'verified_met' : 'verified_unmet',
      };
    }

    // 4. 其余约束（如忌口/口味等）：模型声明不可直接伪装已核验，若模型自身标 false 则显示 unmet，否则标记为 advisory
    if (c.modelClaimedMet === false) {
      return { label: c.label, value: c.value, status: 'verified_unmet' };
    }
    return { label: c.label, value: c.value, status: 'advisory' };
  }

  function dispatchAction(type: string, payload: Record<string, any> = {}): boolean {
    if (!ALLOWED_OMEGA_ACTIONS.has(type)) {
      return false;
    }
    const s = stateRef.value;

    if (type === 'toggle_select') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot || !slot.selectable) return false;
      const nextSelected =
        typeof payload.selected === 'boolean' ? payload.selected : !slot.selected;

      // SINGLE 互斥组：勾选本槽位时自动取消同组其他槽位
      if (nextSelected && slot.selectionMode === 'SINGLE' && slot.selectionGroup) {
        for (const sid of s.slotOrder) {
          const other = s.slots[sid];
          if (
            other &&
            other.slotId !== slot.slotId &&
            other.selectionMode === 'SINGLE' &&
            other.selectionGroup === slot.selectionGroup &&
            other.selected
          ) {
            other.selected = false;
            other.userModified.selected = true;
          }
        }
      }

      slot.selected = nextSelected;
      slot.userModified.selected = true;
      s.lastFeedback = '';
      triggerRef(stateRef);
      return true;
    }

    if (type === 'set_qty') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot || !slot.selectable) return false;
      const item = s.authority.itemsBySku[slot.currentSkuId];
      if (!item || !item.tradable) return false;
      const rawQty = Math.round(Number(payload.quantity));
      if (!Number.isFinite(rawQty)) return false;
      slot.quantity = Math.max(1, Math.min(Math.max(1, item.available), rawQty));
      slot.userModified.quantity = true;
      s.lastFeedback = '';
      triggerRef(stateRef);
      return true;
    }

    if (type === 'toggle_lock') {
      const slot = s.slots[String(payload.slotId || '')];
      if (!slot || !slot.selectable) return false;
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
      // 严守唯一可提交选择结果：绝不静默过滤已勾选提案外商品，绝不隐式回填 defaultSkuIds，绝不静默截断超库存数量！
      const sel = selection.value;
      if (!sel.canConfirm) {
        s.lastFeedback = sel.blockingMessage || '当前选择暂不可直接提交';
        triggerRef(stateRef);
        return false;
      }
      s.lastFeedback = '';
      callbacks.onConfirmProposal?.({
        selectedSkuIds: [...sel.selectedSkuIds],
        itemQuantities: { ...sel.itemQuantities },
        proposalId: s.authority.proposalId,
        proposalRevision: s.authority.proposalRevision,
        totalCent: sel.selectedCent,
      });
      return true;
    }

    if (type === 'requote_selection') {
      // 当用户勾选了提案外合法候选商品时，通过受控业务流程重新核价生成正式提案
      const sel = selection.value;
      if (s.streaming || sel.selectedSkuIds.length === 0 || sel.hasUnavailable || sel.hasStockConflict) {
        s.lastFeedback = sel.blockingMessage || '当前选择无法发起重新核价';
        triggerRef(stateRef);
        return false;
      }
      const parts = sel.selectedSkuIds.map((skuId) => {
        const it = s.authority.itemsBySku[skuId];
        const qty = sel.itemQuantities[skuId] || 1;
        return `${it?.title || skuId}（${qty}件）`;
      });
      const prompt = `请按我当前勾选的商品重新核价并生成可加购方案：${parts.join('、')}`;
      if (callbacks.onRequoteSelection) {
        callbacks.onRequoteSelection({
          selectedSkuIds: [...sel.selectedSkuIds],
          itemQuantities: { ...sel.itemQuantities },
          nonProposalSkuIds: [...sel.nonProposalSkuIds],
          prompt,
        });
      } else {
        callbacks.onFollowupPrompt?.(prompt);
      }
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

  return {
    messageId,
    state: stateRef,
    selection,
    breakdown,
    syncFromPayload,
    getItemForSlot,
    setActiveTab,
    resolveTrustedMetric,
    verifyConstraint,
    dispatchAction,
  };
}

export type OmegaMessageStore = ReturnType<typeof createOmegaMessageStore>;
