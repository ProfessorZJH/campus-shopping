import { ref, watch, type InjectionKey, type Ref } from 'vue';
import type { OmegaAuthoritativeItem } from '../store/omegaMessageStore';

/**
 * 预算条多色微堆叠分段 ↔ 商品卡片悬停/点击高亮联动键（零侵入 omegaMessageStore 权威状态）。
 */
export interface OmegaHighlightContext {
  hoveredSlotId: Ref<string | null>;
  pinnedSlotId: Ref<string | null>;
  setHovered: (slotId: string | null) => void;
  togglePinned: (slotId: string) => void;
  clearPinned: () => void;
}

export const OMEGA_HIGHLIGHT_KEY: InjectionKey<OmegaHighlightContext> =
  Symbol('omega-highlight-context');

/** 克制、和谐、低饱和的金融级多色微堆叠预算条调色板（确保白底与浅灰底高辨识度）。 */
export const OMEGA_SEGMENT_COLORS = [
  '#10a37f', // 翡翠主色
  '#3b82f6', // 雾霭蓝
  '#6366f1', // 静谧靛
  '#0ea5a4', // 玉青色
  '#d97706', // 暖琥珀
  '#8b5cf6', // 淡丁香
  '#64748b', // 冷静岩灰
] as const;

export interface OmegaPriceParts {
  negative: boolean;
  intPart: string;
  decPart: string;
  formatted: string;
}

/** 拆分权威价格（分）为整数与两位小数，用于旗舰商业排版（弱化 ¥ + 大整数 + 角标小数）。 */
export function splitPriceParts(cent: number): OmegaPriceParts {
  const safe = Number.isFinite(cent) ? Math.round(cent) : 0;
  const negative = safe < 0;
  const abs = Math.abs(safe);
  const intNum = Math.floor(abs / 100);
  const decNum = abs % 100;
  const intPart = intNum.toLocaleString('en-US');
  const decPart = String(decNum).padStart(2, '0');
  return {
    negative,
    intPart,
    decPart,
    formatted: `${negative ? '-' : ''}¥${intPart}.${decPart}`,
  };
}

export type OmegaPlaceholderKind =
  | 'drink'
  | 'snack'
  | 'dairy'
  | 'fresh'
  | 'stationery'
  | 'daily'
  | 'digital'
  | 'default';

export interface OmegaPlaceholderMeta {
  kind: OmegaPlaceholderKind;
  bgFrom: string;
  bgTo: string;
  fg: string;
  glow: string;
}

const PLACEHOLDER_PALETTE: Record<OmegaPlaceholderKind, OmegaPlaceholderMeta> = {
  drink: {
    kind: 'drink',
    bgFrom: '#ecfdf5',
    bgTo: '#d1fae5',
    fg: '#047857',
    glow: 'rgba(16, 163, 127, 0.22)',
  },
  snack: {
    kind: 'snack',
    bgFrom: '#fffbeb',
    bgTo: '#fef3c7',
    fg: '#b45309',
    glow: 'rgba(217, 119, 6, 0.2)',
  },
  dairy: {
    kind: 'dairy',
    bgFrom: '#eff6ff',
    bgTo: '#dbeafe',
    fg: '#1d4ed8',
    glow: 'rgba(59, 130, 246, 0.18)',
  },
  fresh: {
    kind: 'fresh',
    bgFrom: '#f0fdf4',
    bgTo: '#dcfce7',
    fg: '#15803d',
    glow: 'rgba(22, 163, 74, 0.2)',
  },
  stationery: {
    kind: 'stationery',
    bgFrom: '#f5f3ff',
    bgTo: '#ede9fe',
    fg: '#6d28d9',
    glow: 'rgba(109, 40, 217, 0.18)',
  },
  daily: {
    kind: 'daily',
    bgFrom: '#f1f5f9',
    bgTo: '#e2e8f0',
    fg: '#334155',
    glow: 'rgba(71, 85, 105, 0.18)',
  },
  digital: {
    kind: 'digital',
    bgFrom: '#eef2ff',
    bgTo: '#e0e7ff',
    fg: '#4338ca',
    glow: 'rgba(67, 56, 202, 0.18)',
  },
  default: {
    kind: 'default',
    bgFrom: '#f4f6f8',
    bgTo: '#e9eef2',
    fg: '#475569',
    glow: 'rgba(15, 23, 42, 0.1)',
  },
};

/** 依据权威商品品类或标题推断无图时的柔和微渐变几何图标样式（禁止干瘪双字方块）。 */
export function resolvePlaceholderMeta(
  item: Pick<OmegaAuthoritativeItem, 'categoryName' | 'categoryCode' | 'title'> | null | undefined,
): OmegaPlaceholderMeta {
  const hay = `${item?.categoryName || ''} ${item?.categoryCode || ''} ${item?.title || ''}`;
  if (/茶|饮|水|咖啡|汽水|可乐|果汁|奶茶|drink|beverage/i.test(hay)) return PLACEHOLDER_PALETTE.drink;
  if (/牛奶|酸奶|乳|拿铁|dairy|milk/i.test(hay)) return PLACEHOLDER_PALETTE.dairy;
  if (/坚果|薯片|饼干|面包|蛋糕|零食|巧克力|糖|肉干|snack|bakery/i.test(hay)) return PLACEHOLDER_PALETTE.snack;
  if (/水果|苹果|香蕉|蔬菜|沙拉|生鲜|fruit|fresh/i.test(hay)) return PLACEHOLDER_PALETTE.fresh;
  if (/笔|本|纸|文具|笔记本|胶带|文件夹|stationery/i.test(hay)) return PLACEHOLDER_PALETTE.stationery;
  if (/纸巾|洗|皂|杯|伞|日用|清洁|daily/i.test(hay)) return PLACEHOLDER_PALETTE.daily;
  if (/耳机|充电|数据线|键盘|鼠标|u盘|数码|digital/i.test(hay)) return PLACEHOLDER_PALETTE.digital;
  return PLACEHOLDER_PALETTE.default;
}

/**
 * 轻量数值缓动（cubic-out），用于金额/件数/人均花费变化时的柔和滚动与微脉冲提示。
 * - 自动兼容 SSR / Node / `prefers-reduced-motion: reduce`（瞬间同步，零报错）；
 * - 不引入任何第三方动画依赖。
 */
export function useSmoothNumber(source: () => number, durationMs = 260) {
  const display = ref(source());
  const pulsing = ref(false);
  let rafId: number | null = null;
  let pulseTimer: ReturnType<typeof setTimeout> | null = null;

  const prefersReduced = () => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  };

  watch(source, (nextVal, prevVal) => {
    if (typeof nextVal !== 'number' || !Number.isFinite(nextVal)) return;
    const from = typeof prevVal === 'number' && Number.isFinite(prevVal) ? display.value : nextVal;
    if (nextVal === from) return;

    if (pulseTimer) clearTimeout(pulseTimer);
    pulsing.value = true;
    pulseTimer = setTimeout(() => {
      pulsing.value = false;
    }, 340);

    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    if (prefersReduced() || typeof requestAnimationFrame !== 'function') {
      display.value = nextVal;
      return;
    }

    const start = performance.now();
    const diff = nextVal - from;
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / durationMs);
      // easeOutCubic
      const eased = 1 - Math.pow(1 - t, 3);
      display.value = Math.round(from + diff * eased);
      if (t < 1) {
        rafId = requestAnimationFrame(tick);
      } else {
        display.value = nextVal;
        rafId = null;
      }
    };
    rafId = requestAnimationFrame(tick);
  });

  return { display, pulsing };
}
