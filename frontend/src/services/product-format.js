import { money } from './store.js';

/** 拆分价格为整数部分与小数部分（不强制补零，如 ¥12 -> { int: '12', dec: '' }）。 */
export function splitPriceParts(cent) {
  const formatted = String(money(cent)).replace(/^¥/, '');
  const dot = formatted.indexOf('.');
  if (dot < 0) return { int: formatted, dec: '' };
  return { int: formatted.slice(0, dot), dec: formatted.slice(dot) };
}

/** 商用商品卡片价格统一两位小数格式（小号 ¥ + 粗体整数 + 小号 .00/.80）。 */
export function formatCardPriceParts(cent) {
  const num = Number(cent);
  const safe = Number.isFinite(num) && num >= 0 ? num : 0;
  const fixed = (safe / 100).toFixed(2);
  const dot = fixed.indexOf('.');
  return { int: fixed.slice(0, dot), dec: fixed.slice(dot) };
}

/** 将校园自提门店全称精简为不截断的短地标标签（保留真实楼栋/食堂名）。 */
export function formatShortStoreLabel(rawName) {
  const text = String(rawName || '').trim();
  if (!text) return '校内自提点';
  const shortened = text
    .replace(/生活自提站$/, '')
    .replace(/连廊自提窗$/, '')
    .replace(/东侧自提店$/, '东侧')
    .replace(/活动中心鲜果站$/, '鲜果站')
    .replace(/自提站$/, '')
    .replace(/自提店$/, '')
    .replace(/自提窗$/, '')
    .trim();
  return shortened || text;
}

/** 基于真实在售同分类商品计算价格锚点（仅当确实为本类最低有效价时返回标签，不虚构对比价）。 */
export function resolveCategoryPriceAdvantage(product, catalog) {
  if (!product?.categoryCode || !Array.isArray(catalog)) return '';
  const activeMin = (p) => {
    const prices = (p.skus || [])
      .filter((s) => s.status === 'ACTIVE' && Number(s.available) > 0 && Number(s.priceCent) > 0)
      .map((s) => Number(s.priceCent));
    return prices.length ? Math.min(...prices) : 0;
  };
  const selfMin = activeMin(product);
  if (selfMin <= 0) return '';
  const peers = catalog.filter((p) => p?.categoryCode === product.categoryCode && activeMin(p) > 0);
  if (peers.length < 2) return '';
  const categoryLowest = Math.min(...peers.map(activeMin));
  if (selfMin === categoryLowest) {
    return '本类最低';
  }
  return '';
}
