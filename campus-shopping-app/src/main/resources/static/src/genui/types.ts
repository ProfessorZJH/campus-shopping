import type { Component, InjectionKey, ShallowRef } from 'vue';

export type GenUiComponentType =
  // L1 Layout & Typography (12)
  | 'Text'
  | 'Markdown'
  | 'Heading'
  | 'Row'
  | 'Column'
  | 'Stack'
  | 'Grid'
  | 'Card'
  | 'Divider'
  | 'Caption'
  | 'Spacer'
  | 'ResponsiveBox'
  // L2 General Display, Charts & Forms (13)
  | 'Image'
  | 'MediaText'
  | 'Carousel'
  | 'DataTable'
  | 'Chart'
  | 'Metric'
  | 'Timeline'
  | 'Slider'
  | 'RadioGroup'
  | 'CheckboxGroup'
  | 'DynamicForm'
  | 'Calculator'
  | 'EvidenceCitation'
  // L3 Campus Shopping Domain (10)
  | 'ProductCard'
  | 'ProductList'
  | 'ProductComparison'
  | 'BudgetChart'
  | 'ShoppingPlan'
  | 'ShoppingChecklist'
  | 'ClarificationForm'
  | 'SceneAnalysis'
  | 'ProposalConfirmation'
  | 'ActionBar';

export type GenUiActionType =
  | 'toggle_sku'
  | 'confirm_proposal'
  | 'reject_proposal'
  | 'clarify_submit'
  | 'refine_query'
  | 'open_product'
  | 'open_cart'
  | 'open_orders'
  | 'copy_text';

export interface GenUiAction {
  type: GenUiActionType;
  nodeId?: string;
  skuId?: string;
  productId?: string;
  payload?: Record<string, unknown>;
}

export interface UiNode {
  id: string;
  type: GenUiComponentType;
  props: Record<string, unknown>;
  children: string[];
}

export type UiPatchOp =
  | { op: 'set_root'; rootId: string }
  | {
      op: 'upsert_node';
      id: string;
      type: GenUiComponentType | string;
      props?: Record<string, unknown>;
      children?: string[];
    }
  | { op: 'patch_props'; id: string; props: Record<string, unknown> }
  | { op: 'remove_node'; id: string }
  | { op: 'upsert_data'; path: string; value: unknown };

export interface UiPatchEnvelope {
  surfaceId?: string;
  seq?: number;
  revision: number;
  baseRevision?: number;
  reset?: boolean;
  clearPreview?: boolean;
  ops?: UiPatchOp[];
}

export interface UiSurfaceSnapshot {
  schemaVersion?: number;
  surfaceId: string;
  revision: number;
  lastSeq: number;
  rootId: string | null;
  nodes: UiNode[];
  data: Record<string, unknown>;
}

export interface GenUiTelemetry {
  envelopesApplied: number;
  envelopesDropped: number;
  opsApplied: number;
  opsDropped: number;
  resets: number;
  securityDrops: number;
  danglingRefsSkipped: number;
  lastPatchDurationUs: number;
}

export interface GenUiStoreStats {
  surfaceId: string;
  revision: number;
  lastSeq: number;
  rootId: string | null;
  nodeCount: number;
  dataCount: number;
  mountedTickCount: number;
  mountedDataTickCount: number;
  telemetry: GenUiTelemetry;
}

export interface GenUiSecurityLimits {
  maxNodes?: number;
  maxDepth?: number;
  maxProps?: number;
  maxStringLen?: number;
}

export interface ApplyPatchResult {
  applied: boolean;
  opsApplied: number;
  reason?: string;
}

export interface LegacyGuideCitation {
  documentId?: string;
  title?: string;
  snippet?: string;
}

export interface LegacyGuideMessage {
  role?: string;
  content?: string;
  warning?: string;
  citations?: LegacyGuideCitation[];
}

export interface LegacyGuideProposalItem {
  skuId: string;
  productId?: string;
  merchantId?: string;
  merchantName?: string;
  title: string;
  specKey?: string;
  priceCent?: number;
  quantity?: number;
  imageUrl?: string;
  reason?: string;
}

export interface LegacyGuideProposal {
  proposalId?: string;
  status?: string;
  commitReady?: boolean;
  totalPriceCent?: number;
  items?: LegacyGuideProposalItem[];
}

export type GenUiComponentRegistry = Readonly<Record<string, Component>>;

export const GENUI_REGISTRY_KEY: InjectionKey<GenUiComponentRegistry> = Symbol(
  'genui-component-registry',
);

export interface GenUiSurfaceStore {
  applyPatch(envelope: UiPatchEnvelope): ApplyPatchResult;
  clear(): void;
  resetSession(): void;
  exportSnapshot(): UiSurfaceSnapshot;
  hydrateSnapshot(snapshot: UiSurfaceSnapshot): boolean;
  getRootId(): string | null;
  getNode(id: string): UiNode | undefined;
  getChildren(id: string): readonly string[];
  getData(key: string): unknown;
  getStats(): GenUiStoreStats;
  subscribeRoot(): ShallowRef<number>;
  unsubscribeRoot(): void;
  subscribeNode(id: string): ShallowRef<number>;
  unsubscribeNode(id: string): void;
  subscribeData(key: string): ShallowRef<number>;
  unsubscribeData(key: string): void;
}
