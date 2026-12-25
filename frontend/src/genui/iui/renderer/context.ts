import type { ComputedRef, InjectionKey } from 'vue';
import type { AuthoritySnapshot } from '@iui/protocol/index.ts';

export const IUI_SURFACE_DEPTH_KEY: InjectionKey<number> = Symbol('iui-surface-depth');
export const IUI_AUTHORITY_KEY: InjectionKey<ComputedRef<AuthoritySnapshot>> =
  Symbol('iui-authority');
