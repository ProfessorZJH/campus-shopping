import { onBeforeUnmount, onMounted, shallowRef, watch, type Ref, type WatchSource } from 'vue';
import {
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  DoughnutController,
  Filler,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  ScatterController,
  Tooltip,
  type ChartConfiguration,
  type ChartType,
} from 'chart.js';

export const IUI_CHART_PALETTE: readonly string[] = [
  '#459B78',
  '#D97745',
  '#D4A43C',
  '#8871B5',
  '#98704D',
  '#DF91A9',
  '#929292',
];

export const IUI_CHART_DARK_PALETTE: readonly string[] = [
  '#5BB58E',
  '#E69165',
  '#E3BA5E',
  '#A48ECF',
  '#B58D6B',
  '#EAACC0',
  '#A3A3A3',
];

export interface IuiChartThemeTokens {
  isDark: boolean;
  ink: string;
  muted: string;
  subtle: string;
  surface: string;
  surfaceSoft: string;
  border: string;
  gridLine: string;
  accent: string;
  accentSoft: string;
  tooltipBg: string;
  tooltipTitle: string;
  tooltipBody: string;
  tooltipBorder: string;
  fontFamily: string;
  palette: readonly string[];
}

let chartJsRegistered = false;

export function ensureChartJsRegistered(): void {
  if (chartJsRegistered) return;
  Chart.register(
    BarController,
    BarElement,
    LineController,
    LineElement,
    PointElement,
    DoughnutController,
    ArcElement,
    ScatterController,
    CategoryScale,
    LinearScale,
    Filler,
    Tooltip,
  );
  chartJsRegistered = true;
}

export function resolvePaletteSwatchClass(index: number): string {
  const safe = ((Math.trunc(index) % 7) + 7) % 7;
  return `iui-leg-swatch--${safe}`;
}

export function readIuiChartTheme(canvas?: HTMLCanvasElement | null): IuiChartThemeTokens {
  const defaultFont =
    "'Inter', 'PingFang SC', 'HarmonyOS Sans SC', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      isDark: false,
      ink: '#0d0d0d',
      muted: '#5d5d5d',
      subtle: '#8f8f8f',
      surface: '#ffffff',
      surfaceSoft: '#fcfcfc',
      border: 'rgba(0, 0, 0, 0.1)',
      gridLine: 'rgba(13, 13, 13, 0.09)',
      accent: '#459b78',
      accentSoft: 'rgba(69, 155, 120, 0.14)',
      tooltipBg: 'rgba(13, 13, 13, 0.94)',
      tooltipTitle: '#ffffff',
      tooltipBody: '#e5e7eb',
      tooltipBorder: 'rgba(255, 255, 255, 0.1)',
      fontFamily: defaultFont,
      palette: IUI_CHART_PALETTE,
    };
  }

  const rootEl = document.documentElement;
  const colorModeAttr = rootEl?.getAttribute?.('data-color-mode') || '';
  const systemDark =
    typeof window.matchMedia === 'function' &&
    Boolean(window.matchMedia('(prefers-color-scheme: dark)')?.matches);
  const isDark = colorModeAttr === 'dark' || (colorModeAttr !== 'light' && systemDark);

  const scopeEl = (canvas?.closest?.('.iui-root') as HTMLElement | null) || rootEl;
  const style =
    scopeEl && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(scopeEl)
      : null;

  const cssVar = (name: string, fallback: string): string => {
    const raw = style?.getPropertyValue?.(name)?.trim();
    return raw || fallback;
  };

  if (isDark) {
    return {
      isDark: true,
      ink: cssVar('--iui-ink', '#f3f4f6'),
      muted: cssVar('--iui-ink-secondary', '#cbd5e1'),
      subtle: cssVar('--iui-ink-tertiary', '#94a3b8'),
      surface: cssVar('--iui-surface-card', '#181a20'),
      surfaceSoft: cssVar('--g-surface-soft', '#222630'),
      border: cssVar('--iui-border', 'rgba(255, 255, 255, 0.11)'),
      gridLine: 'rgba(148, 163, 184, 0.14)',
      accent: cssVar('--iui-accent', '#34d399'),
      accentSoft: 'rgba(52, 211, 153, 0.18)',
      tooltipBg: 'rgba(15, 23, 42, 0.94)',
      tooltipTitle: '#f8fafc',
      tooltipBody: '#cbd5e1',
      tooltipBorder: 'rgba(148, 163, 184, 0.22)',
      fontFamily: cssVar('--g-font', defaultFont),
      palette: IUI_CHART_DARK_PALETTE,
    };
  }

  return {
    isDark: false,
    ink: cssVar('--iui-ink', '#0d0d0d'),
    muted: cssVar('--iui-ink-secondary', '#5d5d5d'),
    subtle: cssVar('--iui-ink-tertiary', '#8f8f8f'),
    surface: cssVar('--iui-surface-card', '#ffffff'),
    surfaceSoft: cssVar('--iui-surface-subtle', '#fcfcfc'),
    border: cssVar('--iui-border', 'rgba(0, 0, 0, 0.1)'),
    gridLine: 'rgba(13, 13, 13, 0.09)',
    accent: cssVar('--iui-accent', '#459b78'),
    accentSoft: 'rgba(69, 155, 120, 0.13)',
    tooltipBg: 'rgba(13, 13, 13, 0.94)',
    tooltipTitle: '#ffffff',
    tooltipBody: '#e5e7eb',
    tooltipBorder: 'rgba(255, 255, 255, 0.1)',
    fontFamily: cssVar('--g-font', defaultFont),
    palette: IUI_CHART_PALETTE,
  };
}

export interface UseChartJsParams<TType extends ChartType = ChartType> {
  canvasRef: Ref<HTMLCanvasElement | null>;
  buildConfig: (
    theme: IuiChartThemeTokens,
    ctx: CanvasRenderingContext2D,
  ) => ChartConfiguration<TType> | null;
  watchDeps?: WatchSource<unknown>[];
}

export function useChartJs<TType extends ChartType = ChartType>({
  canvasRef,
  buildConfig,
  watchDeps = [],
}: UseChartJsParams<TType>) {
  const chartRef = shallowRef<Chart<TType> | null>(null);
  let themeObserver: MutationObserver | null = null;
  let mediaQuery: MediaQueryList | null = null;
  let mediaListener: (() => void) | null = null;
  let lastType: string | null = null;

  function destroyChart(): void {
    if (chartRef.value) {
      chartRef.value.destroy();
      chartRef.value = null;
    }
    lastType = null;
  }

  function syncChart(animate = false): void {
    const canvas = canvasRef.value;
    if (typeof window === 'undefined' || !canvas || typeof canvas.getContext !== 'function') {
      destroyChart();
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      destroyChart();
      return;
    }

    ensureChartJsRegistered();
    const theme = readIuiChartTheme(canvas);
    const built = buildConfig(theme, ctx);
    if (!built) {
      destroyChart();
      return;
    }

    const dpr = Math.min(3, Math.max(1, Number(window.devicePixelRatio) || 1));
    const reducedMotion =
      typeof window.matchMedia === 'function' &&
      Boolean(window.matchMedia('(prefers-reduced-motion: reduce)')?.matches);

    const mergedOptions: Record<string, any> = {
      responsive: true,
      maintainAspectRatio: false,
      devicePixelRatio: dpr,
      ...(built.options || {}),
    };
    if (mergedOptions.animation === undefined) {
      mergedOptions.animation =
        animate && !reducedMotion ? { duration: 220, easing: 'easeOutQuart' } : false;
    }

    const finalConfig: ChartConfiguration<TType> = {
      ...built,
      options: mergedOptions as ChartConfiguration<TType>['options'],
    };

    const existing = chartRef.value;
    if (
      existing &&
      lastType === String(finalConfig.type) &&
      (existing.config.plugins?.length ?? 0) === (finalConfig.plugins?.length ?? 0)
    ) {
      existing.data = finalConfig.data;
      existing.options = finalConfig.options || ({} as any);
      if (finalConfig.plugins && existing.config.plugins) {
        existing.config.plugins.splice(0, existing.config.plugins.length, ...finalConfig.plugins);
      }
      existing.update('none');
      return;
    }

    destroyChart();
    chartRef.value = new Chart(ctx, finalConfig);
    lastType = String(finalConfig.type);
  }

  onMounted(() => {
    syncChart(true);

    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      const root = document.documentElement;
      if (root) {
        themeObserver = new MutationObserver(() => {
          syncChart(false);
        });
        themeObserver.observe(root, {
          attributes: true,
          attributeFilter: ['data-color-mode', 'data-design-theme', 'class'],
        });
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      mediaListener = () => syncChart(false);
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', mediaListener);
      } else if (typeof (mediaQuery as any).addListener === 'function') {
        (mediaQuery as any).addListener(mediaListener);
      }
    }
  });

  if (watchDeps.length > 0) {
    watch(
      [canvasRef, ...watchDeps],
      () => {
        syncChart(false);
      },
      { flush: 'post' },
    );
  } else {
    watch(
      canvasRef,
      () => {
        syncChart(false);
      },
      { flush: 'post' },
    );
  }

  onBeforeUnmount(() => {
    if (themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
    if (mediaQuery && mediaListener) {
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', mediaListener);
      } else if (typeof (mediaQuery as any).removeListener === 'function') {
        (mediaQuery as any).removeListener(mediaListener);
      }
    }
    mediaQuery = null;
    mediaListener = null;
    destroyChart();
  });

  return {
    chartRef,
    refreshChart: () => syncChart(false),
    readTheme: () => readIuiChartTheme(canvasRef.value),
  };
}
