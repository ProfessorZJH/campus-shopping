import { computed, shallowRef, type ComputedRef, type ShallowRef } from 'vue';

export const VIRTUAL_THRESHOLD = 40;

export interface VirtualRangeInput {
  total: number;
  scrollTop: number;
  viewportHeight: number;
  itemHeight: number;
  overscan?: number;
  threshold?: number;
}

export interface VirtualRange {
  virtualized: boolean;
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
}

export function computeVirtualRange(input: VirtualRangeInput): VirtualRange {
  const total = Math.max(0, Math.floor(input.total));
  const itemHeight = Math.max(1, input.itemHeight);
  const viewportHeight = Math.max(itemHeight, input.viewportHeight);
  const overscan = Math.max(0, Math.floor(input.overscan ?? 4));
  const threshold = Math.max(1, Math.floor(input.threshold ?? VIRTUAL_THRESHOLD));
  const totalHeight = total * itemHeight;

  if (total <= threshold) {
    return {
      virtualized: false,
      start: 0,
      end: total,
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight,
    };
  }

  const scrollTop = Math.max(0, input.scrollTop);
  const rawStart = Math.floor(scrollTop / itemHeight) - overscan;
  const rawEnd = Math.ceil((scrollTop + viewportHeight) / itemHeight) + overscan;
  const start = Math.max(0, Math.min(total, rawStart));
  const end = Math.max(start, Math.min(total, rawEnd));

  return {
    virtualized: true,
    start,
    end,
    topSpacer: start * itemHeight,
    bottomSpacer: Math.max(0, (total - end) * itemHeight),
    totalHeight,
  };
}

export interface VirtualWindowHandle<T> {
  scrollTop: ShallowRef<number>;
  range: ComputedRef<VirtualRange>;
  visibleItems: ComputedRef<readonly T[]>;
  onScroll(nextScrollTop: number): void;
}

export function useVirtualWindow<T>(
  getItems: () => readonly T[],
  options: {
    itemHeight: number;
    viewportHeight?: number;
    overscan?: number;
    threshold?: number;
  },
): VirtualWindowHandle<T> {
  const scrollTop = shallowRef(0);
  const range = computed<VirtualRange>(() =>
    computeVirtualRange({
      total: getItems().length,
      scrollTop: scrollTop.value,
      viewportHeight: options.viewportHeight ?? 480,
      itemHeight: options.itemHeight,
      overscan: options.overscan,
      threshold: options.threshold,
    }),
  );
  const visibleItems = computed<readonly T[]>(() => {
    const items = getItems();
    const { start, end } = range.value;
    return items.slice(start, end);
  });

  function onScroll(nextScrollTop: number): void {
    scrollTop.value = Math.max(0, nextScrollTop);
  }

  return { scrollTop, range, visibleItems, onScroll };
}
