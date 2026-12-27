/**
 * 导购工作台轻量纯函数集合：
 * - 从 GuideCanvasPane.vue 抽离纯计算工具，避免 Guide.vue 静态依赖遗留画布组件；
 * - 提供单轨结构化 `uiState.canvasVariables` 消毒与安全 `buildUiStatePayload` 构造。
 */

const VALID_CANVAS_TABS = new Set(['proposal', 'compare', 'bag', 'detail']);

export const CANVAS_VARIABLE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,23}$/;

const FORBIDDEN_VARIABLE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const CANVAS_VARIABLE_KEY_ALIASES = Object.freeze({
  预算上限: 'budget',
  总预算上限: 'budget',
  本轮预算上限: 'budget',
  同行人数: 'people',
  人数: 'people',
  拟入睡时间: 'sleepHour',
});

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]+/g;

/**
 * 消毒 OpenUI / 画布交互变量，输出严格白名单 `Record<string, string>`：
 * - 最多 12 个键；
 * - 允许剥离单前导 `$`（如 `$sleepHour` -> `sleepHour`）与已知中文别名，并严格校验 `/^[A-Za-z][A-Za-z0-9_]{0,23}$/`；
 * - 仅接受标量值（string / finite number / boolean），剔除控制字符并裁剪至 <= 24 字符。
 * @param {unknown} rawVariables
 * @returns {Record<string, string>}
 */
export function sanitizeCanvasVariables(rawVariables) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!rawVariables || typeof rawVariables !== 'object' || Array.isArray(rawVariables)) {
    return out;
  }
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(rawVariables)) {
    if (count >= 12) break;
    const trimmedKey = String(rawKey || '').trim();
    if (!trimmedKey) continue;
    const aliasedKey = Object.prototype.hasOwnProperty.call(CANVAS_VARIABLE_KEY_ALIASES, trimmedKey)
      ? CANVAS_VARIABLE_KEY_ALIASES[trimmedKey]
      : trimmedKey.startsWith('$')
        ? trimmedKey.slice(1)
        : trimmedKey;
    if (
      !aliasedKey ||
      FORBIDDEN_VARIABLE_KEYS.has(aliasedKey) ||
      !CANVAS_VARIABLE_KEY_RE.test(aliasedKey)
    ) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(out, aliasedKey)) continue;

    let scalar = '';
    if (typeof rawVal === 'string') {
      scalar = rawVal;
    } else if (typeof rawVal === 'number') {
      if (!Number.isFinite(rawVal)) continue;
      scalar = String(rawVal);
    } else if (typeof rawVal === 'boolean') {
      scalar = rawVal ? 'true' : 'false';
    } else {
      continue;
    }

    const cleaned = scalar.replace(CONTROL_CHARS_RE, '').trim().slice(0, 24);
    if (!cleaned) continue;
    out[aliasedKey] = cleaned;
    count += 1;
  }
  return out;
}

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
