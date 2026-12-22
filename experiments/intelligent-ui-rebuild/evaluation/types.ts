import type {
  AllowedComponentName,
  CompileWarning,
  SafePropValue,
  VNode,
} from '../shared/protocol.ts';

export type ProviderStatus = 'succeeded' | 'failed' | 'notApplicable' | 'NOT_RUN';

export type EvalOutcome =
  | 'firstPassSucceeded'
  | 'repairedSucceeded'
  | 'finalFailed'
  | 'notApplicable'
  | 'notMeasured'
  | 'NOT_RUN';

export type FailureCategory =
  | 'EMPTY_RESPONSE'
  | 'PLAIN_TEXT_ONLY'
  | 'COMPILE_ERROR'
  | 'PARTIAL_COMPILE_ERROR_ALERT'
  | 'SANDBOX_ERROR'
  | 'MISSING_REQUIRED_CONTROLS'
  | 'NO_CALLBACK_OR_STATIC'
  | 'STATE_UNCHANGED_ON_INTERACTION'
  | 'WRONG_FORMULA'
  | 'WRONG_CONDITIONAL_LOGIC'
  | 'IGNORED_USER_CONSTRAINT'
  | 'UNRELATED_APP'
  | 'PROVIDER_ERROR'
  | null;

/**
 * 9 Independent Layered Metrics computed on every evaluated output.
 * fullTaskSucceeded is TRUE ONLY IF ALL applicable layers (2..8, plus provider if applicable) pass.
 */
export interface LayeredEvalMetrics {
  providerSucceeded: boolean;
  providerStatus: ProviderStatus;
  sourceFormatSucceeded: boolean;
  compilationSucceeded: boolean;
  sandboxExecutionSucceeded: boolean;
  renderTreeValid: boolean;
  requiredControlsPresent: boolean;
  interactionSucceeded: boolean;
  semanticCorrectnessSucceeded: boolean;
  fullTaskSucceeded: boolean;
}

export interface DispatchOutcome {
  ok: boolean;
  tree?: VNode;
  state?: Record<string, unknown>;
  stateChanged: boolean;
  treeChanged: boolean;
  error?: string;
}

export interface HarnessStats {
  dispatchedEvents: number;
  stateMutationsObserved: number;
  treeMutationsObserved: number;
}

export interface EvalSandboxHarness {
  getTree(): VNode;
  getState(): Record<string, unknown>;
  getActiveEventIds(): string[];
  getProgramVersion(): number;
  getMessageId(): string;
  dispatch(node: VNode, eventName: string, payload?: SafePropValue): DispatchOutcome;
  click(node: VNode): DispatchOutcome;
  change(node: VNode, value: SafePropValue): DispatchOutcome;
  getStats(): HarnessStats;
}

export interface RequiredControlSpec {
  component: AllowedComponentName | AllowedComponentName[];
  minCount: number;
  description: string;
  keywords?: string[];
}

export interface TaskExecutionResult {
  requiredControlsPresent: boolean;
  interactionSucceeded: boolean;
  semanticCorrectnessSucceeded: boolean;
  failureCategory: FailureCategory;
  details: string[];
  checksPassed: number;
  checksTotal: number;
}

export interface TaskContract {
  id: string;
  category: string;
  title: string;
  prompt: string;
  requiredControls: RequiredControlSpec[];
  executeAndVerify(harness: EvalSandboxHarness): TaskExecutionResult;
}

export interface EvaluateSourceOptions {
  providerStatus?: ProviderStatus;
  attempt?: 'firstPass' | 'repaired';
  messageId?: string;
  providerError?: string;
}

export interface EnvAuditReport {
  strippedVerified: boolean;
  leakedKeys: string[];
  presentKeyCount: number;
}

export interface EvalResult {
  taskId: string;
  category: string;
  metrics: LayeredEvalMetrics;
  outcome: EvalOutcome;
  failureCategory: FailureCategory;
  compileWarnings: CompileWarning[];
  activeEventCount: number;
  stateKeyCount: number;
  dispatchedEvents: number;
  stateMutationsObserved: number;
  checksPassed: number;
  checksTotal: number;
  details: string[];
  error: string | null;
  latencyMs: number;
  isolatedChild: boolean;
  envAudit?: EnvAuditReport;
}

export interface NegativeFixture {
  id: string;
  title: string;
  taskId: string;
  description: string;
  source: string;
  expectedFailureCategory: Exclude<FailureCategory, null>;
}

export interface PositiveFixture {
  id: string;
  title: string;
  taskId: string;
  scenarioId: string;
  description: string;
  source: string;
}

export interface NegativeControlCheckResult {
  id: string;
  title: string;
  taskId: string;
  expectedFailureCategory: Exclude<FailureCategory, null>;
  actualFailureCategory: FailureCategory;
  fullTaskSucceeded: boolean;
  categoryMatched: boolean;
  passedControl: boolean;
  metrics: LayeredEvalMetrics;
  details: string[];
}

export interface PositiveControlCheckResult {
  id: string;
  title: string;
  taskId: string;
  scenarioId: string;
  fullTaskSucceeded: boolean;
  failureCategory: FailureCategory;
  metrics: LayeredEvalMetrics;
  details: string[];
}

export interface SelfCheckReport {
  negativeControls: {
    total: number;
    rejected: number;
    falsePositiveCount: number;
    categoryMatched: number;
    results: NegativeControlCheckResult[];
  };
  positiveControls: {
    total: number;
    passed: number;
    failed: number;
    results: PositiveControlCheckResult[];
  };
  allControlsPassed: boolean;
  envAudit?: EnvAuditReport;
}

export type IsolatedWorkerRequest =
  | {
      mode: 'evaluate';
      taskId: string;
      source: string;
      options?: EvaluateSourceOptions;
    }
  | {
      mode: 'self-check';
    }
  | {
      mode: 'list-tasks';
    };

export type IsolatedWorkerResponse =
  | {
      ok: true;
      mode: 'evaluate';
      result: EvalResult;
      envAudit: EnvAuditReport;
    }
  | {
      ok: true;
      mode: 'self-check';
      report: SelfCheckReport;
      envAudit: EnvAuditReport;
    }
  | {
      ok: true;
      mode: 'list-tasks';
      tasks: Array<{ id: string; category: string; title: string; prompt: string }>;
      envAudit: EnvAuditReport;
    }
  | {
      ok: false;
      error: string;
      envAudit: EnvAuditReport;
    };
