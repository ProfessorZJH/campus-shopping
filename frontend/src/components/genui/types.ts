export type GenUiComponentType =
  | 'proposal_cards'
  | 'compare_matrix'
  | 'budget_meter'
  | 'clarify_selector'
  | 'order_status'
  | 'citation_cards'
  | 'omega_ui'
  | 'intelligent_ui';

export type GenUiBlockStatus = 'streaming' | 'skeleton' | 'hydrated' | 'done' | 'dropped';

export interface GenUiBlock {
  id: string;
  index?: number;
  kind: 'markdown' | 'ui';
  text?: string | null;
  component?: GenUiComponentType | string | null;
  status: GenUiBlockStatus | string;
  props?: Record<string, any> | null;
  commitReady?: boolean;
}

export const GENUI_ALLOWED_COMPONENTS: ReadonlySet<string> = new Set<GenUiComponentType>([
  'proposal_cards',
  'compare_matrix',
  'budget_meter',
  'clarify_selector',
  'order_status',
  'citation_cards',
  'omega_ui',
  'intelligent_ui',
]);
