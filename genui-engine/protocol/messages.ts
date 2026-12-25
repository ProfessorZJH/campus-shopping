/**
 * Formal Phase 01 GenUI Protocol message envelopes.
 *
 * Explicitly defines all 7 required protocol concepts (with `ProtocolVersion` in `./version.ts`
 * and `StateIdentity` in `./identity.ts`):
 * 1. ProtocolVersion
 * 2. StateIdentity
 * 3. ResponseSource
 * 4. ProgramUpdate
 * 5. RenderInstruction
 * 6. EventDispatch
 * 7. RuntimeError
 *
 * NOTE (Attribution): These type names and wire schemas are our project's engineering design,
 * NOT claimed to be OpenAI internal protocols.
 */

import type { AllowedComponentName } from './catalog.ts';
import type { StateIdentity } from './identity.ts';
import type { ProtocolVersionTag, ResponseFormatVersion } from './version.ts';

export type SafePrimitive = string | number | boolean | null;
export type SafePropValue =
  | SafePrimitive
  | SafePropValue[]
  | { [key: string]: SafePropValue };

export interface VNode {
  id: string;
  component: AllowedComponentName;
  props: Record<string, SafePropValue>;
  events?: Record<string, string>;
  children?: VNode[];
}

export interface CompileWarning {
  code: string;
  message: string;
  blockId?: string;
}

export interface ProposalDraftItem {
  skuId: string;
  quantity: number;
}

export interface AuthorityItemSnapshot {
  skuId: string;
  productId?: string;
  merchantId?: string;
  merchantName?: string;
  storeName?: string;
  title: string;
  specKey?: string;
  categoryCode?: string;
  categoryName?: string;
  imageUrl?: string;
  priceCent: number;
  available: number;
  quoteVersion?: number;
  tradable?: boolean;
  attributes?: Record<string, SafePropValue>;
}

export interface AuthoritySnapshot {
  itemsBySku: Record<string, AuthorityItemSnapshot>;
  items?: AuthorityItemSnapshot[];
  citationsByDocId?: Record<string, { documentId: string; title: string; snippet?: string }>;
  defaultSkuIds?: string[];
  selectableSkuIds?: string[];
  proposalQuantities?: Record<string, number>;
  budgetMaxCent?: number | null;
  headcount?: number | null;
  proposalId?: string | null;
  proposalRevision?: string | null;
  proposalStatus?: string;
  expiresAt?: string | null;
  commitReady?: boolean;
  sameStoreUnavailable?: boolean;
}

export interface AsyncResourceDescriptor {
  resourceId: string;
  query: string;
  blockId: string;
}

export interface AsyncResourcePatch {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  resourceId: string;
  resourceVersion: number;
  minProgramVersion?: number;
  status: 'loading' | 'ready' | 'error';
  data?: Record<string, SafePropValue>;
  error?: string;
}

/**
 * 1. ResponseSource — Input envelope carrying raw Markdown + JS + JSX model response text.
 */
export interface ResponseSource {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  sourceId: string;
  revision: number;
  format: ResponseFormatVersion;
  content: string;
  completed: boolean;
  metadata?: {
    origin?: 'example' | 'user_editor' | 'live_llm' | 'stream';
    model?: string;
    generatedAt?: string;
  };
}

export interface CompileStats {
  compiledBlocks: number;
  cachedBlocks: number;
  recompiledBlocks: number;
  autoClosedTags: number;
  compileMs: number;
  sourceBytes: number;
  localComponents: string[];
  declaredStateKeys: string[];
}

/**
 * 2. ProgramUpdate — Server/compiler output program envelope delivered to the sandboxed runtime.
 * Monotonically ordered by `programVersion` within a single `StateIdentity`.
 */
export interface ProgramUpdate {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  programVersion: number;
  sourceRevision: number;
  format: ResponseFormatVersion;
  completed: boolean;
  code: string;
  codeHash: string;
  stats: CompileStats;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
  /** Optional frozen read-only host commerce snapshot injected into the sandbox. */
  authority?: AuthoritySnapshot;
}

export type PatchOp =
  | { op: 'REPLACE_ROOT'; node: VNode }
  | { op: 'UPDATE_PROPS'; nodeId: string; props: Record<string, SafePropValue>; events?: Record<string, string> }
  | { op: 'REPLACE_NODE'; parentId: string; index: number; node: VNode }
  | { op: 'INSERT_CHILD'; parentId: string; index: number; node: VNode }
  | { op: 'REMOVE_CHILD'; parentId: string; nodeId: string }
  | { op: 'REORDER_CHILDREN'; parentId: string; order: string[] };

export type PatchDeliveryMode = 'snapshot' | 'patch';

export interface ReconcileStats {
  totalNodes: number;
  reusedNodes: number;
  patchedNodes: number;
  insertedNodes: number;
  removedNodes: number;
}

export interface ExecutionStats {
  /**
   * Honest execution mode classification:
   * - `full_eval`: compiled JS program evaluated inside QuickJS-NG WASM (`evalCode`)
   * - `idempotent_skip`: identical `programVersion + codeHash` skipped (zero execution)
   * - `cached_event_rerender`: event/resource handler ran against ALREADY-compiled program (zero `evalCode`)
   * - `snapshot_restored`: state snapshot restored into a fresh isolate after Worker recovery or hibernation
   */
  readonly mode: 'full_eval' | 'idempotent_skip' | 'cached_event_rerender' | 'snapshot_restored';
  readonly evalMs: number;
  readonly renderMs: number;
  readonly validateMs: number;
  readonly reusedCompiledProgram: boolean;
}

/**
 * 3. RenderInstruction — Strictly validated, platform-agnostic UI instruction emitted by
 * the sandboxed runtime and accepted by the host renderer.
 */
export interface RenderInstruction {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  programVersion: number;
  renderSequence: number;
  /** Optional additive Phase 04 incremental baseline metadata (backward-compatible with genui-proto/1.0.0). */
  baseRenderSequence?: number;
  patchMode?: PatchDeliveryMode;
  baseTreeHash?: string | null;
  treeHash?: string;
  idempotentReplay?: boolean;
  skippedVersions?: number[];
  tree: VNode;
  activeEventIds: string[];
  patches: PatchOp[];
  reconcileStats: ReconcileStats;
  executionMs: number;
  /** Optional additive Phase 03 execution telemetry (backward-compatible with genui-proto/1.0.0). */
  executionStats?: ExecutionStats;
  /** Optional controlled proposal draft intent emitted by sandboxed code (zero direct DB write). */
  proposalDraft?: ProposalDraftItem[] | null;
  /** Optional sandbox-reported active budget ceiling in cents (positive integer, or null to clear). */
  proposalBudgetCent?: number | null;
  stateKeys: string[];
  warnings: string[];
}

/**
 * Compact incremental render envelope used between Worker and Host.
 * - `kind === 'snapshot'`: carries full `tree` baseline (initial render, crash recovery, or gap recovery).
 * - `kind === 'patch'`: omits full `tree` and carries ONLY `patches` anchored to `(baseRenderSequence, baseTreeHash)`.
 *
 * NOTE (Attribution): This envelope schema is our project's engineering design,
 * NOT claimed to be an OpenAI internal wire protocol.
 */
export interface RenderPatchEnvelope {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  kind: PatchDeliveryMode;
  programVersion: number;
  baseRenderSequence: number;
  renderSequence: number;
  baseTreeHash: string | null;
  treeHash: string;
  idempotentReplay?: boolean;
  skippedVersions?: number[];
  tree?: VNode;
  patches: PatchOp[];
  activeEventIds: string[];
  reconcileStats: ReconcileStats;
  executionMs: number;
  executionStats?: ExecutionStats;
  /** Optional controlled proposal draft intent emitted by sandboxed code. */
  proposalDraft?: ProposalDraftItem[] | null;
  /** Optional sandbox-reported active budget ceiling in cents (positive integer, or null to clear). */
  proposalBudgetCent?: number | null;
  stateKeys: string[];
  warnings: string[];
}

/**
 * 4. EventDispatch — Structured user-interaction envelope sent from host renderer back
 * to the sandboxed runtime. Bound to the exact `StateIdentity`, `programVersion`, and
 * monotonically increasing `eventSequence`.
 */
export interface EventDispatch {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  programVersion: number;
  eventId: string;
  eventSequence: number;
  dispatchedAt: number;
  payload?: SafePropValue;
}

export type RuntimeErrorCode =
  | 'INVALID_PROTOCOL_VERSION'
  | 'INCOMPATIBLE_PROTOCOL_VERSION'
  | 'INVALID_PROTOCOL_ENVELOPE'
  | 'INVALID_STATE_IDENTITY'
  | 'MESSAGE_ISOLATION_VIOLATION'
  | 'OVERSIZED_MESSAGE'
  | 'VERSION_REGRESSION'
  | 'VERSION_CONTENT_CONFLICT'
  | 'VERSION_GAP_REJECTED'
  | 'EVENT_SEQUENCE_REGRESSION'
  | 'MESSAGE_DISPOSED'
  | 'STALE_ASYNC_RESOURCE'
  | 'WORKER_CRASHED'
  | 'UNKNOWN_COMPONENT'
  | 'FORBIDDEN_PROP'
  | 'INVALID_PROP_VALUE'
  | 'MAX_DEPTH_EXCEEDED'
  | 'MAX_NODES_EXCEEDED'
  | 'UNKNOWN_EVENT_ID'
  | 'REVOKED_EVENT_VERSION'
  | 'CAPABILITY_DENIED'
  | 'EXECUTION_TIMEOUT'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'COMPILER_SECURITY_REJECT'
  | 'COMPILE_ERROR'
  | 'RUNTIME_ERROR';

export type RuntimeErrorCategory =
  | 'protocol'
  | 'compile'
  | 'security'
  | 'validation'
  | 'runtime'
  | 'lifecycle'
  | 'resource';

export type RuntimeErrorSeverity = 'recoverable' | 'fatal_message' | 'fatal_worker';

/**
 * 5. RuntimeError — Structured, non-leaking error envelope emitted by compiler, validator,
 * sandbox runtime, or worker host.
 */
export interface RuntimeError {
  protocolVersion: ProtocolVersionTag;
  identity: StateIdentity;
  errorCode: RuntimeErrorCode;
  category: RuntimeErrorCategory;
  severity: RuntimeErrorSeverity;
  message: string;
  programVersion?: number;
  activeProgramVersion?: number;
  preservedLastValid: boolean;
  retryable: boolean;
  details?: Record<string, SafePrimitive>;
  timestamp: string;
}

export interface CapabilityResult {
  allowed: boolean;
  name: string;
  result?: SafePropValue;
  errorCode?: string;
  reason?: string;
}

export type VersionGapPolicy = 'allow_monotonic_with_warning' | 'strict_sequential';

export interface RuntimeLimits {
  memoryLimitBytes?: number;
  stackSizeBytes?: number;
  cpuBudgetMs?: number;
  versionGapPolicy?: VersionGapPolicy;
}

const ERROR_CATEGORY_MAP: Record<RuntimeErrorCode, RuntimeErrorCategory> = {
  INVALID_PROTOCOL_VERSION: 'protocol',
  INCOMPATIBLE_PROTOCOL_VERSION: 'protocol',
  INVALID_PROTOCOL_ENVELOPE: 'protocol',
  INVALID_STATE_IDENTITY: 'protocol',
  MESSAGE_ISOLATION_VIOLATION: 'security',
  OVERSIZED_MESSAGE: 'validation',
  VERSION_REGRESSION: 'lifecycle',
  VERSION_CONTENT_CONFLICT: 'lifecycle',
  VERSION_GAP_REJECTED: 'lifecycle',
  EVENT_SEQUENCE_REGRESSION: 'lifecycle',
  MESSAGE_DISPOSED: 'lifecycle',
  STALE_ASYNC_RESOURCE: 'resource',
  WORKER_CRASHED: 'runtime',
  UNKNOWN_COMPONENT: 'validation',
  FORBIDDEN_PROP: 'security',
  INVALID_PROP_VALUE: 'validation',
  MAX_DEPTH_EXCEEDED: 'validation',
  MAX_NODES_EXCEEDED: 'validation',
  UNKNOWN_EVENT_ID: 'validation',
  REVOKED_EVENT_VERSION: 'lifecycle',
  CAPABILITY_DENIED: 'security',
  EXECUTION_TIMEOUT: 'runtime',
  MEMORY_LIMIT_EXCEEDED: 'runtime',
  COMPILER_SECURITY_REJECT: 'security',
  COMPILE_ERROR: 'compile',
  RUNTIME_ERROR: 'runtime',
};

export function createRuntimeError(input: {
  protocolVersion?: ProtocolVersionTag;
  identity: StateIdentity;
  errorCode: RuntimeErrorCode;
  message: string;
  severity?: RuntimeErrorSeverity;
  programVersion?: number;
  activeProgramVersion?: number;
  preservedLastValid?: boolean;
  retryable?: boolean;
  details?: Record<string, SafePrimitive>;
}): RuntimeError {
  const defaultSeverity: RuntimeErrorSeverity =
    input.errorCode === 'WORKER_CRASHED'
      ? 'fatal_worker'
      : input.errorCode === 'MESSAGE_DISPOSED' ||
          input.errorCode === 'EXECUTION_TIMEOUT' ||
          input.errorCode === 'MEMORY_LIMIT_EXCEEDED'
        ? 'fatal_message'
        : 'recoverable';

  return Object.freeze({
    protocolVersion: input.protocolVersion ?? ('genui-proto/1.0.0' as ProtocolVersionTag),
    identity: input.identity,
    errorCode: input.errorCode,
    category: ERROR_CATEGORY_MAP[input.errorCode],
    severity: input.severity ?? defaultSeverity,
    message: input.message,
    ...(input.programVersion !== undefined ? { programVersion: input.programVersion } : {}),
    ...(input.activeProgramVersion !== undefined ? { activeProgramVersion: input.activeProgramVersion } : {}),
    preservedLastValid: input.preservedLastValid ?? false,
    retryable: input.retryable ?? defaultSeverity === 'recoverable',
    ...(input.details ? { details: Object.freeze({ ...input.details }) } : {}),
    timestamp: new Date().toISOString(),
  });
}
