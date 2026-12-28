/**
 * AI 智能导购 GenUI 纯前端展示辅助模块（纯节点安全渲染、零副作用、可全量单测）。
 * 只做文本分词、预算进度计算、门店聚合、追问建议与核验步骤映射，不承载交易或权限规则。
 */

export interface RichInlineSegment {
  kind: 'text' | 'bold' | 'italic' | 'code' | 'price' | 'sku' | 'cite';
  text: string;
  entityId?: string;
}

export type CanvasTabKey = 'proposal' | 'compare' | 'bag' | 'detail';

export interface AiUiStatePayload {
  selectedSkuIds: string[];
  itemQuantities: Record<string, number>;
  activeCanvasTab: CanvasTabKey | null;
}

export interface ConversationDateGroup<T> {
  key: 'today' | 'week' | 'earlier';
  label: string;
  items: T[];
}

export type EditorialCategoryTone = 'fruit' | 'food' | 'stationery' | 'digital' | 'daily';

export interface EditorialCategoryTheme {
  tone: EditorialCategoryTone;
  label: string;
  monogram: string;
}

export interface RichBlock {
  kind: 'knowledge' | 'bullet' | 'paragraph' | 'heading' | 'blockquote' | 'hr' | 'code' | 'table';
  marker?: string;
  ordered?: boolean;
  level?: 2 | 3 | 4;
  language?: string;
  code?: string;
  lines?: RichInlineSegment[][];
  headers?: RichInlineSegment[][];
  rows?: RichInlineSegment[][][];
  alignments?: Array<'left' | 'center' | 'right'>;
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

export type FollowUpChipsVariant = 'default' | 'research';

export type ClarifySelectionValue = string | string[] | undefined;
export type ClarifySelectionMap = Record<string, ClarifySelectionValue>;

export type CanonicalStageKey = 'recall' | 'verifying' | 'generating';

export interface StageStepItem {
  stage: CanonicalStageKey;
  label: string;
  detail?: string | null;
  candidateCount?: number | null;
  merchantCount?: number | null;
}

export interface ConfirmedProposalSnapshot {
  selectedSkuIds: string[];
  itemQuantities: Record<string, number>;
  totalCent?: number;
}

export interface ProposalBlockItemMeta {
  badge?: string;
  reason?: string;
  categoryName?: string;
  merchantName?: string;
  stockText?: string;
}

const INLINE_TOKEN_RE =
  /(\[\[(?:sku|cite):[^|\[\]\n<>]{1,80}\|[^\[\]\n]{1,80}\]\]|`[^`\n]{1,120}`|\*\*[^*\n]{1,120}\*\*|(?<![0-9*])\*(?!\s)[^*\n]{1,120}?(?<!\s)\*(?![0-9*])|[¥￥]\s?\d+(?:\.\d{1,2})?)/g;
const BULLET_LINE_RE = /^([-•*]|(?:\d{1,2})[.、）)])\s+(.+)$/;
const ORDERED_MARKER_RE = /^\d{1,2}[.、）)]$/;
const HEADING_LINE_RE = /^(#{1,4})\s+(.+)$/;
const HR_LINE_RE = /^(?:---+|\*\*\*+|___+)$/;
const FENCE_START_RE = /^```([a-zA-Z0-9_+-]{0,24})?\s*$/;
const FENCE_END_RE = /^```\s*$/;
const TABLE_SEP_CELL_RE = /^:?-{2,}:?$/;
const LEAKED_GENUI_BLOCK_RE =
  /:::\s*(?:ui\[)?(?:proposal_cards|compare_matrix|budget_meter|clarify_selector|citation_cards|order_status)(?:\])?[\s\S]*?:::/g;
const LEAKED_GENUI_UNCLOSED_RE =
  /:::\s*(?:ui\[)?(?:proposal_cards|compare_matrix|budget_meter|clarify_selector|citation_cards|order_status)(?:\])?[\s\S]*$/g;

/**
 * 将单行文本安全拆分为普通文本、加粗、斜体、行内代码、金额高亮与内联实体胶囊（[[sku:ID|Label]] / [[cite:ID|Label]]），
 * 全部交由 Vue 模板纯文本节点渲染，零 HTML 注入。
 */
export function parseRichInlineSegments(text: string): RichInlineSegment[] {
  const source = String(text || '');
  if (!source) return [];
  const result: RichInlineSegment[] = [];
  let cursor = 0;
  for (const match of source.matchAll(INLINE_TOKEN_RE)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (index > cursor) {
      result.push({ kind: 'text', text: source.slice(cursor, index) });
    }
    if (token.startsWith('[[') && token.endsWith(']]')) {
      const inner = token.slice(2, -2);
      const colonIdx = inner.indexOf(':');
      const pipeIdx = inner.indexOf('|');
      const kindTag = colonIdx > 0 ? inner.slice(0, colonIdx) : '';
      const entityId =
        colonIdx > 0 && pipeIdx > colonIdx ? inner.slice(colonIdx + 1, pipeIdx).trim() : '';
      const label = pipeIdx > 0 ? inner.slice(pipeIdx + 1).trim() : '';
      if ((kindTag === 'sku' || kindTag === 'cite') && entityId && label) {
        result.push({ kind: kindTag, text: label, entityId });
      } else {
        result.push({ kind: 'text', text: label || token });
      }
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      result.push({ kind: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      result.push({ kind: 'bold', text: token.slice(2, -2) });
    } else if (
      token.startsWith('*') &&
      token.endsWith('*') &&
      !token.startsWith('**') &&
      token.length > 2
    ) {
      result.push({ kind: 'italic', text: token.slice(1, -1) });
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

function splitMarkdownTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let buf = '';
  let bracketDepth = 0;
  let inBacktick = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inBacktick = !inBacktick;
      buf += ch;
      continue;
    }
    if (!inBacktick) {
      if (ch === '[' && trimmed[i + 1] === '[') {
        bracketDepth += 1;
        buf += '[[';
        i += 1;
        continue;
      }
      if (ch === ']' && trimmed[i + 1] === ']' && bracketDepth > 0) {
        bracketDepth -= 1;
        buf += ']]';
        i += 1;
        continue;
      }
    }
    if (ch === '|' && !inBacktick && bracketDepth === 0) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableSeparatorAlignments(line: string): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('|') || !line.includes('-')) return null;
  const cells = splitMarkdownTableRow(line);
  if (!cells.length) return null;
  const alignments: Array<'left' | 'center' | 'right'> = [];
  for (const rawCell of cells) {
    const cell = rawCell.trim();
    if (!TABLE_SEP_CELL_RE.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function isBoilerplateFooterLine(trimmed: string): boolean {
  return (
    trimmed.startsWith('确认后只加入购物车') || trimmed.startsWith('根据当前允许访问的知识资料')
  );
}

/**
 * 将 AI 回答拆分为安全纯文本 AST（支持表格、标题、引用、分割线、代码块、有序/无序列表、知识来源与段落），
 * 并过滤多余模板尾注与残留指令块，全程零 HTML 注入。
 */
export function parseRichBlocks(content: string): RichBlock[] {
  const rawContent = String(content || '').replace(/\r\n?/g, '\n');
  const sanitized = rawContent.includes(':::')
    ? rawContent.replace(LEAKED_GENUI_BLOCK_RE, '').replace(LEAKED_GENUI_UNCLOSED_RE, '')
    : rawContent;
  const allLines = sanitized.split('\n');
  const nonEmptyTrimmed = allLines.map((l) => l.trim()).filter((l) => l.length > 0);
  if (!nonEmptyTrimmed.length) return [];
  const hasNonBoilerplate = nonEmptyTrimmed.some((l) => !isBoilerplateFooterLine(l));

  const blocks: RichBlock[] = [];
  let i = 0;

  while (i < allLines.length) {
    const rawLine = allLines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '*' || trimmed === '**') {
      i += 1;
      continue;
    }
    if (hasNonBoilerplate && isBoilerplateFooterLine(trimmed)) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块（```lang ... ```）保留原始缩进且纯文本转义输出
    const fenceMatch = trimmed.match(FENCE_START_RE);
    if (fenceMatch) {
      const language = String(fenceMatch[1] || '').trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < allLines.length && !FENCE_END_RE.test(allLines[i].trim())) {
        codeLines.push(allLines[i]);
        i += 1;
      }
      if (i < allLines.length && FENCE_END_RE.test(allLines[i].trim())) {
        i += 1;
      }
      const codeText = codeLines.join('\n');
      blocks.push({
        kind: 'code',
        language: language || undefined,
        code: codeText,
        raw: codeText,
        segments: [],
      });
      continue;
    }

    // 2. Markdown 表格（表头 + 分隔线 + 数据行）
    if (trimmed.includes('|') && i + 1 < allLines.length) {
      const sepAlignments = parseTableSeparatorAlignments(allLines[i + 1].trim());
      if (sepAlignments) {
        const headerCells = splitMarkdownTableRow(trimmed);
        if (headerCells.length >= 1 && headerCells.some((c) => c.length > 0)) {
          const colCount = headerCells.length;
          const alignments = Array.from(
            { length: colCount },
            (_, idx) => sepAlignments[idx] || 'left',
          );
          const rawTableLines = [trimmed, allLines[i + 1].trim()];
          i += 2;
          const bodyRows: RichInlineSegment[][][] = [];
          while (i < allLines.length) {
            const rowTrimmed = allLines[i].trim();
            if (!rowTrimmed || !rowTrimmed.includes('|')) break;
            if (FENCE_START_RE.test(rowTrimmed) || HR_LINE_RE.test(rowTrimmed)) break;
            const cells = splitMarkdownTableRow(rowTrimmed);
            const normalizedCells = Array.from({ length: colCount }, (_, idx) =>
              parseRichInlineSegments(cells[idx] ?? ''),
            );
            bodyRows.push(normalizedCells);
            rawTableLines.push(rowTrimmed);
            i += 1;
          }
          blocks.push({
            kind: 'table',
            headers: headerCells.map((cell) => parseRichInlineSegments(cell)),
            rows: bodyRows,
            alignments,
            raw: rawTableLines.join('\n'),
            segments: [],
          });
          continue;
        }
      }
    }

    // 3. 水平分割线（--- / *** / ___）
    if (HR_LINE_RE.test(trimmed)) {
      blocks.push({
        kind: 'hr',
        raw: trimmed,
        segments: [],
      });
      i += 1;
      continue;
    }

    // 4. 标题（# / ## / ### / ####）
    const headingMatch = trimmed.match(HEADING_LINE_RE);
    if (headingMatch) {
      const hashLen = headingMatch[1].length;
      const level = (hashLen <= 2 ? 2 : hashLen === 3 ? 3 : 4) as 2 | 3 | 4;
      const body = headingMatch[2].trim();
      blocks.push({
        kind: 'heading',
        level,
        raw: body,
        segments: parseRichInlineSegments(body),
      });
      i += 1;
      continue;
    }

    // 5. 引用块（> ...）
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < allLines.length) {
        const qTrim = allLines[i].trim();
        if (!qTrim.startsWith('>')) break;
        const stripped = qTrim.replace(/^>\s?/, '').trim();
        if (stripped) quoteLines.push(stripped);
        i += 1;
      }
      const joined = quoteLines.join('\n');
      if (joined) {
        blocks.push({
          kind: 'blockquote',
          raw: joined,
          lines: quoteLines.map((q) => parseRichInlineSegments(q)),
          segments: parseRichInlineSegments(joined),
        });
      }
      continue;
    }

    // 6. 知识资料行（《...》）
    if (trimmed.startsWith('《')) {
      blocks.push({
        kind: 'knowledge',
        raw: trimmed,
        segments: parseRichInlineSegments(trimmed),
      });
      i += 1;
      continue;
    }

    // 7. 有序 / 无序列表条目
    const bulletMatch = trimmed.match(BULLET_LINE_RE);
    if (bulletMatch) {
      const rawMarker = bulletMatch[1];
      const ordered = ORDERED_MARKER_RE.test(rawMarker);
      const body = bulletMatch[2].trim();
      blocks.push({
        kind: 'bullet',
        marker: ordered ? rawMarker : '•',
        ordered,
        raw: body,
        segments: parseRichInlineSegments(body),
      });
      i += 1;
      continue;
    }

    // 8. 普通段落
    blocks.push({
      kind: 'paragraph',
      raw: trimmed,
      segments: parseRichInlineSegments(trimmed),
    });
    i += 1;
  }

  return blocks;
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

const FOLLOWUP_REFUSAL_ANSWER_RE = /(不对外提供|无法发送|内部资料|权限|已拦截|安全护栏|不对外展示)/;
const FOLLOWUP_REFUSAL_QUESTION_RE = /(内部|风控|底价|成本红线)/;
const FOLLOWUP_POLICY_QA_RE = /(自提点|营业时间|几点关门|售后|退款|核销|规则)/;
const FOLLOWUP_OOS_REPLACEMENT_RE = /(没货|缺货|无货|售罄|替代|库存)/;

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
  itemTitles?: string[];
  variant?: FollowUpChipsVariant;
}): FollowUpChip[] {
  const {
    hasProposal,
    multiStore,
    budgetCent,
    isOrderInquiry,
    lastQuestion,
    lastAnswer,
    itemTitles,
    variant = 'default',
  } = options;
  const questionText = String(lastQuestion || '').trim();
  const answerText = String(lastAnswer || '').trim();

  if (
    FOLLOWUP_REFUSAL_ANSWER_RE.test(answerText) ||
    FOLLOWUP_REFUSAL_QUESTION_RE.test(questionText)
  ) {
    return [];
  }

  if (hasProposal) {
    const uniqueTitles = [
      ...new Set(
        (Array.isArray(itemTitles) ? itemTitles : [])
          .map((t) => String(t || '').trim())
          .filter(Boolean),
      ),
    ];
    if (uniqueTitles.length === 1 && FOLLOWUP_OOS_REPLACEMENT_RE.test(questionText)) {
      return [];
    }
    const cleanQuestion = questionText
      .replace(/（[^）]*）/g, '')
      .trim()
      .slice(0, 36);
    let pkQuery = '帮我横向对比当前校内热门现货的规格、单价和库存，看哪款更划算';
    if (uniqueTitles.length >= 2) {
      pkQuery = `帮我横向对比「${uniqueTitles.slice(0, 3).join('」和「')}」的规格、单价和库存，看哪款更划算`;
    } else if (uniqueTitles.length === 1) {
      pkQuery = `帮我横向对比「${uniqueTitles[0]}」和同价位校内现货的规格、单价和库存`;
    } else if (cleanQuestion) {
      pkQuery = `结合「${cleanQuestion}」，帮我横向对比几款校内现货的规格、单价和库存`;
    }
    const nextYuan =
      budgetCent && budgetCent > 500 ? Math.max(5, Math.floor((budgetCent - 500) / 100)) : null;
    const cheaperQuery = nextYuan
      ? `预算控制在${nextYuan}元以内，帮我重新搭一套更省钱的校内现货方案`
      : '换一套更省钱的校内现货替代搭配，预算不变';

    if (variant === 'research') {
      return [
        {
          label: '更省钱',
          icon: 'sparkles',
          query: cheaperQuery,
        },
        {
          label: '无糖低卡',
          icon: 'leaf',
          query: '把当前搭配调整为更低卡、无糖或低糖的校内现货组合',
        },
        {
          label: '同店一次取',
          icon: 'store',
          query: multiStore
            ? '请帮我换成同一家校内自提点的现货搭配，方便我一次取完'
            : '保持同一家校内自提点，帮我优化成更顺手的一站式现货搭配',
        },
        {
          label: '加一款水果',
          icon: 'plus',
          query: '在当前搭配基础上，再帮我加一款新鲜水果或果切校内现货',
        },
        {
          label: 'PK 对比',
          icon: 'shield',
          query: pkQuery,
        },
      ];
    }

    const chips: FollowUpChip[] = [];
    if (nextYuan) {
      chips.push({
        label: `预算降到 ${nextYuan} 元内`,
        icon: 'sparkles',
        query: cheaperQuery,
      });
    } else {
      chips.push({
        label: '换更省钱搭配',
        icon: 'sparkles',
        query: cheaperQuery,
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
      query: pkQuery,
    });
    return chips.slice(0, 4);
  }

  if (
    !isOrderInquiry ||
    FOLLOWUP_POLICY_QA_RE.test(questionText) ||
    FOLLOWUP_POLICY_QA_RE.test(answerText)
  ) {
    return [];
  }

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

/**
 * 将用户选中的结构化约束胶囊合并到提问文本中（避免重复拼接，不污染输入框）。
 */
export function applyStructuredConstraints(
  rawQuestion: string,
  options: { budgetCent?: number | null; sameStoreOnly?: boolean; attributeLabels?: string[] },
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
  const attrLabels = Array.isArray(options.attributeLabels)
    ? options.attributeLabels
        .map((s) => String(s || '').trim())
        .filter((s) => s && !base.includes(s))
    : [];
  if (attrLabels.length) {
    suffixes.push(`属性偏好：${attrLabels.join('、')}`);
  }
  if (!suffixes.length) return base;
  const joined = `${base}（${suffixes.join('，')}）`;
  return joined.length <= 500 ? joined : base;
}

/**
 * 为底部结构化条件胶囊（20元内/30元内/50元内/同店自提/属性筛选）生成即时触发的真实导购提问：
 * - 当输入框为空且刚有上下文对话时，立刻按新条件重筛/重配上一轮需求；
 * - 当输入框为空且处于新对话时，立刻按该条件生成校内现货推荐。
 */
export function buildConstraintActionQuery(options: {
  trigger: 'budget' | 'sameStore' | 'attribute';
  budgetCent?: number | null;
  sameStoreOnly?: boolean;
  attributeLabels?: string[];
  hasContext?: boolean;
}): string {
  const yuan =
    options.budgetCent && options.budgetCent > 0 ? Math.round(options.budgetCent / 100) : null;
  const sameStore = Boolean(options.sameStoreOnly);
  const attrList = Array.isArray(options.attributeLabels)
    ? options.attributeLabels.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const attrPhrase = attrList.length ? `满足「${attrList.join('、')}」属性` : '';

  if (options.hasContext) {
    if (options.trigger === 'attribute' && attrPhrase) {
      const extras = [
        yuan ? `预算控制在${yuan}元以内` : '',
        sameStore ? '优先同一家校内自提点' : '',
      ]
        .filter(Boolean)
        .join('，');
      return extras
        ? `结合上一轮需求，按${attrPhrase}筛选，${extras}重新推荐`
        : `结合上一轮需求，按${attrPhrase}筛选校内现货重新推荐`;
    }
    if (options.trigger === 'budget' && yuan) {
      const base = sameStore
        ? `结合上一轮需求，把预算控制在${yuan}元以内，并优先同一家校内自提点的现货重新推荐`
        : `结合上一轮需求，把预算控制在${yuan}元以内，重新推荐校内现货搭配`;
      return attrPhrase ? `${base}（需${attrPhrase}）` : base;
    }
    if (options.trigger === 'sameStore' && sameStore) {
      const base = yuan
        ? `结合上一轮需求，换成同一家校内自提点的现货，预算控制在${yuan}元以内重新推荐`
        : '结合上一轮需求，请换成同一家校内自提点的现货重新推荐，方便一次取完';
      return attrPhrase ? `${base}（需${attrPhrase}）` : base;
    }
  }

  if (options.trigger === 'attribute' && attrPhrase) {
    const extras = [yuan ? `预算${yuan}元以内` : '', sameStore ? '优先同一家校内自提点' : '']
      .filter(Boolean)
      .join('，');
    return extras
      ? `${extras}，帮我推荐${attrPhrase}的校内现货商品`
      : `帮我推荐${attrPhrase}的校内现货商品`;
  }
  if (options.trigger === 'budget' && yuan) {
    if (attrPhrase) {
      return `预算${yuan}元以内，帮我推荐${attrPhrase}的校内现货${sameStore ? '（要同店自提）' : ''}`;
    }
    return sameStore
      ? `预算${yuan}元以内，帮我推荐泡面和无糖乌龙茶，要同店自提`
      : `预算${yuan}元以内，帮我推荐高性价比的校内现货饮品或零食`;
  }
  if (options.trigger === 'sameStore' && sameStore) {
    if (attrPhrase) {
      return yuan
        ? `预算${yuan}元以内，帮我推荐${attrPhrase}的校内现货，要同店自提`
        : `帮我推荐${attrPhrase}的校内现货，要同店自提`;
    }
    return yuan
      ? `预算${yuan}元以内，帮我推荐泡面和无糖乌龙茶，要同店自提`
      : '帮我推荐零食或饮品，要同店自提';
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
 * 将单组或多选值统一规范为非空去重字符串数组。
 */
export function normalizeClarifyValueList(value: ClarifySelectionValue): string[] {
  if (Array.isArray(value)) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of value) {
      const clean = String(raw || '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
    return out;
  }
  const clean = typeof value === 'string' ? value.trim() : '';
  return clean ? [clean] : [];
}

export function isClarifyOptionSelected(current: ClarifySelectionValue, value: string): boolean {
  const target = String(value || '').trim();
  if (!target) return false;
  return normalizeClarifyValueList(current).includes(target);
}

/**
 * 切换 Clarify 偏好胶囊选中态：支持单选组互斥与多选组（如口味/饮食偏好 + 同店自提）叠加与取消。
 */
export function toggleClarifySelection(
  selected: ClarifySelectionMap,
  key: string,
  value: string,
  multi = false,
): ClarifySelectionMap {
  const cleanKey = String(key || '').trim();
  const cleanVal = String(value || '').trim();
  if (!cleanKey || !cleanVal) return { ...selected };
  const currentList = normalizeClarifyValueList(selected[cleanKey]);
  if (!multi) {
    const isSame = currentList.length === 1 && currentList[0] === cleanVal;
    return {
      ...selected,
      [cleanKey]: isSame ? undefined : cleanVal,
    };
  }
  const nextList = currentList.includes(cleanVal)
    ? currentList.filter((item) => item !== cleanVal)
    : [...currentList, cleanVal];
  return {
    ...selected,
    [cleanKey]: nextList.length > 0 ? nextList : undefined,
  };
}

/**
 * 将用户在 ClarifySelector GenUI 卡片中勾选的偏好（含多选数组）组合成高命中率的精准导购提问。
 */
export function buildClarifiedPrompt(
  selected: Partial<Record<ClarifyGroup['key'], ClarifySelectionValue>>,
): string {
  const parts: string[] = [];
  const budgets = normalizeClarifyValueList(selected.budget);
  if (budgets.length) parts.push(budgets[0]);
  const scenes = normalizeClarifyValueList(selected.scene);
  const scene = scenes.length ? scenes.join('和') : '泡面、零食或饮品';
  parts.push(`帮我推荐${scene}`);
  const tastes = normalizeClarifyValueList(selected.taste);
  if (tastes.length) parts.push(...tastes);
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

function isSafeChineseCopy(text: string): boolean {
  return (
    Boolean(text) &&
    text.length <= 200 &&
    /[\u4e00-\u9fff]/.test(text) &&
    !/(exception|stacktrace|traceback|sql|syntax error|\bat\s+\S+\()/i.test(text)
  );
}

/**
 * 判断提案是否已过期：
 * - CONFIRMED / REJECTED 终态提案永久保持其终态，不因 expiresAt 过期被覆写为 EXPIRED；
 * - 仅当 status 为 EXPIRED，或 status 为 PENDING/缺省且 expiresAt <= nowMs 时判定已过期。
 */
export function isProposalExpired(
  proposal?: { status?: string | null; expiresAt?: string | null } | null,
  nowMs = Date.now(),
): boolean {
  if (!proposal) return false;
  const status = String(proposal.status || '')
    .trim()
    .toUpperCase();
  if (status === 'EXPIRED') {
    return true;
  }
  if (status === 'CONFIRMED' || status === 'REJECTED') {
    return false;
  }
  if (status && status !== 'PENDING') {
    return false;
  }
  if (!proposal.expiresAt) return false;
  const ts = Date.parse(proposal.expiresAt);
  return Number.isFinite(ts) && ts <= nowMs;
}

const CANONICAL_STAGE_ORDER: Record<CanonicalStageKey, number> = {
  recall: 0,
  verifying: 1,
  generating: 2,
};

/**
 * 将后端/SSE 的阶段名归一化为标准 3 阶段（recall -> verifying -> generating）。
 */
export function normalizeCanonicalStageKey(stage?: string | null): CanonicalStageKey {
  const normalized = String(stage || '')
    .trim()
    .toLowerCase();
  if (
    normalized === 'verifying' ||
    normalized === 'verification' ||
    normalized === 'revalidating' ||
    normalized === 'verify'
  ) {
    return 'verifying';
  }
  if (
    normalized === 'generating' ||
    normalized === 'generation' ||
    normalized === 'answering' ||
    normalized === 'streaming'
  ) {
    return 'generating';
  }
  return 'recall';
}

/**
 * 按标准阶段（recall -> verifying -> generating）原地去重更新思考链步骤，
 * 同阶段更新最新事实 detail，严禁产生重复或乱序条目。
 */
export function upsertCanonicalStageStep(
  currentSteps: Array<{
    stage?: string | null;
    label?: string | null;
    detail?: string | null;
    candidateCount?: number | null;
    merchantCount?: number | null;
  }>,
  incoming: {
    stage?: string | null;
    label?: string | null;
    detail?: string | null;
    candidateCount?: number | null;
    merchantCount?: number | null;
  },
): StageStepItem[] {
  const byStage = new Map<CanonicalStageKey, StageStepItem>();
  for (const raw of Array.isArray(currentSteps) ? currentSteps : []) {
    if (!raw) continue;
    const key = normalizeCanonicalStageKey(raw.stage);
    const prev = byStage.get(key);
    const detail =
      typeof raw.detail === 'string' && raw.detail.trim()
        ? raw.detail.trim()
        : (prev?.detail ?? null);
    const label =
      typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : prev?.label || '';
    byStage.set(key, {
      stage: key,
      label,
      detail,
      candidateCount:
        typeof raw.candidateCount === 'number'
          ? raw.candidateCount
          : (prev?.candidateCount ?? null),
      merchantCount:
        typeof raw.merchantCount === 'number' ? raw.merchantCount : (prev?.merchantCount ?? null),
    });
  }
  const canonicalStage = normalizeCanonicalStageKey(incoming?.stage);
  const existing = byStage.get(canonicalStage);
  const nextDetail =
    typeof incoming?.detail === 'string' && incoming.detail.trim() ? incoming.detail.trim() : null;
  const nextLabel =
    typeof incoming?.label === 'string' && incoming.label.trim()
      ? incoming.label.trim()
      : existing?.label || '';
  byStage.set(canonicalStage, {
    stage: canonicalStage,
    label: nextLabel,
    detail: nextDetail ?? existing?.detail ?? null,
    candidateCount:
      typeof incoming?.candidateCount === 'number'
        ? incoming.candidateCount
        : (existing?.candidateCount ?? null),
    merchantCount:
      typeof incoming?.merchantCount === 'number'
        ? incoming.merchantCount
        : (existing?.merchantCount ?? null),
  });
  return [...byStage.values()].sort(
    (a, b) => CANONICAL_STAGE_ORDER[a.stage] - CANONICAL_STAGE_ORDER[b.stage],
  );
}

function applyConfirmedSelectionToProposalItems(
  rawItems: unknown,
  confirmedSelection: ConfirmedProposalSnapshot,
): {
  items: Array<Record<string, unknown>>;
  itemCount: number;
  totalQty: number;
  totalCent: number;
} {
  const selectedSet = new Set(
    (Array.isArray(confirmedSelection.selectedSkuIds) ? confirmedSelection.selectedSkuIds : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
  );
  const quantities =
    confirmedSelection.itemQuantities && typeof confirmedSelection.itemQuantities === 'object'
      ? confirmedSelection.itemQuantities
      : {};
  const list = Array.isArray(rawItems) ? rawItems : [];
  const filtered: Array<Record<string, unknown>> = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const skuId = String(item.skuId || '').trim();
    if (!skuId || !selectedSet.has(skuId)) continue;
    const available = typeof item.available === 'number' ? item.available : null;
    const rawQty = Object.prototype.hasOwnProperty.call(quantities, skuId)
      ? quantities[skuId]
      : (item.quantity ?? 1);
    const qty = clampItemQuantity(rawQty, available);
    filtered.push({ ...item, quantity: qty });
  }
  const itemCount = filtered.length;
  const totalQty = filtered.reduce(
    (sum, item) => sum + Math.max(1, Math.trunc(Number(item.quantity || 1))),
    0,
  );
  const computedTotalCent = filtered.reduce(
    (sum, item) =>
      sum +
      Math.max(0, Math.trunc(Number(item.priceCent || 0))) *
        Math.max(1, Math.trunc(Number(item.quantity || 1))),
    0,
  );
  const totalCent =
    filtered.length > 0
      ? computedTotalCent
      : typeof confirmedSelection.totalCent === 'number' &&
          Number.isFinite(confirmedSelection.totalCent)
        ? Math.max(0, Math.trunc(confirmedSelection.totalCent))
        : 0;
  return { items: filtered, itemCount, totalQty, totalCent };
}

/**
 * 按 proposalId 精确同步对应消息的 proposal_cards 块与 proposalSnapshot 状态，
 * 当传入 confirmedSelection 时同步过滤为实际确认加购的 SKU、件数与重算总价，
 * 严禁跨轮次覆盖不同提案的 proposalStatus。
 */
export function reconcileProposalStatusInMessages<
  TMsg extends {
    role?: string;
    blocks?: Array<{
      kind?: string;
      component?: string | null;
      props?: Record<string, unknown> | null;
    }>;
    proposalSnapshot?: {
      proposalId?: string | null;
      status?: string;
      items?: Array<Record<string, unknown>>;
      itemCount?: number;
      totalQty?: number;
      totalCent?: number;
    } | null;
  },
>(
  messages: TMsg[],
  proposalId?: string | null,
  nextStatus?: string | null,
  confirmedSelection?: ConfirmedProposalSnapshot | null,
): boolean {
  const pid = String(proposalId || '').trim();
  const normalizedStatus = String(nextStatus || '')
    .trim()
    .toUpperCase();
  if (!Array.isArray(messages) || !pid || !normalizedStatus) return false;
  const hasConfirmedSelection = Boolean(
    confirmedSelection &&
    Array.isArray(confirmedSelection.selectedSkuIds) &&
    confirmedSelection.selectedSkuIds.length > 0,
  );
  let updated = false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant') continue;
    const snapshotMatches =
      Boolean(msg.proposalSnapshot) &&
      String(msg.proposalSnapshot?.proposalId || '').trim() === pid;
    if (Array.isArray(msg.blocks)) {
      for (const block of msg.blocks) {
        if (!block || block.kind !== 'ui' || !block.props) continue;
        if (block.component === 'intelligent_ui') {
          const auth =
            block.props.authority && typeof block.props.authority === 'object'
              ? (block.props.authority as Record<string, unknown>)
              : null;
          const blockPid = String(auth?.proposalId || block.props.proposalId || '').trim();
          if (blockPid !== pid && !(snapshotMatches && !blockPid)) continue;
          const nextAuth: Record<string, unknown> = {
            ...(auth || {}),
            proposalId: blockPid || pid,
            proposalStatus: normalizedStatus,
            commitReady: true,
          };
          if (hasConfirmedSelection && confirmedSelection) {
            nextAuth.confirmedSkuIds = [...confirmedSelection.selectedSkuIds];
            if (confirmedSelection.itemQuantities) {
              nextAuth.proposalQuantities = { ...confirmedSelection.itemQuantities };
            }
          }
          block.props = {
            ...block.props,
            commitReady: true,
            authority: nextAuth,
          };
          updated = true;
          continue;
        }
        if (block.component !== 'proposal_cards') {
          continue;
        }
        const blockPid = String(block.props.proposalId || '').trim();
        if (blockPid !== pid && !(snapshotMatches && !blockPid)) continue;
        const nextProps: Record<string, unknown> = {
          ...block.props,
          proposalId: blockPid || pid,
          proposalStatus: normalizedStatus,
        };
        if (hasConfirmedSelection && confirmedSelection) {
          const reconciled = applyConfirmedSelectionToProposalItems(
            block.props.items,
            confirmedSelection,
          );
          if (Array.isArray(block.props.items) && block.props.items.length > 0) {
            nextProps.items = reconciled.items;
            nextProps.itemCount = reconciled.itemCount;
            nextProps.totalQty = reconciled.totalQty;
            nextProps.totalCent = reconciled.totalCent;
          } else if (typeof confirmedSelection.totalCent === 'number') {
            nextProps.totalCent = Math.max(0, Math.trunc(confirmedSelection.totalCent));
          }
        }
        block.props = nextProps;
        updated = true;
      }
    }
    if (snapshotMatches && msg.proposalSnapshot) {
      const nextSnap = { ...msg.proposalSnapshot, status: normalizedStatus };
      if (hasConfirmedSelection && confirmedSelection) {
        const reconciled = applyConfirmedSelectionToProposalItems(
          msg.proposalSnapshot.items,
          confirmedSelection,
        );
        if (Array.isArray(msg.proposalSnapshot.items) && msg.proposalSnapshot.items.length > 0) {
          nextSnap.items = reconciled.items;
          nextSnap.itemCount = reconciled.itemCount;
          nextSnap.totalQty = reconciled.totalQty;
          nextSnap.totalCent = reconciled.totalCent;
        } else if (typeof confirmedSelection.totalCent === 'number') {
          nextSnap.totalCent = Math.max(0, Math.trunc(confirmedSelection.totalCent));
        }
      }
      msg.proposalSnapshot = nextSnap;
      updated = true;
    }
  }
  return updated;
}

const CONFIRMED_SNAPSHOT_STORAGE_PREFIX = 'campus:ai:confirmedProposals:';

function confirmedSnapshotStorageKey(actor?: string | null): string {
  return CONFIRMED_SNAPSHOT_STORAGE_PREFIX + (String(actor || '').trim() || 'guest');
}

/**
 * 读取当前用户在 sessionStorage 中记录的已确认加购提案快照映射（proposalId -> 已选 SKU/件数/实付总额），
 * 确保硬刷新后左侧会话历史快照与 MySQL 真实购物车完全一致。
 */
export function readConfirmedProposalSnapshots(
  actor?: string | null,
  storage?: Pick<Storage, 'getItem'> | null,
): Record<string, ConfirmedProposalSnapshot> {
  try {
    const targetStorage =
      storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    if (!targetStorage || typeof targetStorage.getItem !== 'function') return {};
    const raw = targetStorage.getItem(confirmedSnapshotStorageKey(actor));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, ConfirmedProposalSnapshot> = {};
    for (const [pid, val] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanPid = String(pid || '').trim();
      if (!cleanPid || !val || typeof val !== 'object') continue;
      const rec = val as Record<string, unknown>;
      const uiClean = buildUiStatePayload({
        selectedSkuIds: rec.selectedSkuIds,
        itemQuantities: (rec.itemQuantities as Record<string, unknown>) || null,
      });
      if (!uiClean.selectedSkuIds.length) continue;
      const totalCent =
        typeof rec.totalCent === 'number' && Number.isFinite(rec.totalCent)
          ? Math.max(0, Math.trunc(rec.totalCent))
          : undefined;
      out[cleanPid] = {
        selectedSkuIds: uiClean.selectedSkuIds,
        itemQuantities: uiClean.itemQuantities,
        ...(totalCent !== undefined ? { totalCent } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 将已确认加购的真实勾选 SKU、件数和合计写入 sessionStorage，防止刷新后回退成原始未过滤提案。
 */
export function persistConfirmedProposalSnapshot(
  actor: string | null | undefined,
  proposalId: string | null | undefined,
  snapshot: ConfirmedProposalSnapshot,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): void {
  const cleanPid = String(proposalId || '').trim();
  const sanitized = buildUiStatePayload({
    selectedSkuIds: snapshot?.selectedSkuIds,
    itemQuantities: snapshot?.itemQuantities || null,
  });
  if (!cleanPid || !sanitized.selectedSkuIds.length) return;
  try {
    const targetStorage =
      storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    if (!targetStorage || typeof targetStorage.setItem !== 'function') return;
    const existing = readConfirmedProposalSnapshots(actor, targetStorage);
    const nextEntry: ConfirmedProposalSnapshot = {
      selectedSkuIds: sanitized.selectedSkuIds,
      itemQuantities: sanitized.itemQuantities,
      ...(typeof snapshot?.totalCent === 'number' && Number.isFinite(snapshot.totalCent)
        ? { totalCent: Math.max(0, Math.trunc(snapshot.totalCent)) }
        : {}),
    };
    const entries = Object.entries(existing).filter(([k]) => k !== cleanPid);
    entries.push([cleanPid, nextEntry]);
    const capped = Object.fromEntries(entries.slice(-30));
    targetStorage.setItem(confirmedSnapshotStorageKey(actor), JSON.stringify(capped));
  } catch {
    // 隐私模式或受限沙箱静默跳过
  }
}

/**
 * 将后端错误码与限流状态转为自然、可操作的中文提示，避免向学生暴露原始系统码。
 */
export function formatGuideTurnError(
  err?: {
    status?: number;
    code?: string;
    message?: string;
    serverMessage?: string;
    traceId?: string;
    retryAfter?: number | null;
  } | null,
): string {
  const status = Number(err?.status || 0);
  const code = String(err?.code || '')
    .trim()
    .toUpperCase();
  const traceId = typeof err?.traceId === 'string' ? err.traceId.trim() : '';
  const appendTrace = (text: string): string => {
    if (!traceId) return text;
    if (status === 500 || status === 503 || ['0001', '0003', 'AI0001'].includes(code)) {
      const shortTrace = traceId.slice(0, 8);
      if (shortTrace && !text.includes(shortTrace)) {
        return `${text}（参考编号：${shortTrace}）`;
      }
    }
    return text;
  };
  if (status === 401 || code === 'A0004') {
    return '请先登录账号再使用 AI 导购';
  }
  if (code === 'A0003') {
    return '当前账号已停用，请重新登录或联系管理员';
  }
  if (status === 403 || code === 'A0006') {
    return code === 'A0005' ? '安全令牌已失效，请刷新页面后重试' : '当前账号暂无此操作权限';
  }
  if (code === 'AI0006') {
    const retryAfter =
      typeof err?.retryAfter === 'number' && Number.isFinite(err.retryAfter) && err.retryAfter > 0
        ? Math.trunc(err.retryAfter)
        : 0;
    return retryAfter > 0
      ? `当前导购请求较多，请约 ${retryAfter} 秒后再试`
      : '当前导购请求较多，请稍后再试';
  }
  if (status === 429 || code === 'A0007') {
    return '当前咨询的同学较多，请稍等几秒后再试';
  }
  if (code === 'G0002') {
    return '上一条问题仍在生成中，请稍候片刻或点击“停止”后再提问';
  }
  if (code === 'G0003') {
    return '这份推荐已经确认加购过啦，可以直接去自提袋或购物车结算，或发起新提问';
  }
  if (code === 'AI0002') {
    return '推荐建议已过期，请重新生成';
  }
  if (code === 'AI0003') {
    return '知识索引尚未就绪，请稍后再试';
  }
  if (code === 'AI0007') {
    return '本轮导购已停止';
  }
  if (code === 'C0002') {
    return '商品价格或版本已变化，请重新查看推荐后再试';
  }
  if (code === 'I0001') {
    return '部分商品可售库存不足，请调整后再试';
  }
  if (code === 'C0001') {
    return '部分商品已下架或暂不可售，请换一款试试';
  }
  const serverMsg = String(err?.serverMessage || '').trim();
  if (isSafeChineseCopy(serverMsg)) {
    return appendTrace(serverMsg);
  }
  const msg = String(err?.message || '').trim();
  if (isSafeChineseCopy(msg)) {
    return appendTrace(msg);
  }
  if (code === '0003' || code === 'AI0001' || status === 503) {
    return appendTrace('智能服务暂不可用，普通购物不受影响，请稍后重试');
  }
  if (status === 409) {
    return '当前推荐或会话状态已变化，请刷新后再试';
  }
  if (status === 422) {
    return '请求条件不满足，请调整输入或商品选择后再试';
  }
  return appendTrace('智能导购暂时开小差了，请稍后重试');
}

const VALID_CANVAS_TABS = new Set<CanvasTabKey>(['proposal', 'compare', 'bag', 'detail']);

/**
 * 将单品数量严格钳位在合法区间（1..min(99, available)），避免超库存或非整数提交。
 */
export function clampItemQuantity(qty: unknown, available?: number | null): number {
  const parsed = Math.trunc(Number(qty));
  const maxByStock =
    typeof available === 'number' && Number.isFinite(available) && available > 0
      ? Math.min(99, Math.trunc(available))
      : 99;
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(maxByStock, parsed);
}

/**
 * 构建双向同步给后端 Java/Python 的安全 uiState 载荷（受控白名单与条数上限）。
 */
export function buildUiStatePayload(options: {
  selectedSkuIds?: unknown;
  itemQuantities?: Record<string, unknown> | null;
  activeCanvasTab?: string | null;
}): AiUiStatePayload {
  const selectedSkuIds: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(options?.selectedSkuIds)) {
    for (const raw of options.selectedSkuIds) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      selectedSkuIds.push(id);
      if (selectedSkuIds.length >= 20) break;
    }
  }
  const itemQuantities: Record<string, number> = {};
  if (options?.itemQuantities && typeof options.itemQuantities === 'object') {
    let count = 0;
    for (const [rawKey, rawVal] of Object.entries(options.itemQuantities)) {
      const id = String(rawKey || '').trim();
      const qty = Math.trunc(Number(rawVal));
      if (!id || !seen.has(id) || !Number.isFinite(qty) || qty < 1) continue;
      itemQuantities[id] = Math.min(99, qty);
      count += 1;
      if (count >= 20) break;
    }
  }
  const rawTab = String(options?.activeCanvasTab || '').trim() as CanvasTabKey;
  const activeCanvasTab = VALID_CANVAS_TABS.has(rawTab) ? rawTab : null;
  return { selectedSkuIds, itemQuantities, activeCanvasTab };
}

/**
 * 构建提案确认提交体（ConfirmProposalRequestDTO），同步用户在右侧画布中精调后的单品数量。
 */
export function buildConfirmProposalPayload(
  selectedSkuIds: string[],
  itemQuantities?: Record<string, number> | null,
): { selectedSkuIds: string[]; itemQuantities?: Record<string, number> } {
  const chosen: string[] = [];
  const seen = new Set<string>();
  for (const raw of Array.isArray(selectedSkuIds) ? selectedSkuIds : []) {
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    chosen.push(id);
  }
  const sanitizedQuantities: Record<string, number> = {};
  if (itemQuantities && typeof itemQuantities === 'object') {
    for (const skuId of chosen) {
      if (Object.prototype.hasOwnProperty.call(itemQuantities, skuId)) {
        const qty = Math.trunc(Number(itemQuantities[skuId]));
        if (Number.isFinite(qty) && qty >= 1) {
          sanitizedQuantities[skuId] = Math.min(99, qty);
        }
      }
    }
  }
  return Object.keys(sanitizedQuantities).length > 0
    ? { selectedSkuIds: chosen, itemQuantities: sanitizedQuantities }
    : { selectedSkuIds: chosen };
}

/**
 * 按“今天 / 近7天 / 更早”对会话历史进行自然日期分组，保持原序且跳过空分组。
 */
export function groupConversationsByDate<T extends { lastActiveAt?: string; createdAt?: string }>(
  conversations: T[],
  nowMs = Date.now(),
): ConversationDateGroup<T>[] {
  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const weekStartMs = todayStartMs - 6 * 24 * 60 * 60 * 1000;

  const today: T[] = [];
  const week: T[] = [];
  const earlier: T[] = [];

  for (const item of Array.isArray(conversations) ? conversations : []) {
    if (!item || typeof item !== 'object') continue;
    const rawTime = item.lastActiveAt || item.createdAt;
    const ts = rawTime ? Date.parse(rawTime) : Number.NaN;
    if (Number.isFinite(ts) && ts >= todayStartMs) {
      today.push(item);
    } else if (Number.isFinite(ts) && ts >= weekStartMs) {
      week.push(item);
    } else {
      earlier.push(item);
    }
  }

  const groups: ConversationDateGroup<T>[] = [];
  if (today.length) groups.push({ key: 'today', label: '今天', items: today });
  if (week.length) groups.push({ key: 'week', label: '近7天', items: week });
  if (earlier.length) groups.push({ key: 'earlier', label: '更早', items: earlier });
  return groups;
}

/**
 * 为缺失商品图生成克制、高辨识度的编辑风品类色块主题（按品类码或标题关键词确定性映射）。
 */
export function resolveEditorialCategoryTheme(
  categoryCode?: string | null,
  title?: string | null,
): EditorialCategoryTheme {
  const code = String(categoryCode || '')
    .trim()
    .toLowerCase();
  const cleanTitle = String(title || '').trim();
  const monogram = cleanTitle.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 2) || '好物';

  if (
    /fruit|produce|fresh/.test(code) ||
    /(水果|鲜切|苹果|草莓|蓝莓|葡萄|西瓜|芒果|橙|果切|芭乐|柚)/.test(cleanTitle)
  ) {
    return { tone: 'fruit', label: '鲜果优选', monogram };
  }
  if (
    /stationery|study|book|office/.test(code) ||
    /(中性笔|钢笔|笔记本|错题本|荧光笔|文具|尺|胶带|文件夹|草稿纸|修正带)/.test(cleanTitle)
  ) {
    return { tone: 'stationery', label: '学习文具', monogram };
  }
  if (
    /digital|tech|electronic|3c|accessory/.test(code) ||
    /(充电|数据线|耳机|鼠标|键盘|支架|台灯|电池|插排|U盘|数码)/.test(cleanTitle)
  ) {
    return { tone: 'digital', label: '数码配件', monogram };
  }
  if (
    /daily|dorm|living|home|clean/.test(code) ||
    /(抽纸|纸巾|洗衣|衣架|拖鞋|毛巾|牙膏|湿巾|垃圾袋|收纳|洗发|日用)/.test(cleanTitle)
  ) {
    return { tone: 'daily', label: '宿舍日用', monogram };
  }
  return { tone: 'food', label: '零食饮品', monogram };
}

function cleanNonEmptyText(raw: unknown): string {
  return typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
}

/**
 * 判断推荐理由是否为后端/求解器生成的通用兜底文案（可被水合块里的具体卖点覆盖）。
 */
export function isGenericProposalReason(raw?: unknown): boolean {
  const text = cleanNonEmptyText(raw);
  if (!text) return true;
  return (
    text.includes('数量、库存和预算已校验') ||
    text.includes('数量、库存和总预算已校验') ||
    text.includes('数量、库存与预算已校验') ||
    text === '校内现货实时核验'
  );
}

/**
 * 从消息或流式块列表的 proposal_cards / compare_matrix 块中提取按 skuId 索引的展示元数据
 * （badge 权衡标签、具体推荐理由、品类名称、门店名称、库存文案）。
 */
export function extractProposalBlockItemMetaBySku(
  blocks: unknown,
): Record<string, ProposalBlockItemMeta> {
  const result: Record<string, ProposalBlockItemMeta> = {};
  if (!Array.isArray(blocks) || !blocks.length) return result;

  const uiBlocks = blocks.filter(
    (b): b is { kind?: string; component?: string; status?: string; props?: Record<string, any> } =>
      Boolean(b) &&
      typeof b === 'object' &&
      (b as Record<string, unknown>).kind === 'ui' &&
      (b as Record<string, unknown>).status !== 'dropped' &&
      ((b as Record<string, unknown>).component === 'proposal_cards' ||
        (b as Record<string, unknown>).component === 'compare_matrix'),
  );

  // 优先吸收 proposal_cards，再用 compare_matrix 补齐缺失字段
  const orderedBlocks = [
    ...uiBlocks.filter((b) => b.component === 'proposal_cards'),
    ...uiBlocks.filter((b) => b.component === 'compare_matrix'),
  ];

  const ensureEntry = (skuId: string): ProposalBlockItemMeta => {
    if (!result[skuId]) result[skuId] = {};
    return result[skuId];
  };

  for (const block of orderedBlocks) {
    const propsObj = block.props && typeof block.props === 'object' ? block.props : null;
    if (!propsObj) continue;

    if (Array.isArray(propsObj.items)) {
      for (const rawItem of propsObj.items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const skuId = cleanNonEmptyText((rawItem as Record<string, unknown>).skuId);
        if (!skuId) continue;
        const entry = ensureEntry(skuId);
        const badge = cleanNonEmptyText((rawItem as Record<string, unknown>).badge);
        const categoryName = cleanNonEmptyText((rawItem as Record<string, unknown>).categoryName);
        const merchantName = cleanNonEmptyText((rawItem as Record<string, unknown>).merchantName);
        const stockText = cleanNonEmptyText((rawItem as Record<string, unknown>).stockText);
        const reason = cleanNonEmptyText((rawItem as Record<string, unknown>).reason);

        if (badge && !entry.badge) entry.badge = badge;
        if (categoryName && !entry.categoryName) entry.categoryName = categoryName;
        if (merchantName && !entry.merchantName) entry.merchantName = merchantName;
        if (stockText && !entry.stockText) entry.stockText = stockText;
        if (reason) {
          if (
            !entry.reason ||
            (isGenericProposalReason(entry.reason) && !isGenericProposalReason(reason))
          ) {
            entry.reason = reason;
          }
        }
      }
    }

    const badgeBySku = propsObj.badgeBySku;
    if (badgeBySku && typeof badgeBySku === 'object' && !Array.isArray(badgeBySku)) {
      for (const [rawSkuId, rawBadge] of Object.entries(badgeBySku as Record<string, unknown>)) {
        const skuId = cleanNonEmptyText(rawSkuId);
        const badge = cleanNonEmptyText(rawBadge);
        if (!skuId || !badge) continue;
        const entry = ensureEntry(skuId);
        if (!entry.badge) entry.badge = badge;
      }
    }
  }

  return result;
}

function getMessageProposalIdCandidates(msg: unknown): string[] {
  if (!msg || typeof msg !== 'object') return [];
  const rec = msg as Record<string, any>;
  const ids: string[] = [];
  const snapPid = cleanNonEmptyText(rec.proposalSnapshot?.proposalId);
  if (snapPid) ids.push(snapPid);
  const directPid = cleanNonEmptyText(rec.proposalId);
  if (directPid && !ids.includes(directPid)) ids.push(directPid);
  if (Array.isArray(rec.blocks)) {
    for (const b of rec.blocks) {
      if (b && b.kind === 'ui' && b.component === 'proposal_cards' && b.status !== 'dropped') {
        const bPid = cleanNonEmptyText(b.props?.proposalId);
        if (bPid && !ids.includes(bPid)) ids.push(bPid);
      }
    }
  }
  return ids;
}

/**
 * 为当前活跃提案抽取匹配的块级展示元数据（badge、具体理由等）：
 * 1) 实时流式阶段且存在 streamingBlocks 时优先读取流式水合块；
 * 2) 否则优先匹配持有 activeProposalId 的助手消息；
 * 3) 若尚未绑定 proposalId，回退到最新包含 proposal_cards / compare_matrix 的助手消息，避免跨轮次串味。
 */
export function extractActiveProposalBlockItemMetaBySku(options: {
  messages?: unknown[];
  activeProposalId?: string | null;
  streamingBlocks?: unknown[];
  thinking?: boolean;
}): Record<string, ProposalBlockItemMeta> {
  const pid = cleanNonEmptyText(options?.activeProposalId);
  const streamingBlocks = Array.isArray(options?.streamingBlocks) ? options.streamingBlocks : [];
  if (options?.thinking && streamingBlocks.length > 0 && !pid) {
    return extractProposalBlockItemMetaBySku(streamingBlocks);
  }

  const msgs = Array.isArray(options?.messages) ? options.messages : [];
  if (pid) {
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i] as Record<string, any> | null;
      if (!msg || msg.role !== 'assistant') continue;
      const msgPids = getMessageProposalIdCandidates(msg);
      if (msgPids.includes(pid)) {
        return extractProposalBlockItemMetaBySku(msg.blocks);
      }
    }
  }

  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const msg = msgs[i] as Record<string, any> | null;
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.blocks)) continue;
    const hasRelevantBlock = msg.blocks.some(
      (b: any) =>
        b &&
        b.kind === 'ui' &&
        b.status !== 'dropped' &&
        (b.component === 'proposal_cards' || b.component === 'compare_matrix'),
    );
    if (!hasRelevantBlock) continue;
    if (pid) {
      const msgPids = getMessageProposalIdCandidates(msg);
      if (msgPids.length > 0 && !msgPids.includes(pid)) {
        return {};
      }
    }
    return extractProposalBlockItemMetaBySku(msg.blocks);
  }

  if (streamingBlocks.length > 0) {
    return extractProposalBlockItemMetaBySku(streamingBlocks);
  }
  return {};
}

/**
 * 将按 skuId 索引的块级元数据安全合并进提案/对比商品列表，不丢失已有字段，并优先用具体卖点替换通用兜底理由。
 */
export function mergeProposalItemsMeta<T extends Record<string, any>>(
  items: T[],
  metaBySku?: Record<string, ProposalBlockItemMeta> | null,
): T[] {
  if (!Array.isArray(items)) return [];
  const lookup = metaBySku && typeof metaBySku === 'object' ? metaBySku : null;
  return items.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    const skuId = cleanNonEmptyText(raw.skuId);
    const meta = skuId && lookup ? lookup[skuId] : undefined;
    if (!meta) return { ...raw };

    const merged: Record<string, any> = { ...raw };
    const badge = cleanNonEmptyText(raw.badge) || cleanNonEmptyText(meta.badge);
    if (badge) merged.badge = badge;

    const categoryName =
      cleanNonEmptyText(raw.categoryName) || cleanNonEmptyText(meta.categoryName);
    if (categoryName) merged.categoryName = categoryName;

    const merchantName =
      cleanNonEmptyText(raw.merchantName) || cleanNonEmptyText(meta.merchantName);
    if (merchantName) merged.merchantName = merchantName;

    const stockText = cleanNonEmptyText(raw.stockText) || cleanNonEmptyText(meta.stockText);
    if (stockText) merged.stockText = stockText;

    const existingReason = cleanNonEmptyText(raw.reason);
    const metaReason = cleanNonEmptyText(meta.reason);
    if (
      metaReason &&
      (!existingReason ||
        (isGenericProposalReason(existingReason) && !isGenericProposalReason(metaReason)))
    ) {
      merged.reason = metaReason;
    }
    return merged as T;
  });
}

// ============================================================================
// Wave 1 ChatGPT Web 纯前端辅助函数（复制清洗、前置骨架判定、取消留痕、压缩对比条、图片校验）
// ============================================================================

const SKU_MARKUP_RE = /\[\[sku:[^|\[\]\n<>]{1,80}\|([^\[\]\n]{1,80})\]\]/g;
const CITE_MARKUP_RE = /\[\[cite:[^|\[\]\n<>]{1,80}\|([^\[\]\n]{1,80})\]\]/g;

/**
 * 将助手回答清洗为可直接粘贴的干净 Markdown：
 * - `[[sku:id|label]]` → `label`
 * - `[[cite:id|label]]` → `[label]`
 * - 移除残留 `:::ui[...] :::` 指令块并收敛多余空行。
 */
export function stripGenUiMarkupForCopy(text?: string | null): string {
  const raw = String(text || '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return '';
  const withoutDirectives = raw.includes(':::')
    ? raw.replace(LEAKED_GENUI_BLOCK_RE, '').replace(LEAKED_GENUI_UNCLOSED_RE, '')
    : raw;
  return withoutDirectives
    .replace(SKU_MARKUP_RE, '$1')
    .replace(CITE_MARKUP_RE, '[$1]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从消息对象提取干净可复制文本（优先合并结构化 markdown 块，否则取 message.content）。
 */
export function extractCopyableMarkdown(message: {
  content?: string | null;
  blocks?: Array<{ kind?: string; status?: string; text?: string | null }> | null;
}): string {
  if (Array.isArray(message?.blocks) && message.blocks.length > 0) {
    const mdParts = message.blocks
      .filter((b) => b && b.kind === 'markdown' && b.status !== 'dropped')
      .map((b) => stripGenUiMarkupForCopy(b.text))
      .filter(Boolean);
    if (mdParts.length > 0) {
      return mdParts.join('\n\n');
    }
  }
  return stripGenUiMarkupForCopy(message?.content);
}

const PROACTIVE_SHOPPING_SIGNAL_RE =
  /(推荐|买|搭配|搭单|套餐|对比|横评|PK|pk|预算|\d+\s*(?:元|块)|便宜|划算|性价比|零食|饮品|饮料|咖啡|乌龙|茶|牛奶|酸奶|泡面|夜宵|早餐|水果|文具|日用|现货|哪款|来点|找|换一款|替代|同款|加购|无糖|低糖|提神|解渴|充饥)/;
const PROACTIVE_POLICY_OR_CHAT_RE =
  /(几点关门|营业时间|什么时候关门|开门时间|售后|退货|退款|规则|自提点在哪|怎么取|如何取|取货码|取件码|客服|配送费|免运费|发票|投诉|联系方式|^(?:你好|您好|在吗|谢谢|感谢|hi|hello|hey)[!！。.?？\s]*$)/i;

/**
 * 判断流式核验阶段是否应主动渲染前置商品骨架 shimmer：
 * - 商品选购/搭配/对比需求返回 true；
 * - 纯订单进度查询、纯门店营业/售后规则问答或纯寒暄返回 false。
 */
export function shouldShowProactiveProductSkeleton(question?: string | null): boolean {
  const clean = String(question || '').trim();
  if (!clean) return false;
  if (isOrderInquiryAnswer(clean, '')) return false;
  if (PROACTIVE_SHOPPING_SIGNAL_RE.test(clean)) return true;
  if (PROACTIVE_POLICY_OR_CHAT_RE.test(clean)) return false;
  return true;
}

/**
 * 当同一条消息同时存在 proposal_cards 与 compare_matrix 块时，
 * 内联流将 compare_matrix 收敛为紧凑摘要条（点击直达画布「参数对比」完整矩阵），避免双倍卡片堆叠。
 */
export function shouldUseCompactCompareStrip(blocks: unknown): boolean {
  if (!Array.isArray(blocks) || blocks.length < 2) return false;
  let hasProposalCards = false;
  let hasCompareMatrix = false;
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    const rec = b as Record<string, unknown>;
    if (rec.kind !== 'ui' || rec.status === 'dropped') continue;
    if (rec.component === 'proposal_cards') hasProposalCards = true;
    if (rec.component === 'compare_matrix') hasCompareMatrix = true;
  }
  return hasProposalCards && hasCompareMatrix;
}

export interface CompareMatrixStripSummary {
  count: number;
  winnerTitle: string;
  priceRangeText: string;
  summaryText: string;
}

function formatYuanCompact(cent: number): string {
  const yuan = cent / 100;
  return Number.isInteger(yuan) ? `¥${yuan}` : `¥${yuan.toFixed(2)}`;
}

/**
 * 从 compare_matrix 块提取单行紧凑摘要信息（商品数、综合优选、价格区间）。
 */
export function summarizeCompareMatrixStrip(block: unknown): CompareMatrixStripSummary | null {
  if (!block || typeof block !== 'object') return null;
  const propsObj = (block as Record<string, any>).props;
  const rawItems = Array.isArray(propsObj?.items)
    ? propsObj.items.filter((i: unknown) => Boolean(i && typeof i === 'object'))
    : [];
  if (rawItems.length < 2) return null;

  const winnerSkuId = cleanNonEmptyText(propsObj?.winnerSkuId);
  const winnerItem =
    (winnerSkuId && rawItems.find((i: any) => cleanNonEmptyText(i.skuId) === winnerSkuId)) ||
    rawItems.find((i: any) => /优选|推荐|最佳/.test(cleanNonEmptyText(i.badge))) ||
    rawItems[0];
  const winnerTitle = cleanNonEmptyText(winnerItem?.title);

  const prices = rawItems
    .map((i: any) => Math.trunc(Number(i?.priceCent || 0)))
    .filter((n: number) => Number.isFinite(n) && n > 0);
  let priceRangeText = '';
  if (prices.length > 0) {
    const minCent = Math.min(...prices);
    const maxCent = Math.max(...prices);
    priceRangeText =
      minCent === maxCent
        ? formatYuanCompact(minCent)
        : `${formatYuanCompact(minCent)}–${formatYuanCompact(maxCent)}`;
  }

  const parts = [`已参数对比 ${rawItems.length} 款商品`];
  if (winnerTitle) parts.push(`综合优选：${winnerTitle}`);
  if (priceRangeText) parts.push(`价格区间 ${priceRangeText}`);

  return {
    count: rawItems.length,
    winnerTitle,
    priceRangeText,
    summaryText: parts.join(' · '),
  };
}

/**
 * 构造非破坏性「已停止生成」助手消息：保留已流式输出的文本与已水合块，丢弃未水合骨架，空内容时回退友好文案。
 */
export function buildCancelledAssistantMessage(options: {
  id?: string;
  streamedText?: string | null;
  streamedBlocks?: Array<Record<string, any>> | null;
  questionText?: string | null;
  time?: string;
}): Record<string, any> {
  const rawBlocks = Array.isArray(options.streamedBlocks) ? options.streamedBlocks : [];
  const keptBlocks: Array<Record<string, any>> = [];
  const mdTexts: string[] = [];

  for (const b of rawBlocks) {
    if (!b || typeof b !== 'object' || b.status === 'dropped') continue;
    if (b.kind === 'markdown') {
      const cleanMd = String(b.text || '')
        .replace(LEAKED_GENUI_BLOCK_RE, '')
        .replace(LEAKED_GENUI_UNCLOSED_RE, '')
        .trim();
      if (cleanMd) {
        mdTexts.push(cleanMd);
        keptBlocks.push({ ...b, text: cleanMd, status: 'done' });
      }
    } else if (b.kind === 'ui' && b.status !== 'skeleton') {
      keptBlocks.push({ ...b, status: b.status === 'streaming' ? 'hydrated' : b.status });
    }
  }

  const cleanText = String(options.streamedText || '')
    .replace(LEAKED_GENUI_BLOCK_RE, '')
    .replace(LEAKED_GENUI_UNCLOSED_RE, '')
    .trim();

  const mergedText = mdTexts.length > 0 ? mdTexts.join('\n\n') : cleanText;
  const hasHydratedUi = keptBlocks.some((b) => b.kind === 'ui');
  const content = mergedText || (hasHydratedUi ? '' : '已停止生成。');

  return {
    id: options.id || `assistant-cancelled-${Date.now()}`,
    role: 'assistant',
    content: content || '已停止生成。',
    displayedContent: content || '已停止生成。',
    streamingReveal: false,
    cancelled: true,
    blocks: hasHydratedUi ? keptBlocks : [],
    questionText: String(options.questionText || ''),
    citations: [],
    time: options.time || '刚刚',
  };
}

export const COMPOSER_IMAGE_ALLOWED_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;

export const COMPOSER_IMAGE_MAX_BYTES = 2_000_000;

const ALLOWED_IMAGE_EXT_RE = /\.(?:jpe?g|png|webp|gif)$/i;

export interface ComposerImageAttachment {
  dataUrl: string;
  base64: string;
  filename: string;
  contentType: string;
  sizeBytes?: number;
}

/**
 * 校验输入框附件图片格式与体积（JPG/PNG/WebP/GIF，且 <= 2MB，与后端 ImageSearchRequest 校验保持一致）。
 */
export function validateComposerImageFile(
  file: { type?: string; size?: number; name?: string } | null | undefined,
): { valid: boolean; error: string } {
  if (!file) return { valid: false, error: '请选择一张商品图片' };
  const type = String(file.type || '')
    .trim()
    .toLowerCase();
  const name = String(file.name || '').trim();
  const mimeAllowed = (COMPOSER_IMAGE_ALLOWED_MIMES as readonly string[]).includes(type);
  const extAllowed = !type && ALLOWED_IMAGE_EXT_RE.test(name);
  if (!mimeAllowed && !extAllowed) {
    return { valid: false, error: '仅支持 JPG、PNG、WebP 或 GIF 格式的图片' };
  }
  const size = Number(file.size ?? 0);
  if (!Number.isFinite(size) || size <= 0 || size > COMPOSER_IMAGE_MAX_BYTES) {
    return { valid: false, error: '图片大小不能超过 2MB' };
  }
  return { valid: true, error: '' };
}

/**
 * 将已校验的图片文件读取为 DataURL + 纯 Base64，用于输入框缩略图预览与 /api/v1/ai/image-search 上传。
 */
export function readImageFileAsDataUrl(
  file: Blob & { name?: string; type?: string; size?: number },
): Promise<ComposerImageAttachment> {
  return new Promise((resolve, reject) => {
    const check = validateComposerImageFile(file);
    if (!check.valid) {
      reject(new Error(check.error));
      return;
    }
    if (typeof FileReader === 'undefined') {
      reject(new Error('当前环境不支持读取图片文件'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx < 0) {
        reject(new Error('图片读取失败，请重试'));
        return;
      }
      resolve({
        dataUrl,
        base64: dataUrl.slice(commaIdx + 1),
        filename: String(file.name || '').trim() || 'image.png',
        contentType: String(file.type || '').trim() || 'image/png',
        sizeBytes: typeof file.size === 'number' ? file.size : undefined,
      });
    };
    reader.onerror = () => {
      reject(new Error('图片读取失败，请重试'));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 将以图搜商品识别结果与用户附言融合为清晰的导购提问文本（严格控长在 460 字内）。
 */
export function buildImageSearchFollowupPrompt(
  result: { recognizedName?: string | null; keywords?: string[] | null } | null | undefined,
  userText?: string | null,
): string {
  const hint = String(userText || '').trim();
  const recognized = cleanNonEmptyText(result?.recognizedName);
  const keywords = Array.isArray(result?.keywords)
    ? result.keywords
        .map((k) => cleanNonEmptyText(k))
        .filter((k) => Boolean(k) && k !== recognized)
        .slice(0, 3)
    : [];

  let combined = '';
  if (hint && recognized) {
    const kwPart = keywords.length ? `，关键词：${keywords.join('、')}` : '';
    combined = `${hint}（图片识别商品：${recognized}${kwPart}）`;
  } else if (recognized) {
    const kwPart = keywords.length ? `（${keywords.join('、')}）` : '';
    combined = `帮我找校内现货「${recognized}」${kwPart}并推荐高性价比搭配`;
  } else if (keywords.length > 0) {
    combined = hint
      ? `${hint}（图片关键词：${keywords.join('、')}）`
      : `帮我找校内现货「${keywords.join('、')}」并推荐高性价比搭配`;
  } else {
    combined = hint || '请根据我刚才上传的图片帮我推荐校内同款现货';
  }
  return combined.length > 460 ? combined.slice(0, 460) : combined;
}

// ============================================================================
// Wave 2 Canvas Power-Features, Reactive Budget, Compare Diff & Sidebar Prefs
// ============================================================================

export const CANVAS_WIDTH_STORAGE_KEY = 'campus:ai:canvasWidth';
export const DEFAULT_CANVAS_WIDTH_PX = 448;
export const MIN_CANVAS_WIDTH_PX = 360;
export const MAX_CANVAS_WIDTH_PX = 640;

/**
 * 将桌面端右侧画布宽度严格钳位在 [360px, min(640px, 54vw)]，确保双栏可读性与自适应边界。
 */
export function clampCanvasWidth(rawWidth: unknown, viewportWidth?: number | null): number {
  const vw =
    typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : null;
  const maxByViewport = vw
    ? Math.min(MAX_CANVAS_WIDTH_PX, Math.floor(vw * 0.54))
    : MAX_CANVAS_WIDTH_PX;
  const maxAllowed = Math.max(MIN_CANVAS_WIDTH_PX, maxByViewport);
  const parsed = Number(rawWidth);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return Math.min(maxAllowed, Math.max(MIN_CANVAS_WIDTH_PX, DEFAULT_CANVAS_WIDTH_PX));
  }
  return Math.round(Math.min(maxAllowed, Math.max(MIN_CANVAS_WIDTH_PX, parsed)));
}

export function readStoredCanvasWidth(
  viewportWidth?: number | null,
  storage?: Pick<Storage, 'getItem'> | null,
): number {
  const fallback = clampCanvasWidth(DEFAULT_CANVAS_WIDTH_PX, viewportWidth);
  try {
    const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!targetStorage || typeof targetStorage.getItem !== 'function') return fallback;
    const raw = targetStorage.getItem(CANVAS_WIDTH_STORAGE_KEY);
    if (!raw) return fallback;
    return clampCanvasWidth(Number(raw), viewportWidth);
  } catch {
    return fallback;
  }
}

export function persistCanvasWidth(
  widthPx: unknown,
  viewportWidth?: number | null,
  storage?: Pick<Storage, 'setItem'> | null,
): number {
  const clamped = clampCanvasWidth(widthPx, viewportWidth);
  try {
    const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!targetStorage || typeof targetStorage.setItem !== 'function') return clamped;
    targetStorage.setItem(CANVAS_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // 隐私模式或受限沙箱静默跳过
  }
  return clamped;
}

const SWAP_INTENT_PHRASES: Record<string, string> = {
  cheaper: '性价比更高的同品类校内现货',
  换更实惠: '性价比更高的同品类校内现货',
  flavor: '其他口味或规格的校内现货',
  换其他口味: '其他口味或规格的校内现货',
  sameStore: '同店可一起自提的校内现货',
  换同店: '同店可一起自提的校内现货',
};

/**
 * 清理单品换款提示词里的品牌括号备注与末尾容量/重量/规格包装词，
 * 在保留核心商品名的前提下生成更自然的换款指令（如 `乳酸菌饮品 100ml×5（晨枝）` → `乳酸菌饮品`）。
 */
function sanitizeSwapTargetTitle(title: string): string {
  const raw = String(title || '').trim();
  if (!raw) return '';
  let candidate = raw
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const trailingPackPatterns = [
    /[\s/·-]*\d+\s*[×xX*]\s*\d+(?:\.\d+)?\s*(?:ml|mL|ML|l|L|kg|KG|g|G|克|千克|毫升|升)(?:\s*(?:杯装|盒装|瓶装|罐装|袋装|桶装|听装|支装|包装|套装|装|瓶|罐|袋|盒|杯|包|支|听|桶|颗|粒|片))?$/,
    /[\s/·-]*\d+(?:\.\d+)?\s*(?:ml|mL|ML|l|L|kg|KG|g|G|克|千克|毫升|升)(?:\s*[×xX*]\s*\d+)?(?:\s*(?:杯装|盒装|瓶装|罐装|袋装|桶装|听装|支装|包装|套装|装|瓶|罐|袋|盒|杯|包|支|听|桶|颗|粒|片))?$/,
    /[\s/·-]*[×xX*]\s*\d+(?:\s*(?:杯装|盒装|瓶装|罐装|袋装|桶装|听装|支装|包装|套装|装|瓶|罐|袋|盒|杯|包|支|听|桶|颗|粒|片))?$/,
  ];

  let prev = '';
  while (candidate && candidate !== prev) {
    prev = candidate;
    for (const pattern of trailingPackPatterns) {
      candidate = candidate.replace(pattern, '').trim();
    }
    candidate = candidate.replace(/[\s/·\-—]+$/g, '').trim();
  }

  return candidate && /[\u4e00-\u9fa5A-Za-z]/.test(candidate) ? candidate : raw;
}

/**
 * 构造不丢其余搭配的单品换款自然语言指令（支持可选换款意图标签）。
 */
export function buildSwapProposalPrompt(title: string, intent?: string | null): string {
  const cleanTitle = sanitizeSwapTargetTitle(title);
  if (!cleanTitle) return '';
  const rawIntent = String(intent || '').trim();
  const intentPhrase = SWAP_INTENT_PHRASES[rawIntent] || rawIntent || '同价位其他校内现货';
  return `保留其余搭配，把「${cleanTitle}」换成${intentPhrase}`;
}

export interface CompareFilterableRow {
  key: string;
  label: string;
  kind?: string;
  valuesBySku?: Record<string, unknown>;
  values?: Record<string, unknown> | unknown[];
  cells?: Record<string, unknown> | unknown[];
}

export type CompareRowWithDiff<T extends CompareFilterableRow = CompareFilterableRow> = T & {
  hasDiff: boolean;
};

function normalizeCompareCellText(raw: unknown): string {
  const text = String(raw ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  if (!text) return '';
  const yenMatch = text.match(/^[¥￥]\s*(\d+(?:\.\d+)?)$/);
  if (yenMatch) {
    const num = Number(yenMatch[1]);
    if (Number.isFinite(num)) return `¥${num.toFixed(2)}`;
  }
  return text;
}

function readRowCellValueForSku(
  row: CompareFilterableRow,
  skuId: string,
  skuIndex: number,
): unknown {
  if (row.valuesBySku && typeof row.valuesBySku === 'object' && !Array.isArray(row.valuesBySku)) {
    return row.valuesBySku[skuId];
  }
  if (row.values) {
    if (Array.isArray(row.values)) return row.values[skuIndex];
    if (typeof row.values === 'object') return (row.values as Record<string, unknown>)[skuId];
  }
  if (row.cells) {
    if (Array.isArray(row.cells)) return row.cells[skuIndex];
    if (typeof row.cells === 'object') return (row.cells as Record<string, unknown>)[skuId];
  }
  return undefined;
}

function isPriceCompareRow(row: CompareFilterableRow): boolean {
  if (row.kind === 'price') return true;
  return /单价|价格|售价|price/i.test(String(row.label || row.key || ''));
}

/**
 * 过滤并标注横向参数对比矩阵的差异项：
 * - 逐行比对 >=2 个展示 SKU 的归一化单元格值并附带 `hasDiff` 标记；
 * - 无论单价是否一致，始终按原顺序保留「单价 / 价格」行，并与其余存在差异的行共同返回；
 * - 若不存在价格行且全部行均一致，保底保留首行避免折叠为空。
 */
export function filterCompareRowsDiffOnly<T extends CompareFilterableRow>(
  rows: T[],
  skuIds: string[],
  options?: { diffOnly?: boolean },
): CompareRowWithDiff<T>[] {
  const list = Array.isArray(rows) ? rows.filter((r) => Boolean(r && typeof r === 'object')) : [];
  const cleanSkus = Array.isArray(skuIds)
    ? skuIds.map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  const diffOnly = options?.diffOnly !== false;

  const annotated: CompareRowWithDiff<T>[] = list.map((row) => {
    if (cleanSkus.length < 2) {
      return { ...row, hasDiff: false };
    }
    const normalizedVals = cleanSkus.map((skuId, idx) =>
      normalizeCompareCellText(readRowCellValueForSku(row, skuId, idx)),
    );
    const hasDiff = new Set(normalizedVals).size >= 2;
    return { ...row, hasDiff };
  });

  if (!diffOnly) return annotated;

  const retained = annotated.filter((row) => isPriceCompareRow(row) || row.hasDiff);
  if (retained.length > 0) return retained;

  return annotated.length > 0 ? [annotated[0]] : [];
}

export interface LiveBudgetBreakdownItem {
  skuId: string;
  title: string;
  quantity: number;
  priceCent: number;
  subtotalCent: number;
}

export interface LiveBudgetBreakdownResult {
  items: LiveBudgetBreakdownItem[];
  usedCent: number;
  percent: number;
  progress: BudgetProgress;
}

/**
 * 根据用户在画布或行内卡片的实时勾选与数量编辑，计算响应式预算分解明细与进度百分比。
 */
export function computeLiveBudgetBreakdown(options: {
  items?: Array<Record<string, any>>;
  selectedIds?: string[];
  itemQuantities?: Record<string, number>;
  budgetMaxCent?: number | null;
}): LiveBudgetBreakdownResult {
  const selectedSet = new Set(
    (Array.isArray(options?.selectedIds) ? options.selectedIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );
  const quantities =
    options?.itemQuantities && typeof options.itemQuantities === 'object'
      ? options.itemQuantities
      : {};
  const breakdown: LiveBudgetBreakdownItem[] = [];
  let usedCent = 0;

  for (const item of Array.isArray(options?.items) ? options.items : []) {
    if (!item || typeof item !== 'object') continue;
    const skuId = String(item.skuId || '').trim();
    if (!skuId || !selectedSet.has(skuId)) continue;
    const rawQty = Object.prototype.hasOwnProperty.call(quantities, skuId)
      ? quantities[skuId]
      : item.quantity || 1;
    const available = typeof item.available === 'number' ? item.available : null;
    const quantity = clampItemQuantity(rawQty, available);
    const priceCent = Math.max(0, Math.trunc(Number(item.priceCent || 0)));
    const subtotalCent = priceCent * quantity;
    usedCent += subtotalCent;
    breakdown.push({
      skuId,
      title: String(item.title || '商品'),
      quantity,
      priceCent,
      subtotalCent,
    });
  }

  const progress = computeBudgetProgress(usedCent, options?.budgetMaxCent ?? null);
  return {
    items: breakdown,
    usedCent,
    percent: progress.ratio,
    progress,
  };
}

export interface SidebarThreadPrefs {
  titles: Record<string, string>;
  pinnedIds: string[];
  hiddenIds: string[];
}

const SIDEBAR_PREFS_STORAGE_PREFIX = 'campus:ai:sidebarPrefs:';

function sidebarPrefsStorageKey(actorId?: string | null): string {
  return SIDEBAR_PREFS_STORAGE_PREFIX + (String(actorId || '').trim() || 'guest');
}

function sanitizeIdList(raw: unknown, maxCount = 200): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const id = String(entry || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= maxCount) break;
  }
  return out;
}

function sanitizeSidebarThreadPrefs(raw: unknown): SidebarThreadPrefs {
  const rec =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const titles: Record<string, string> = {};
  if (rec.titles && typeof rec.titles === 'object' && !Array.isArray(rec.titles)) {
    let count = 0;
    for (const [rawId, rawTitle] of Object.entries(rec.titles as Record<string, unknown>)) {
      const id = String(rawId || '').trim();
      const title = String(rawTitle || '')
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 80);
      if (!id || !title) continue;
      titles[id] = title;
      count += 1;
      if (count >= 200) break;
    }
  }
  const hiddenIds = sanitizeIdList(rec.hiddenIds);
  const hiddenSet = new Set(hiddenIds);
  const pinnedIds = sanitizeIdList(rec.pinnedIds).filter((id) => !hiddenSet.has(id));
  return { titles, pinnedIds, hiddenIds };
}

/**
 * 读取按用户身份隔离的侧栏本地会话偏好（自定义标题、置顶、隐藏），兼容无 window/localStorage 环境。
 */
export function readSidebarThreadPrefs(
  actorId?: string | null,
  storage?: Pick<Storage, 'getItem'> | null,
): SidebarThreadPrefs {
  try {
    const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!targetStorage || typeof targetStorage.getItem !== 'function') {
      return { titles: {}, pinnedIds: [], hiddenIds: [] };
    }
    const raw = targetStorage.getItem(sidebarPrefsStorageKey(actorId));
    if (!raw) return { titles: {}, pinnedIds: [], hiddenIds: [] };
    return sanitizeSidebarThreadPrefs(JSON.parse(raw));
  } catch {
    return { titles: {}, pinnedIds: [], hiddenIds: [] };
  }
}

/**
 * 持久化侧栏本地会话偏好（按 actorId 隔离，结构对齐未来 Wave 3 服务端 PATCH/DELETE 同步）。
 */
export function writeSidebarThreadPrefs(
  actorId: string | null | undefined,
  prefs: Partial<SidebarThreadPrefs>,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): SidebarThreadPrefs {
  const clean = sanitizeSidebarThreadPrefs(prefs);
  try {
    const targetStorage = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!targetStorage || typeof targetStorage.setItem !== 'function') return clean;
    targetStorage.setItem(sidebarPrefsStorageKey(actorId), JSON.stringify(clean));
  } catch {
    // 隐私模式或受限沙箱静默跳过
  }
  return clean;
}

export interface SidebarConversationGroup<T> {
  key: 'pinned' | 'today' | 'week' | 'earlier';
  label: string;
  items: T[];
}

/**
 * 结合侧栏本地偏好（隐藏过滤、置顶分组优先）对历史会话进行分组：置顶 → 今天 → 近7天 → 更早。
 */
export function groupConversationsWithPrefs<
  T extends { id: string; lastActiveAt?: string; createdAt?: string },
>(
  conversations: T[],
  prefs?: Partial<SidebarThreadPrefs> | null,
  nowMs = Date.now(),
): SidebarConversationGroup<T>[] {
  const hiddenSet = new Set(Array.isArray(prefs?.hiddenIds) ? prefs.hiddenIds : []);
  const pinnedOrder = Array.isArray(prefs?.pinnedIds) ? prefs.pinnedIds : [];
  const pinnedSet = new Set(pinnedOrder);

  const visible = (Array.isArray(conversations) ? conversations : []).filter((c) =>
    Boolean(c && typeof c === 'object' && c.id && !hiddenSet.has(c.id)),
  );
  const byId = new Map(visible.map((c) => [c.id, c]));
  const pinnedItems: T[] = [];
  for (const pid of pinnedOrder) {
    const hit = byId.get(pid);
    if (hit) pinnedItems.push(hit);
  }
  const regularItems = visible.filter((c) => !pinnedSet.has(c.id));
  const groups: SidebarConversationGroup<T>[] = [];
  if (pinnedItems.length) {
    groups.push({ key: 'pinned', label: '置顶', items: pinnedItems });
  }
  for (const dateGroup of groupConversationsByDate(regularItems, nowMs)) {
    groups.push(dateGroup);
  }
  return groups;
}

/**
 * 解析会话展示标题：本地自定义标题 > 显式展示标题 > 服务端持久化 title（自动归纳短标题 / PATCH 重命名） > 末轮 summary 兜底。
 */
export function resolveConversationDisplayTitle(
  conversation?: {
    id?: string;
    title?: string | null;
    summary?: string | null;
    displayTitle?: string | null;
  } | null,
  customTitles?: Record<string, string> | string | null,
  fallback = '新对话',
): string {
  const convId = String(conversation?.id || '').trim();
  const custom =
    typeof customTitles === 'string'
      ? customTitles.trim()
      : convId && customTitles && typeof customTitles === 'object'
        ? String(customTitles[convId] || '').trim()
        : '';
  if (custom) return custom;
  const explicitDisplay = String(conversation?.displayTitle || '').trim();
  if (explicitDisplay) return explicitDisplay;
  const serverTitle = String(conversation?.title || '').trim();
  if (serverTitle) return serverTitle;
  const summary = String(conversation?.summary || '').trim();
  if (summary) return summary;
  return fallback;
}

/**
 * 将对话历史导出为结构干净、可直接阅读/分享的 Markdown 文档（自动剥离 GenUI 标记与指令块）。
 */
export function formatConversationMarkdownExport(
  title: string,
  messages: Array<{
    role?: string;
    content?: string | null;
    displayContent?: string | null;
    time?: string;
    blocks?: Array<{ kind?: string; status?: string; text?: string | null }> | null;
  }>,
): string {
  const cleanTitle = String(title || '').trim() || '青柠 AI 导购对话';
  const lines: string[] = [`# ${cleanTitle}`];
  const msgList = Array.isArray(messages) ? messages : [];
  for (const msg of msgList) {
    if (!msg || typeof msg !== 'object') continue;
    const isUser = msg.role === 'user';
    const body = isUser
      ? stripGenUiMarkupForCopy(msg.displayContent || msg.content || '')
      : extractCopyableMarkdown(msg);
    if (!body) continue;
    const roleLabel = isUser ? '用户' : '青柠 AI 导购';
    const timePart = msg.time ? ` (${String(msg.time).trim()})` : '';
    lines.push('', `## ${roleLabel}${timePart}`, '', body);
  }
  return lines.join('\n') + '\n';
}

/**
 * 清理知识引用标题末尾紧贴正文拼接的 6–8 位小写十六进制测试后缀（如 `青柠自提售后规则8871be` → `青柠自提售后规则`），
 * 保留正常年份、编号与中英文标题（如 `2026校园自提指南`、`校园自提规则2026`）。
 */
export function formatDisplayCitationTitle(title?: string | null): string {
  const raw = String(title ?? '').trim();
  if (!raw) return '';
  const cjkMatch = raw.match(/^(.*[\u4e00-\u9fa5])((?=[0-9a-f]{6,8}$)(?=.*[a-f])[0-9a-f]{6,8})$/);
  if (cjkMatch && cjkMatch[1].trim()) {
    return cjkMatch[1].trim();
  }
  const wordMatch = raw.match(
    /^(.*[A-Za-z])((?=[0-9a-f]{6,8}$)(?=.*[0-9])(?=.*[a-f])[0-9a-f]{6,8})$/,
  );
  if (wordMatch && wordMatch[1].trim()) {
    return wordMatch[1].trim();
  }
  return raw;
}
