import '../security/zodCspInit';
import { createLibrary, createParser, defineComponent } from '@openuidev/lang-core';
import {
  OMEGA_ALL_COMPONENT_NAMES,
  OMEGA_ALLOWED_COMPONENT_SET,
  OMEGA_COMPONENT_SCHEMAS,
  OMEGA_PRODUCT_ROLES,
  OMEGA_SELECTION_MODES,
  OMEGA_TRUSTED_METRIC_BINDINGS,
  type OmegaComponentName,
  type OmegaProductRole,
  type OmegaSelectionMode,
  type OmegaTrustedMetricBinding,
} from './catalogSpec';
import {
  createSecurityAudit,
  FORBIDDEN_COMPONENT_NAMES,
  isSafeSkuId,
  OMEGA_LIMITS,
  preValidateOpenUiSource,
  sanitizeBadgeLabel,
  sanitizeText,
  stripUntrustedProps,
  type AuthoritySanitizeAudit,
} from '../security/guardrails';

export interface OmegaSafeNode {
  id: string;
  type: OmegaComponentName;
  props: Record<string, any>;
  children: OmegaSafeNode[];
  tabs?: Array<{ label: string; content: OmegaSafeNode | null }>;
  partial?: boolean;
}

const PRODUCT_ROLE_SET: ReadonlySet<string> = new Set(OMEGA_PRODUCT_ROLES);
const SELECTION_MODE_SET: ReadonlySet<string> = new Set(OMEGA_SELECTION_MODES);
const TRUSTED_METRIC_BINDING_SET: ReadonlySet<string> = new Set(OMEGA_TRUSTED_METRIC_BINDINGS);

function parseProductRole(raw: unknown): OmegaProductRole | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  return PRODUCT_ROLE_SET.has(upper) ? (upper as OmegaProductRole) : undefined;
}

function parseSelectionMode(raw: unknown): OmegaSelectionMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  return SELECTION_MODE_SET.has(upper) ? (upper as OmegaSelectionMode) : undefined;
}

function parseTrustedBinding(raw: unknown): OmegaTrustedMetricBinding | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return TRUSTED_METRIC_BINDING_SET.has(trimmed)
    ? (trimmed as OmegaTrustedMetricBinding)
    : undefined;
}

export interface ExtractedSlotSeed {
  slotId: string;
  skuId: string;
  quantity: number;
  locked: boolean;
  reason: string;
  badge: string;
  groupTitle?: string;
  role?: OmegaProductRole;
  selectionGroup?: string;
  selectionMode?: OmegaSelectionMode;
  declaredOrder: number;
}

export interface OmegaParseResult {
  root: OmegaSafeNode | null;
  nodeCount: number;
  maxDepth: number;
  droppedNodes: number;
  parseErrors: string[];
  parseDurationMs: number;
  audit: AuthoritySanitizeAudit;
  slotSeeds: ExtractedSlotSeed[];
  referencedSkuIds: string[];
  referencedDocIds: string[];
  declaredBudgetCent: number | null;
  declaredHeadcount: number | null;
}

const omegaLibrary = createLibrary({
  root: 'Stack',
  components: OMEGA_ALL_COMPONENT_NAMES.map((name) =>
    defineComponent({
      name,
      description: `Campus GenUI Omega component: ${name}`,
      component: null,
      props: OMEGA_COMPONENT_SCHEMAS[name] as any,
    }),
  ),
});

const sharedParser = createParser(omegaLibrary.toJSONSchema());

function isElementNodeLike(
  v: unknown,
): v is { type: 'element'; typeName: string; props?: Record<string, any>; partial?: boolean } {
  return Boolean(
    v &&
    typeof v === 'object' &&
    (v as any).type === 'element' &&
    typeof (v as any).typeName === 'string',
  );
}

/**
 * 生产级 OpenUI Core 解析与中央预渲染安全门禁：
 * 1. 解析前：字符/UTF-8 字节/行数/语句数/DAG 静态展开预检（防 DoS 与原型污染）；
 * 2. 解析中：复用 `@openuidev/lang-core@1.3.1` 词法与流式 `autoClose`；
 * 3. 解析后：单点递归校验白名单、深度（<=8）、节点数（<=64）、访问数（<=256）、剔除不可信交易字段，
 *    并为每一个商品展示位置分配稳定 `slotId`（同一 SKU 多处出现互不覆盖）。
 */
export function parseOpenUiOmega(rawSource: string, complete: boolean): OmegaParseResult {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const audit = createSecurityAudit();
  const parseErrors: string[] = [];

  const pre = preValidateOpenUiSource(rawSource);
  if (!pre.ok) {
    return {
      root: null,
      nodeCount: 0,
      maxDepth: 0,
      droppedNodes: 0,
      parseErrors: pre.errors,
      parseDurationMs: Number(
        ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(3),
      ),
      audit,
      slotSeeds: [],
      referencedSkuIds: [],
      referencedDocIds: [],
      declaredBudgetCent: null,
      declaredHeadcount: null,
    };
  }

  let parsedRaw: any;
  try {
    parsedRaw = sharedParser.parse(pre.sanitizedSource);
  } catch (err: any) {
    parseErrors.push(
      `OPENUI_PARSE_EXCEPTION:${sanitizeText(err?.message || String(err), 120, 'parse_error')}`,
    );
    return {
      root: null,
      nodeCount: 0,
      maxDepth: 0,
      droppedNodes: 0,
      parseErrors,
      parseDurationMs: Number(
        ((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(3),
      ),
      audit,
      slotSeeds: [],
      referencedSkuIds: [],
      referencedDocIds: [],
      declaredBudgetCent: null,
      declaredHeadcount: null,
    };
  }

  let droppedNodes = 0;
  if (Array.isArray(parsedRaw?.meta?.errors)) {
    for (const e of parsedRaw.meta.errors.slice(0, 12)) {
      const code = sanitizeText(e?.code || 'err', 32);
      if (code === 'unknown-component' || code === 'unknown_component') {
        droppedNodes += 1;
        audit.droppedComponents += 1;
      }
      if (complete || code === 'unknown-component') {
        parseErrors.push(`OPENUI_META:${code}:${sanitizeText(e?.message || '', 80)}`);
      }
    }
  }

  let nodeCount = 0;
  let maxDepth = 0;
  let totalVisits = 0;
  let slotSeq = 0;
  const slotSeeds: ExtractedSlotSeed[] = [];
  const skuRefSet = new Set<string>();
  const docRefSet = new Set<string>();
  let declaredBudgetCent: number | null = null;
  let declaredHeadcount: number | null = null;
  const activeStack = new Set<object>();

  const allocateSlotId = (prefix: string) => {
    const id = `${prefix}-${slotSeq}`;
    slotSeq += 1;
    return id;
  };

  const walk = (rawNode: unknown, depth: number, pathKey: string): OmegaSafeNode | null => {
    totalVisits += 1;
    if (totalVisits > OMEGA_LIMITS.MAX_VISITS) {
      droppedNodes += 1;
      audit.droppedComponents += 1;
      if (!parseErrors.includes('VISIT_BUDGET_EXCEEDED')) parseErrors.push('VISIT_BUDGET_EXCEEDED');
      return null;
    }
    if (!isElementNodeLike(rawNode)) return null;
    if (activeStack.has(rawNode)) {
      droppedNodes += 1;
      audit.droppedComponents += 1;
      parseErrors.push(`RUNTIME_CYCLE:${rawNode.typeName}`);
      return null;
    }
    if (depth > OMEGA_LIMITS.MAX_DEPTH) {
      droppedNodes += 1;
      audit.droppedComponents += 1;
      parseErrors.push(`DEPTH_EXCEEDED:${rawNode.typeName}`);
      return null;
    }
    if (nodeCount >= OMEGA_LIMITS.MAX_NODES) {
      droppedNodes += 1;
      audit.droppedComponents += 1;
      if (!parseErrors.includes('NODE_BUDGET_EXCEEDED')) parseErrors.push('NODE_BUDGET_EXCEEDED');
      return null;
    }

    const typeName = String(rawNode.typeName || '');
    if (FORBIDDEN_COMPONENT_NAMES.has(typeName) || !OMEGA_ALLOWED_COMPONENT_SET.has(typeName)) {
      droppedNodes += 1;
      audit.droppedComponents += 1;
      parseErrors.push(`FORBIDDEN_OR_UNKNOWN_COMPONENT:${sanitizeText(typeName, 40, 'unknown')}`);
      return null;
    }

    activeStack.add(rawNode);
    nodeCount += 1;
    if (depth > maxDepth) maxDepth = depth;

    const rawProps = rawNode.props && typeof rawNode.props === 'object' ? rawNode.props : {};
    const safeProps = (stripUntrustedProps(rawProps, audit) || {}) as Record<string, any>;
    const children: OmegaSafeNode[] = [];
    let tabs: Array<{ label: string; content: OmegaSafeNode | null }> | undefined;

    // 递归遍历容器子节点（保留原始节点引用以区分 ElementNode）
    if (Array.isArray(rawProps.children)) {
      for (let i = 0; i < Math.min(rawProps.children.length, 24); i += 1) {
        const child = walk(rawProps.children[i], depth + 1, `${pathKey}.${i}`);
        if (child) children.push(child);
      }
      delete safeProps.children;
    }

    // Tabs 特殊处理：每个 tab 包含 label + 独立子树 content
    if (typeName === 'Tabs' && Array.isArray(rawProps.tabs)) {
      tabs = [];
      for (let i = 0; i < Math.min(rawProps.tabs.length, OMEGA_LIMITS.MAX_TABS); i += 1) {
        const t = rawProps.tabs[i];
        if (!t || typeof t !== 'object') continue;
        const label = sanitizeText(t.label, 24, `方案 ${i + 1}`);
        const content = isElementNodeLike(t.content)
          ? walk(t.content, depth + 1, `${pathKey}.tab${i}`)
          : Array.isArray(t.content)
            ? {
                id: `${pathKey}.tab${i}.stack`,
                type: 'Stack' as OmegaComponentName,
                props: { gap: 'md' },
                children: t.content
                  .slice(0, 12)
                  .map((c: unknown, ci: number) => walk(c, depth + 2, `${pathKey}.tab${i}.${ci}`))
                  .filter(Boolean) as OmegaSafeNode[],
              }
            : null;
        tabs.push({ label, content });
      }
      delete safeProps.tabs;
    }

    // 业务组件属性清洗与稳定 slotId 分配
    if (typeName === 'ProductCard') {
      const skuId = isSafeSkuId(safeProps.skuId) ? safeProps.skuId.trim() : '';
      if (!skuId) {
        activeStack.delete(rawNode);
        droppedNodes += 1;
        audit.droppedComponents += 1;
        parseErrors.push('INVALID_PRODUCT_CARD_SKU');
        return null;
      }
      skuRefSet.add(skuId);
      const slotId = allocateSlotId('slot');
      const qty = Math.max(1, Math.min(99, Math.round(Number(safeProps.quantity) || 1)));
      const locked = Boolean(safeProps.locked);
      const reason = sanitizeText(safeProps.reason, OMEGA_LIMITS.MAX_REASON_CHARS, '');
      const badge = sanitizeBadgeLabel(safeProps.badge);
      const role = parseProductRole(safeProps.role);
      const selectionGroup = sanitizeText(safeProps.selectionGroup, 32, '') || undefined;
      const selectionMode = parseSelectionMode(safeProps.selectionMode);
      slotSeeds.push({
        slotId,
        skuId,
        quantity: qty,
        locked,
        reason,
        badge,
        role,
        selectionGroup,
        selectionMode,
        declaredOrder: slotSeeds.length,
      });
      safeProps.skuId = skuId;
      safeProps.slotId = slotId;
      safeProps.reason = reason;
      safeProps.badge = badge;
      safeProps.quantity = qty;
      safeProps.locked = locked;
      if (role) safeProps.role = role;
      if (selectionGroup) safeProps.selectionGroup = selectionGroup;
      if (selectionMode) safeProps.selectionMode = selectionMode;
    } else if (typeName === 'ProductShelf' || typeName === 'ProductGroup') {
      const rawIds: unknown[] = Array.isArray(safeProps.skuIds) ? safeProps.skuIds : [];
      const cleanIds = [...new Set(rawIds.filter(isSafeSkuId).map((s) => s.trim()))].slice(
        0,
        OMEGA_LIMITS.MAX_ITEMS_PER_LIST,
      );
      const quantities =
        safeProps.quantities && typeof safeProps.quantities === 'object'
          ? safeProps.quantities
          : {};
      const reasons =
        safeProps.reasons && typeof safeProps.reasons === 'object' ? safeProps.reasons : {};
      const badges =
        safeProps.badges && typeof safeProps.badges === 'object' ? safeProps.badges : {};
      const rolesMap =
        safeProps.roles && typeof safeProps.roles === 'object' ? safeProps.roles : {};
      const containerRole = parseProductRole(safeProps.role);
      const containerMode = parseSelectionMode(safeProps.selectionMode);
      const containerGroup =
        sanitizeText(safeProps.selectionGroup, 32, '') ||
        (containerMode === 'SINGLE' ? `grp-${pathKey}` : undefined);
      const lockedSet = new Set(
        Array.isArray(safeProps.lockedSkuIds)
          ? safeProps.lockedSkuIds.filter(isSafeSkuId).map((s: string) => s.trim())
          : [],
      );
      const groupTitle = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '');
      const slotIds: string[] = [];
      for (const skuId of cleanIds) {
        skuRefSet.add(skuId);
        const slotId = allocateSlotId('slot');
        slotIds.push(slotId);
        const qty = Math.max(1, Math.min(99, Math.round(Number(quantities[skuId]) || 1)));
        const role = parseProductRole(rolesMap[skuId]) || containerRole;
        slotSeeds.push({
          slotId,
          skuId,
          quantity: qty,
          locked: lockedSet.has(skuId),
          reason: sanitizeText(reasons[skuId], OMEGA_LIMITS.MAX_REASON_CHARS, ''),
          badge: sanitizeBadgeLabel(badges[skuId]),
          groupTitle: typeName === 'ProductGroup' ? groupTitle : undefined,
          role,
          selectionGroup: containerGroup,
          selectionMode: containerMode,
          declaredOrder: slotSeeds.length,
        });
      }
      safeProps.title = groupTitle;
      safeProps.subtitle = sanitizeText(safeProps.subtitle, 100, '');
      safeProps.skuIds = cleanIds;
      safeProps.slotIds = slotIds;
      if (containerRole) safeProps.role = containerRole;
      if (containerMode) safeProps.selectionMode = containerMode;
      if (containerGroup) safeProps.selectionGroup = containerGroup;
    } else if (typeName === 'CompareGrid') {
      const rawIds: unknown[] = Array.isArray(safeProps.skuIds) ? safeProps.skuIds : [];
      const cleanIds = [...new Set(rawIds.filter(isSafeSkuId).map((s) => s.trim()))].slice(0, 6);
      for (const skuId of cleanIds) skuRefSet.add(skuId);
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '');
      safeProps.skuIds = cleanIds;
      safeProps.dimensions = Array.isArray(safeProps.dimensions)
        ? safeProps.dimensions
            .map((d: unknown) => sanitizeText(d, 24, ''))
            .filter(Boolean)
            .slice(0, 6)
        : ['单价', '折合单价', '规格', '门店', '库存'];
      safeProps.winnerSkuId = isSafeSkuId(safeProps.winnerSkuId)
        ? safeProps.winnerSkuId.trim()
        : '';
    } else if (typeName === 'BudgetPanel') {
      const rawBudget = Number(rawProps.budgetCent);
      if (Number.isFinite(rawBudget) && rawBudget > 0 && rawBudget <= 10_000_000) {
        declaredBudgetCent = Math.round(rawBudget);
        safeProps.budgetCent = declaredBudgetCent;
      }
      const rawHeadcount = Number(rawProps.headcount);
      if (Number.isFinite(rawHeadcount) && rawHeadcount >= 1 && rawHeadcount <= 99) {
        declaredHeadcount = Math.round(rawHeadcount);
        safeProps.headcount = declaredHeadcount;
      }
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '预算进度');
      safeProps.allowAdjust = safeProps.allowAdjust !== false;
    } else if (typeName === 'Citation') {
      const rawDocs: unknown[] = Array.isArray(safeProps.documentIds) ? safeProps.documentIds : [];
      const cleanDocs = [...new Set(rawDocs.filter(isSafeSkuId).map((d) => d.trim()))].slice(0, 10);
      for (const docId of cleanDocs) docRefSet.add(docId);
      safeProps.title = sanitizeText(
        safeProps.title,
        OMEGA_LIMITS.MAX_TITLE_CHARS,
        '规则与服务依据',
      );
      safeProps.documentIds = cleanDocs;
    } else if (typeName === 'Notice') {
      const tone = ['info', 'warning', 'error', 'success'].includes(String(safeProps.tone || ''))
        ? String(safeProps.tone)
        : 'info';
      safeProps.tone = tone;
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '提示');
      safeProps.detail = sanitizeText(safeProps.detail, OMEGA_LIMITS.MAX_TEXT_CHARS, '');
    } else if (typeName === 'Heading') {
      safeProps.text = sanitizeText(safeProps.text, 80, '');
      const lvl = Number(safeProps.level);
      safeProps.level = lvl >= 2 && lvl <= 4 ? Math.round(lvl) : 3;
    } else if (typeName === 'Text') {
      safeProps.content = sanitizeText(safeProps.content, OMEGA_LIMITS.MAX_TEXT_CHARS, '');
      safeProps.tone = ['default', 'muted', 'emphasis'].includes(String(safeProps.tone || ''))
        ? String(safeProps.tone)
        : 'default';
    } else if (typeName === 'Badge') {
      safeProps.label = sanitizeBadgeLabel(safeProps.label);
      safeProps.tone = ['neutral', 'primary', 'success', 'warning', 'danger'].includes(
        String(safeProps.tone || ''),
      )
        ? String(safeProps.tone)
        : 'neutral';
    } else if (typeName === 'Metric') {
      safeProps.label = sanitizeText(safeProps.label, 32, '');
      safeProps.value = sanitizeText(safeProps.value, 32, '');
      safeProps.hint = sanitizeText(safeProps.hint, 64, '');
      const binding = parseTrustedBinding(safeProps.binding);
      if (binding) {
        safeProps.binding = binding;
      } else {
        delete safeProps.binding;
      }
      if (isSafeSkuId(safeProps.skuId)) {
        safeProps.skuId = safeProps.skuId.trim();
        skuRefSet.add(safeProps.skuId);
      } else {
        delete safeProps.skuId;
      }
      const rawHeadcount = Number(safeProps.headcount);
      if (Number.isFinite(rawHeadcount) && rawHeadcount >= 1 && rawHeadcount <= 99) {
        safeProps.headcount = Math.round(rawHeadcount);
        if (declaredHeadcount === null) declaredHeadcount = safeProps.headcount;
      } else {
        delete safeProps.headcount;
      }
    } else if (typeName === 'Progress') {
      safeProps.label = sanitizeText(safeProps.label, 48, '');
      safeProps.hint = sanitizeText(safeProps.hint, 64, '');
    } else if (typeName === 'Section' || typeName === 'Group') {
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '');
      safeProps.subtitle = sanitizeText(safeProps.subtitle, 100, '');
      safeProps.description = sanitizeText(safeProps.description, 140, '');
    } else if (typeName === 'Divider') {
      safeProps.label = sanitizeText(safeProps.label, 32, '');
    } else if (typeName === 'ConstraintSummary') {
      safeProps.title = sanitizeText(
        safeProps.title,
        OMEGA_LIMITS.MAX_TITLE_CHARS,
        '已应用筛选条件',
      );
      safeProps.constraints = Array.isArray(safeProps.constraints)
        ? safeProps.constraints
            .slice(0, 8)
            .map((c: any) => ({
              label: sanitizeText(c?.label, 24, ''),
              value: sanitizeText(c?.value, 48, ''),
              modelClaimedMet: typeof c?.met === 'boolean' ? c.met : undefined,
              kind: ['budget', 'same_store', 'headcount', 'dietary', 'stock', 'other'].includes(
                String(c?.kind || ''),
              )
                ? String(c.kind)
                : 'other',
            }))
            .filter((c: any) => c.label && c.value)
        : [];
    } else if (typeName === 'ClarifySelector') {
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '补充你的偏好');
      safeProps.groups = Array.isArray(safeProps.groups)
        ? safeProps.groups
            .slice(0, 4)
            .map((g: any, gi: number) => ({
              key: sanitizeText(g?.key, 24, `group-${gi}`),
              label: sanitizeText(g?.label, 24, '偏好'),
              options: Array.isArray(g?.options)
                ? g.options
                    .slice(0, 6)
                    .map((o: any) => ({
                      label: sanitizeText(o?.label, 28, ''),
                      value: sanitizeText(o?.value || o?.prompt || o?.label, 64, ''),
                      prompt: sanitizeText(o?.prompt || o?.value || o?.label, 80, ''),
                    }))
                    .filter((o: any) => o.label)
                : [],
            }))
            .filter((g: any) => g.options.length > 0)
        : [];
    } else if (typeName === 'ProposalSummary') {
      safeProps.title = sanitizeText(safeProps.title, OMEGA_LIMITS.MAX_TITLE_CHARS, '当前方案汇总');
      safeProps.note = sanitizeText(safeProps.note, 140, '');
    } else if (typeName === 'ActionBar') {
      safeProps.confirmLabel = sanitizeText(safeProps.confirmLabel, 32, '确认方案并加入购物车');
      safeProps.showSameStoreToggle = Boolean(safeProps.showSameStoreToggle);
      safeProps.followups = Array.isArray(safeProps.followups)
        ? safeProps.followups
            .map((f: unknown) => sanitizeText(f, 48, ''))
            .filter(Boolean)
            .slice(0, OMEGA_LIMITS.MAX_FOLLOWUPS)
        : [];
    } else if (typeName === 'ChoiceGroup') {
      safeProps.label = sanitizeText(safeProps.label, 32, '快捷调整');
      safeProps.options = Array.isArray(safeProps.options)
        ? safeProps.options
            .slice(0, 6)
            .map((o: any) => ({
              label: sanitizeText(o?.label, 28, ''),
              prompt: sanitizeText(o?.prompt || o?.label, 80, ''),
            }))
            .filter((o: any) => o.label)
        : [];
    } else if (typeName === 'Toggle') {
      safeProps.label = sanitizeText(safeProps.label, 32, '');
      safeProps.setting = safeProps.setting === 'diffOnly' ? 'diffOnly' : 'sameStoreOnly';
    }

    activeStack.delete(rawNode);
    return {
      id: pathKey,
      type: typeName as OmegaComponentName,
      props: safeProps,
      children,
      ...(tabs ? { tabs } : {}),
      partial: Boolean(rawNode.partial),
    };
  };

  const root = walk(parsedRaw?.root, 1, 'n0');
  const duration = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;

  return {
    root,
    nodeCount,
    maxDepth,
    droppedNodes,
    parseErrors,
    parseDurationMs: Number(duration.toFixed(3)),
    audit,
    slotSeeds,
    referencedSkuIds: [...skuRefSet],
    referencedDocIds: [...docRefSet],
    declaredBudgetCent,
    declaredHeadcount,
  };
}
