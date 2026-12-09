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
  const qHit = /(订单|取餐|取货|取件码|备好货|待自提)/.test(q);
  const aHit = /(取件码|待自提|待付款|已备好|自提订单|订单号|暂无.*订单)/.test(a);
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
      label: '对比哪款更划算',
      icon: 'shield',
      query: '帮我对比一下刚才推荐的这几款商品，各自适合什么场景、哪款性价比更高？',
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
