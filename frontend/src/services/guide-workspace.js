/**
 * 导购工作台轻量纯函数集合：
 * - 从 GuideCanvasPane.vue / Guide.vue 抽离纯计算工具，避免 Guide.vue 静态依赖遗留画布组件并保持主页面精简；
 * - 复用 guide-conversation.js 单一权威 `sanitizeCanvasVariables`，提供安全 `buildUiStatePayload` 构造。
 */
import { CANVAS_VARIABLE_KEY_RE, sanitizeCanvasVariables } from './guide-conversation.js';

const VALID_CANVAS_TABS = new Set(['proposal', 'compare', 'bag', 'detail']);

export { CANVAS_VARIABLE_KEY_RE, sanitizeCanvasVariables };

/**
 * 将输入框键盘事件映射为提交 / 换行 / 拦截 / 忽略动作。
 */
export function resolveComposerKeyAction(event, { disabled = false, text = '' } = {}) {
  if (!event || event.key !== 'Enter') return 'noop';
  if (event.shiftKey) return 'newline';
  if (event.isComposing || event.keyCode === 229) return 'noop';
  if (disabled || !String(text || '').trim()) return 'prevent';
  return 'submit';
}

/**
 * 根据增量或全量 reset 载荷计算下一版 OpenUI 源码。
 * @param {unknown} prevOpenui
 * @param {Record<string, any> | null | undefined} [payload]
 * @returns {string}
 */
export function resolveNextOpenUiSource(prevOpenui, payload = {}) {
  if (payload?.reset) {
    return typeof payload?.openui === 'string' ? payload.openui : '';
  }
  if (typeof payload?.openui === 'string') {
    return payload.openui;
  }
  if (typeof payload?.openuiDelta === 'string') {
    return String(prevOpenui || '') + payload.openuiDelta;
  }
  return String(prevOpenui || '');
}

/**
 * 构建单流交错的实时 Intelligent UI 块列表：[blk-md-lead, blk-iui-*, blk-md-tail]。
 */
export function buildInterleavedLiveIuiBlocks(
  iuiBlock,
  fullText = '',
  splitLen = null,
  explicitLead = '',
) {
  if (!iuiBlock) return [];
  const raw = String(fullText || '');
  let leadText = '';
  let tailText = '';
  if (splitLen === null || splitLen === undefined) {
    leadText = raw || String(explicitLead || '');
    tailText = '';
  } else {
    const clamped = Math.max(0, Math.min(raw.length, Number(splitLen) || 0));
    leadText = raw.slice(0, clamped) || (raw.length === 0 ? String(explicitLead || '') : '');
    tailText = raw.slice(clamped);
  }
  return [
    ...(leadText.trim()
      ? [
          {
            id: 'blk-md-lead',
            index: 0,
            kind: 'markdown',
            component: null,
            status: 'streaming',
            text: leadText,
            props: null,
          },
        ]
      : []),
    {
      ...iuiBlock,
      index: 1,
    },
    ...(tailText.trim()
      ? [
          {
            id: 'blk-md-tail',
            index: 2,
            kind: 'markdown',
            component: null,
            status: 'streaming',
            text: tailText,
            props: null,
          },
        ]
      : []),
  ];
}

export const formatGuideTime = () =>
  new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

export const formatGuideHistoryTime = (value) => {
  if (!value) return '暂无时间';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '暂无时间'
    : date.toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
};

/**
 * 将单品数量严格钳位在合法区间（1..min(99, available)），避免超库存或非整数提交。
 */
export function clampCanvasQuantity(qty, available = null) {
  const parsed = Math.trunc(Number(qty));
  const maxByStock =
    typeof available === 'number' && Number.isFinite(available) && available > 0
      ? Math.min(99, Math.trunc(available))
      : 99;
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(maxByStock, parsed);
}

/**
 * 根据提案、对比与检视状态解析默认画布标签。
 */
export function resolveDefaultCanvasTab(options) {
  if (options?.preferredTab === 'detail' && options?.hasInspectItem) return 'detail';
  if (options?.preferredTab === 'compare' && options?.hasCompare) return 'compare';
  if (options?.preferredTab === 'bag') return 'bag';
  if (options?.preferredTab === 'proposal' && options?.hasProposal) return 'proposal';
  if (options?.hasProposal) return 'proposal';
  if (options?.hasCompare) return 'compare';
  return 'bag';
}

/**
 * 计算当前勾选 SKU 列表的实时方案总额（分）。
 */
export function computeCanvasProposalTotal(items, selectedIds, itemQuantities) {
  const selectedSet = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  let sum = 0;
  for (const item of Array.isArray(items) ? items : []) {
    const skuId = String(item?.skuId || '');
    if (!skuId || !selectedSet.has(skuId)) continue;
    const rawQty =
      itemQuantities && Object.prototype.hasOwnProperty.call(itemQuantities, skuId)
        ? itemQuantities[skuId]
        : item.quantity || 1;
    const qty = clampCanvasQuantity(rawQty, item.available);
    const price = Math.max(0, Math.trunc(Number(item.priceCent || 0)));
    sum += price * qty;
  }
  return sum;
}

/**
 * 构建双向同步给后端 Java/Python 的安全 uiState 载荷（受控白名单、条数上限与可选结构化 canvasVariables）。
 */
export function buildUiStatePayload(options) {
  const selectedSkuIds = [];
  const seen = new Set();
  if (Array.isArray(options?.selectedSkuIds)) {
    for (const raw of options.selectedSkuIds) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      selectedSkuIds.push(id);
      if (selectedSkuIds.length >= 20) break;
    }
  }
  const itemQuantities = {};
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
  const rawTab = String(options?.activeCanvasTab || '').trim();
  const activeCanvasTab = VALID_CANVAS_TABS.has(rawTab) ? rawTab : null;
  const canvasVariables = sanitizeCanvasVariables(options?.canvasVariables);
  return Object.keys(canvasVariables).length > 0
    ? { selectedSkuIds, itemQuantities, activeCanvasTab, canvasVariables }
    : { selectedSkuIds, itemQuantities, activeCanvasTab };
}
