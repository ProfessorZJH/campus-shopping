import type { InjectionKey } from 'vue';

export interface RenderMetricsObserver {
  onMount(nodeId: string, component: string): void;
  onUpdate(nodeId: string, component: string): void;
  onUnmount(nodeId: string, component: string): void;
}

export const RENDER_METRICS_KEY: InjectionKey<RenderMetricsObserver> =
  Symbol('genui-render-metrics');
