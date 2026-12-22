export const PROTOCOL_VERSION = 'iui-rebuild-v0.1' as const;

export const ALLOWED_COMPONENTS = [
  'Stack',
  'Row',
  'Grid',
  'Text',
  'Heading',
  'Button',
  'Slider',
  'Input',
  'Select',
  'Checkbox',
  'Metric',
  'Progress',
  'Badge',
  'BarChart',
  'Divider',
  'Alert',
  'AsyncResource',
] as const;

export type AllowedComponentName = (typeof ALLOWED_COMPONENTS)[number];

export const ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(ALLOWED_COMPONENTS);

export const COMPONENT_ALLOWED_PROPS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Stack: new Set(['id', 'gap', 'padding', 'variant', 'align', 'title']),
  Row: new Set(['id', 'gap', 'align', 'justify', 'wrap']),
  Grid: new Set(['id', 'columns', 'gap']),
  Text: new Set(['id', 'text', 'tone', 'weight', 'size', 'inline']),
  Heading: new Set(['id', 'text', 'level']),
  Button: new Set(['id', 'label', 'variant', 'disabled', 'size']),
  Slider: new Set(['id', 'label', 'min', 'max', 'step', 'value', 'unit', 'disabled', 'showValue']),
  Input: new Set(['id', 'label', 'type', 'value', 'placeholder', 'error', 'disabled', 'min', 'max', 'step']),
  Select: new Set(['id', 'label', 'value', 'options', 'disabled', 'placeholder']),
  Checkbox: new Set(['id', 'label', 'checked', 'disabled', 'description']),
  Metric: new Set(['id', 'label', 'value', 'hint', 'delta', 'trend']),
  Progress: new Set(['id', 'label', 'value', 'max', 'tone', 'showPercent']),
  Badge: new Set(['id', 'label', 'tone']),
  BarChart: new Set(['id', 'title', 'items', 'unit', 'max']),
  Divider: new Set(['id', 'label']),
  Alert: new Set(['id', 'title', 'text', 'tone']),
  AsyncResource: new Set(['id', 'resourceId', 'query', 'label', 'status', 'data']),
};

export const COMPONENT_ALLOWED_EVENTS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Stack: new Set(),
  Row: new Set(),
  Grid: new Set(),
  Text: new Set(),
  Heading: new Set(),
  Button: new Set(['onClick']),
  Slider: new Set(['onChange']),
  Input: new Set(['onChange', 'onInput']),
  Select: new Set(['onChange']),
  Checkbox: new Set(['onChange']),
  Metric: new Set(),
  Progress: new Set(),
  Badge: new Set(),
  BarChart: new Set(['onSelect']),
  Divider: new Set(),
  Alert: new Set(),
  AsyncResource: new Set(),
};

export const FORBIDDEN_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'innerHTML',
  'outerHTML',
  'dangerouslySetInnerHTML',
  'vHtml',
  'srcdoc',
  'src',
  'href',
  'style',
  'class',
  'className',
  'is',
  'eval',
  'Function',
]);

export const LIMITS = {
  maxSourceBytes: 64 * 1024,
  maxWireBytes: 256 * 1024,
  maxNodes: 512,
  maxDepth: 16,
  maxPropsPerNode: 24,
  maxStringLen: 4096,
  maxArrayItems: 128,
  defaultMemoryLimitBytes: 16 * 1024 * 1024,
  defaultStackSizeBytes: 512 * 1024,
  defaultCpuBudgetMs: 150,
  workerWatchdogMs: 600,
} as const;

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

export interface AsyncResourceDescriptor {
  resourceId: string;
  query: string;
  blockId: string;
}

export interface AsyncResourcePatch {
  protocolVersion?: typeof PROTOCOL_VERSION;
  messageId: string;
  resourceId: string;
  resourceVersion?: number;
  minProgramVersion?: number;
  status: 'loading' | 'ready' | 'error';
  data?: Record<string, SafePropValue>;
  error?: string;
}

export interface CompileWarning {
  code: string;
  message: string;
  blockId?: string;
}

export interface ProgramUpdate {
  protocolVersion: typeof PROTOCOL_VERSION;
  messageId: string;
  programVersion: number;
  completed: boolean;
  code: string;
  compiledBlocks: number;
  cachedBlocks: number;
  recompiledBlocks: number;
  autoClosedTags: number;
  compileMs: number;
  sourceBytes: number;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
}

export type PatchOp =
  | { op: 'REPLACE_ROOT'; node: VNode }
  | { op: 'UPDATE_PROPS'; nodeId: string; props: Record<string, SafePropValue>; events?: Record<string, string> }
  | { op: 'REPLACE_NODE'; parentId: string; index: number; node: VNode }
  | { op: 'INSERT_CHILD'; parentId: string; index: number; node: VNode }
  | { op: 'REMOVE_CHILD'; parentId: string; nodeId: string }
  | { op: 'REORDER_CHILDREN'; parentId: string; order: string[] };

export interface ReconcileStats {
  totalNodes: number;
  reusedNodes: number;
  patchedNodes: number;
  insertedNodes: number;
  removedNodes: number;
}

export interface RenderInstruction {
  protocolVersion: typeof PROTOCOL_VERSION;
  messageId: string;
  instanceId?: string;
  programVersion: number;
  idempotentReplay?: boolean;
  skippedVersions?: number[];
  tree: VNode;
  activeEventIds: string[];
  patches: PatchOp[];
  reconcileStats: ReconcileStats;
  executionMs: number;
  stateKeys: string[];
  warnings: string[];
}

export interface EventDispatch {
  messageId: string;
  programVersion: number;
  eventId: string;
  payload?: SafePropValue;
}

export interface CapabilityResult {
  allowed: boolean;
  name: string;
  result?: SafePropValue;
  errorCode?: string;
  reason?: string;
}

export type SecurityErrorCode =
  | 'OVERSIZED_MESSAGE'
  | 'INVALID_PROTOCOL_ENVELOPE'
  | 'VERSION_REGRESSION'
  | 'VERSION_CONTENT_CONFLICT'
  | 'VERSION_GAP_REJECTED'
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
  | 'RUNTIME_ERROR'
  | 'COMPILER_SECURITY_REJECT';

export interface SandboxError {
  code: SecurityErrorCode;
  message: string;
  messageId: string;
  programVersion?: number;
  activeProgramVersion?: number;
  preservedLastValid?: boolean;
}

export type VersionGapPolicy = 'allow_monotonic_with_warning' | 'strict_sequential';

export interface RuntimeLimits {
  memoryLimitBytes?: number;
  stackSizeBytes?: number;
  cpuBudgetMs?: number;
  versionGapPolicy?: VersionGapPolicy;
}
