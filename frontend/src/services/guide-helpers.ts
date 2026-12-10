/**
 * AI 智能导购 GenUI 纯前端展示辅助模块（纯节点安全渲染、零副作用、可全量单测）。
 * 只做文本分词、预算进度计算、门店聚合、追问建议与核验步骤映射，不承载交易或权限规则。
 */

export interface RichInlineSegment {
  kind: 'text' | 'bold' | 'price';
  text: string;
}

export interface RichBlock {
  kind: 'knowledge' | 'bullet' | 'paragraph';
  marker?: string;
  raw: string;
  segments: RichInlineSegment[];
}

export interface BudgetProgress {
  active: boolean;
  budgetCent: number;
  selectedCent: number;
  remainingCent: number;
  ratio: number;
  overBudget: boolean;
}

export interface StoreSummary {
  storeCount: number;
  storeNames: string[];
  multiStore: boolean;
  dominantStoreName: string;
}

export interface VerificationStep {
  id: 'recall' | 'verifying' | 'generating';
  label: string;
  state: 'done' | 'active' | 'pending';
}

export interface FollowUpChip {
  label: string;
  query: string;
  icon: string;
}

const PRICE_OR_BOLD_RE = /(\*\*[^*\n]{1,80}\*\*|[¥￥]\s?\d+(?:\.\d{1,2})?)/g;
const BULLET_LINE_RE = /^([-•*]|(?:\d{1,2})[.、）)])\s+(.+)$/;

/**
 * 将单行文本安全拆分为普通文本、加粗词与金额高亮片段，全部交由模板文本插值渲染。
 */
export function parseRichInlineSegments(text: string): RichInlineSegment[] {
  const source = String(text || '');
  if (!source) return [];
  const result: RichInlineSegment[] = [];
  let cursor = 0;
  for (const match of source.matchAll(PRICE_OR_BOLD_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > cursor) {
      result.push({ kind: 'text', text: source.slice(cursor, index) });
    }
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      result.push({ kind: 'bold', text: token.slice(2, -2) });
    } else {
      result.push({ kind: 'price', text: token.replace(/\s+/g, '') });
    }
    cursor = index + token.length;
  }
  if (cursor < source.length) {
    result.push({ kind: 'text', text: source.slice(cursor) });
  }
  return result.length ? result : [{ kind: 'text', text: source }];
}

/**
 * 将 AI 回答拆分为结构化段落/条目/知识来源块，并过滤多余模板尾注。
 */
export function parseRichBlocks(content: string): RichBlock[] {
  const rawLines = String(content || '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const cleaned = rawLines.filter(
    (line) =>
      !line.startsWith('确认后只加入购物车') && !line.startsWith('根据当前允许访问的知识资料'),
  );
  const lines = cleaned.length > 0 ? cleaned : rawLines;
  return lines.map((line) => {
    if (line.startsWith('《')) {
      return {
        kind: 'knowledge',
        raw: line,
        segments: parseRichInlineSegments(line),
      };
    }
    const bulletMatch = line.match(BULLET_LINE_RE);
    if (bulletMatch) {
      const marker = bulletMatch[1];
      const body = bulletMatch[2].trim();
      return {
        kind: 'bullet',
        marker: marker === '-' || marker === '*' || marker === '•' ? '•' : marker,
        raw: body,
        segments: parseRichInlineSegments(body),
      };
    }
    return {
      kind: 'paragraph',
      raw: line,
      segments: parseRichInlineSegments(line),
    };
  });
}

/**
 * 当后端未返回显式 budgetMaxCent（如预览模式或历史消息）时，从用户提问中提取预算上限（分）。
 */
export function extractBudgetCentFromText(text?: string | null): number | null {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const patterns = [
    /(?:预算|不超过|最多|控制在|限制在|以内|内)\s*[¥￥]?\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:元|块|rmb|RMB)?/,
    /[¥￥]?\s*(\d{1,4}(?:\.\d{1,2})?)\s*(?:元|块)\s*(?:以内|以下|内|左右|预算)/,
  ];
  for (const regex of patterns) {
    const hit = raw.match(regex);
    if (hit && hit[1]) {
      const yuan = Number(hit[1]);
      if (Number.isFinite(yuan) && yuan >= 1 && yuan <= 5000) {
        return Math.round(yuan * 100);
      }
    }
  }
  return null;
}

/**
 * 计算实时预算进度条指标。
 */
export function computeBudgetProgress(
  selectedCent: number,
  budgetMaxCent?: number | null,
): BudgetProgress {
  const budgetCent = Number(budgetMaxCent || 0);
  const safeSelected = Math.max(0, Number(selectedCent || 0));
  if (!Number.isFinite(budgetCent) || budgetCent <= 0) {
    return {
      active: false,
      budgetCent: 0,
      selectedCent: safeSelected,
      remainingCent: 0,
      ratio: 0,
      overBudget: false,
    };
  }
  const remainingCent = budgetCent - safeSelected;
  const ratio = Math.min(100, Math.round((safeSelected / budgetCent) * 100));
  return {
    active: true,
    budgetCent,
    selectedCent: safeSelected,
    remainingCent,
    ratio,
    overBudget: safeSelected > budgetCent,
  };
}

/**
 * 统计当前勾选（或全部）推荐商品涉及的校内自提门店，识别跨店取货场景。
 */
export function summarizeProposalStores(
  items: Array<{ merchantId?: string; merchantName?: string }>,
  resolveStoreName: (merchantId?: string) => string,
): StoreSummary {
  const counts = new Map<string, { name: string; count: number }>();
  for (const item of items || []) {
    const key = String(item.merchantId || item.merchantName || 'campus-default');
    const name =
      String(item.merchantName || '').trim() ||
      (item.merchantId ? resolveStoreName(item.merchantId) : '') ||
      '校内自提点';
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, { name, count: 1 });
    }
  }
  const entries = [...counts.values()].sort((a, b) => b.count - a.count);
  return {
    storeCount: entries.length,
    storeNames: entries.map((e) => e.name),
    multiStore: entries.length >= 2,
    dominantStoreName: entries[0]?.name || '',
  };
}

/**
 * 将提案报价有效期格式化为友好的剩余分钟提示。
 */
export function formatExpiryHint(expiresAt?: string | null, nowMs = Date.now()): string {
  if (!expiresAt) return '';
  const ts = new Date(expiresAt).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.ceil((ts - nowMs) / 60000);
  if (diffMin <= 0) return '报价已过期，建议重新咨询';
  if (diffMin === 1) return '实时报价有效 · 约 1 分钟内可加购';
  return `实时报价有效 · 约 ${diffMin} 分钟内可加购`;
}

/**
 * 将后端商品详情不可用原因码转为自然中文提示。
 */
export function formatUnavailableReason(reason?: string | null): string {
  const code = String(reason || '')
    .trim()
    .toUpperCase();
  if (code === 'MERCHANT_INACTIVE') return '门店暂歇';
  if (code === 'PRODUCT_UNAVAILABLE') return '商品已下架';
  if (code === 'SKU_UNAVAILABLE') return '该规格停售';
  if (code === 'OUT_OF_STOCK') return '暂时缺货';
  return '暂无详情';
}

/**
 * 映射 SSE 流式阶段到统一的 3 步实时核验进度条。
 */
export function resolveVerificationSteps(
  stage: string,
  thinking: boolean,
  hasPreviewItems = false,
): VerificationStep[] {
  if (!thinking) {
    return [
      { id: 'recall', label: '语义召回校内现货', state: 'done' },
      { id: 'verifying', label: '核验实时价格与库存', state: 'done' },
      { id: 'generating', label: '生成可加购方案', state: 'done' },
    ];
  }
  const normalized = String(stage || '')
    .trim()
    .toLowerCase();
  const isGenerating =
    normalized === 'generating' || normalized === 'generation' || normalized === 'answering';
  const isVerifying =
    normalized === 'verifying' || normalized === 'verification' || normalized === 'revalidating';

  if (isGenerating || hasPreviewItems) {
    return [
      { id: 'recall', label: '语义召回校内现货', state: 'done' },
      { id: 'verifying', label: '核验实时价格与库存', state: hasPreviewItems ? 'done' : 'done' },
      { id: 'generating', label: '生成可加购方案', state: 'active' },
    ];
  }
  if (isVerifying) {
    return [
      { id: 'recall', label: '语义召回校内现货', state: 'done' },
      { id: 'verifying', label: '核验实时价格与库存', state: 'active' },
      { id: 'generating', label: '生成可加购方案', state: 'pending' },
    ];
  }
  return [
    { id: 'recall', label: '语义召回校内现货', state: 'active' },
    { id: 'verifying', label: '核验实时价格与库存', state: 'pending' },
    { id: 'generating', label: '生成可加购方案', state: 'pending' },
  ];
}

/**
 * 识别当前回答是否属于“我的订单 / 取件码进度查询”，便于提供直达订单页卡片。
 */
export function isOrderInquiryAnswer(question?: string, answer?: string): boolean {
  const q = String(question || '');
  const a = String(answer || '');
  const qHit =
    /(我的订单|查订单|订单.*进度|订单.*备|取餐进度|取货进度|备好货|待自提|取件码是多少|查看订单)/.test(
      q,
    );
  const aHit = /(您的订单|你的订单|暂无.*订单|订单号)/.test(a);
  return qHit || aHit;
}

/**
 * 结合当前回答与提案上下文生成 3–4 个零打字快捷追问胶囊。
 */
export function buildFollowUpChips(options: {
  lastQuestion?: string;
  lastAnswer?: string;
  hasProposal: boolean;
  multiStore: boolean;
  budgetCent?: number | null;
  isOrderInquiry: boolean;
}): FollowUpChip[] {
  const { hasProposal, multiStore, budgetCent, isOrderInquiry } = options;
  if (hasProposal) {
    const chips: FollowUpChip[] = [];
    if (budgetCent && budgetCent >= 1500) {
      const nextYuan = Math.max(10, Math.round(budgetCent / 100) - 5);
      chips.push({
        label: `预算降到 ${nextYuan} 元内`,
        icon: 'sparkles',
        query: `预算控制在${nextYuan}元以内，帮我重新搭一套更省钱的校内现货方案`,
      });
    } else {
      chips.push({
        label: '再便宜 5 元',
        icon: 'sparkles',
        query: '有没有总价更便宜 5 元左右的替代搭配？',
      });
    }
    if (multiStore) {
      chips.push({
        label: '换成同店自提',
        icon: 'store',
        query: '请帮我换成同一家校内自提点的现货搭配，方便我一次取完',
      });
    } else {
      chips.push({
        label: '加一瓶无糖饮品',
        icon: 'plus',
        query: '在当前搭配基础上，再帮我加一瓶无糖或低糖提神饮品',
      });
    }
    chips.push({
      label: 'PK 对比参数与价格',
      icon: 'shield',
      query: '预算30元以内，帮我推荐并对比泡面和无糖乌龙茶的规格和价格',
    });
    return chips.slice(0, 4);
  }

  if (isOrderInquiry) {
    return [
      {
        label: '自提几点关门？',
        icon: 'clock',
        query: '校内自提点一般营业到几点，超时未取怎么处理？',
      },
      {
        label: '20元内顺手带点零食',
        icon: 'sparkles',
        query: '顺便帮我推荐 20 元以内到店自提的热门零食或饮品',
      },
      {
        label: '怎么申请售后退款？',
        icon: 'shield',
        query: '未取货或商品有问题的话，怎么申请退款售后？',
      },
    ];
  }

  return [
    {
      label: '30元内熬夜夜宵',
      icon: 'flame',
      query: '预算30元以内，帮我配一套熬夜复习夜宵，优先同一家自提点现货',
    },
    {
      label: '20元内无糖提神',
      icon: 'clock',
      query: '预算20元以内推荐无糖乌龙茶或美式咖啡',
    },
    {
      label: '宿舍常备补给',
      icon: 'cart',
      query: '推荐宿舍常备抽纸和纯牛奶，预算40元以内',
    },
  ];
}

/**
 * 将用户选中的结构化约束胶囊合并到提问文本中（避免重复拼接，不污染输入框）。
 */
export function applyStructuredConstraints(
  rawQuestion: string,
  options: { budgetCent?: number | null; sameStoreOnly?: boolean },
): string {
  const base = String(rawQuestion || '').trim();
  if (!base) return '';
  const suffixes: string[] = [];
  if (options.budgetCent && options.budgetCent > 0 && !extractBudgetCentFromText(base)) {
    suffixes.push(`预算${Math.round(options.budgetCent / 100)}元以内`);
  }
  if (options.sameStoreOnly && !/(同店|同一家|同一门店)/.test(base)) {
    suffixes.push('优先同一家校内自提点现货');
  }
  if (!suffixes.length) return base;
  const joined = `${base}（${suffixes.join('，')}）`;
  return joined.length <= 500 ? joined : base;
}

/**
 * 为底部结构化条件胶囊（20元内/30元内/50元内/同店自提）生成即时触发的真实导购提问：
 * - 当输入框为空且刚有上下文对话时，立刻按新条件重筛/重配上一轮需求；
 * - 当输入框为空且处于新对话时，立刻按该条件生成校内现货推荐。
 */
export function buildConstraintActionQuery(options: {
  trigger: 'budget' | 'sameStore';
  budgetCent?: number | null;
  sameStoreOnly?: boolean;
  hasContext?: boolean;
}): string {
  const yuan =
    options.budgetCent && options.budgetCent > 0 ? Math.round(options.budgetCent / 100) : null;
  const sameStore = Boolean(options.sameStoreOnly);

  if (options.hasContext) {
    if (options.trigger === 'budget' && yuan) {
      return sameStore
        ? `结合上一轮需求，把预算控制在${yuan}元以内，并优先同一家校内自提点的现货重新推荐`
        : `结合上一轮需求，把预算控制在${yuan}元以内，重新推荐校内现货搭配`;
    }
    if (options.trigger === 'sameStore' && sameStore) {
      return yuan
        ? `结合上一轮需求，换成同一家校内自提点的现货，预算控制在${yuan}元以内重新推荐`
        : '结合上一轮需求，请换成同一家校内自提点的现货重新推荐，方便一次取完';
    }
  }

  if (options.trigger === 'budget' && yuan) {
    return sameStore
      ? `预算${yuan}元以内，帮我推荐同一家校内自提点可一次取完的现货搭配`
      : `预算${yuan}元以内，帮我推荐高性价比的校内现货饮品或零食搭配`;
  }
  if (options.trigger === 'sameStore' && sameStore) {
    return yuan
      ? `预算${yuan}元以内，帮我推荐同一家校内自提点可一次取完的热门现货搭配`
      : '帮我推荐同一家校内自提点可一次取完的热门校内现货搭配';
  }
  return '';
}

/* ==========================================================================
   Generative UI (GenUI) 动态组件协议与意图编排器
   按每轮对话意图 + 实时核验数据，动态决定在对话流内部挂载哪些交互组件：
   - comparison 意图 -> proposal_deck 自动以 PK 对比矩阵形态展开
   - order 意图 -> order_status_cards 直出真实订单状态与自提入口卡
   - ambiguous/empty 意图 -> clarify_selector 直出可交互偏好选择卡片
   ========================================================================== */

export type GenUiProposalViewMode = 'cards' | 'compare';

export interface ClarifyGroup {
  key: 'budget' | 'scene' | 'taste';
  label: string;
  options: Array<{ label: string; value: string }>;
}

export const CLARIFY_PREFERENCE_GROUPS: ClarifyGroup[] = [
  {
    key: 'budget',
    label: '预算上限',
    options: [
      { label: '15元内', value: '预算15元以内' },
      { label: '20元内', value: '预算20元以内' },
      { label: '30元内', value: '预算30元以内' },
      { label: '50元内', value: '预算50元以内' },
    ],
  },
  {
    key: 'scene',
    label: '消费场景',
    options: [
      { label: '熬夜泡面夜宵', value: '泡面和无糖乌龙茶' },
      { label: '早八咖啡提神', value: '咖啡或无糖茶饮' },
      { label: '宿舍抽纸牛奶', value: '抽纸和纯牛奶' },
      { label: '鲜切水果零食', value: '水果杯或学习零食' },
    ],
  },
  {
    key: 'taste',
    label: '额外要求',
    options: [
      { label: '无糖/低糖', value: '优先无糖或低糖' },
      { label: '同店一次取', value: '优先同一家自提点现货' },
      { label: '高性价比', value: '优先性价比更高' },
    ],
  },
];

/**
 * 识别用户是否在要求“对比/PK/哪款更划算”，若是则让 GenUI 自动直接展开 PK 对比矩阵。
 */
export function detectPreferredProposalView(
  question?: string,
  answer?: string,
): GenUiProposalViewMode {
  const q = String(question || '');
  const a = String(answer || '');
  if (/(对比|比较|PK|pk|哪款更划算|哪款更好|怎么选|区别|优缺点|横评)/.test(q)) {
    return 'compare';
  }
  if (/(性价比对比|对比如下|区别如下)/.test(a)) {
    return 'compare';
  }
  return 'cards';
}

/**
 * 判断本轮是否应动态插入“交互式需求澄清选择器” GenUI 卡片：
 * 仅在没有生成商品方案且非订单查询、且提问较泛或未召回商品时触发。
 */
export function shouldShowClarifySelector(options: {
  question?: string;
  answer?: string;
  hasProposal: boolean;
  isOrderInquiry: boolean;
  hasCitations?: boolean;
}): boolean {
  if (options.hasProposal || options.isOrderInquiry) return false;
  const q = String(options.question || '').trim();
  const a = String(options.answer || '').trim();
  if (
    /(没有找到足够相关|抱歉，当前没有可用|当前没有可用的商品|无法给出具体的商品|请补充品类|无法确认具体商品)/.test(
      a,
    )
  ) {
    return true;
  }
  if (!options.hasCitations && /(随便推荐|不知道买啥|有什么好买|推荐点|帮我选)/.test(q)) {
    return true;
  }
  return false;
}

/**
 * 将用户在 ClarifySelector GenUI 卡片中勾选的偏好组合成高命中率的精准导购提问。
 */
export function buildClarifiedPrompt(
  selected: Partial<Record<ClarifyGroup['key'], string>>,
): string {
  const parts: string[] = [];
  if (selected.budget) parts.push(selected.budget);
  const scene = selected.scene || '泡面、零食或饮品';
  parts.push(`帮我推荐${scene}`);
  if (selected.taste) parts.push(selected.taste);
  return parts.join('，');
}

/**
 * 将后端订单状态码映射为面向消费者的中文徽章与色调，仅用于只读展示。
 */
export function formatOrderStatusMeta(status?: string): {
  label: string;
  tone: 'ready' | 'pending' | 'progress' | 'done' | 'muted';
  hint: string;
} {
  const code = String(status || '')
    .trim()
    .toUpperCase();
  if (code === 'READY_FOR_PICKUP') {
    return { label: '待自提 · 已备好', tone: 'ready', hint: '请前往自提点出示 6 位取件码核销' };
  }
  if (code === 'PAID') {
    return { label: '商家备货中', tone: 'progress', hint: '门店正在加紧打包，备好后可凭码自提' };
  }
  if (code === 'CREATED' || code === 'PENDING_PAYMENT') {
    return { label: '待付款', tone: 'pending', hint: '请在支付有效期内完成付款锁库存' };
  }
  if (code === 'COMPLETED') {
    return { label: '已完成', tone: 'done', hint: '已完成校内自提核销' };
  }
  if (code === 'REFUNDED' || code === 'CANCELLED') {
    return { label: code === 'REFUNDED' ? '已退款' : '已取消', tone: 'muted', hint: '订单已关闭' };
  }
  return { label: code || '处理中', tone: 'muted', hint: '点击查看订单实时详情' };
}
