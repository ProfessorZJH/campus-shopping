import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { compileOnce } from '../compiler/index.ts';
import { scanIncrementalBlocks } from '../compiler/tokenizer.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import type {
  CompileWarning,
  RenderInstruction,
  SafePropValue,
  VNode,
} from '../shared/protocol.ts';
import { validateRenderTree } from '../shared/validator.ts';
import { NEGATIVE_FIXTURES, POSITIVE_FIXTURES } from './negativeFixtures.ts';
import { getTaskContract, walkVNodes } from './taskContracts20.ts';
import type {
  DispatchOutcome,
  EnvAuditReport,
  EvalOutcome,
  EvalResult,
  EvalSandboxHarness,
  EvaluateSourceOptions,
  FailureCategory,
  IsolatedWorkerRequest,
  IsolatedWorkerResponse,
  LayeredEvalMetrics,
  NegativeControlCheckResult,
  PositiveControlCheckResult,
  ProviderStatus,
  SelfCheckReport,
} from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPERIMENT_ROOT = path.resolve(__dirname, '..');

/**
 * Explicitly stripped secret/credential env var names and wildcard patterns.
 * Untrusted model-generated code must NEVER run inside a process with API keys or tokens.
 */
const EXPLICIT_STRIPPED_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'AZURE_OPENAI_API_KEY',
]);

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|API)(?:_|$)|OPENAI|DEEPSEEK|GEMINI|ANTHROPIC/i;

const SAFE_CHILD_ENV_ALLOWLIST = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_ENV',
  'NODE_OPTIONS',
  'TSX_DISABLE_CACHE',
]);

export function buildSanitizedChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(parentEnv)) {
    if (v === undefined) continue;
    if (EXPLICIT_STRIPPED_ENV_KEYS.has(k) || EXPLICIT_STRIPPED_ENV_KEYS.has(k.toUpperCase())) {
      continue;
    }
    if (SENSITIVE_ENV_KEY_RE.test(k)) {
      continue;
    }
    if (!SAFE_CHILD_ENV_ALLOWLIST.has(k)) {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

export function auditProcessEnv(env: NodeJS.ProcessEnv = process.env): EnvAuditReport {
  const keys = Object.keys(env);
  const leakedKeys = keys.filter(
    (k) =>
      EXPLICIT_STRIPPED_ENV_KEYS.has(k) ||
      EXPLICIT_STRIPPED_ENV_KEYS.has(k.toUpperCase()) ||
      SENSITIVE_ENV_KEY_RE.test(k),
  );
  return {
    strippedVerified: leakedKeys.length === 0,
    leakedKeys,
    presentKeyCount: keys.length,
  };
}

function isCompileErrorAlertNode(node: VNode): boolean {
  if (node.component !== 'Alert') return false;
  const title = typeof node.props.title === 'string' ? node.props.title : '';
  return (
    node.id.endsWith(':err') ||
    title === 'Block compile warning' ||
    title === 'Unsupported component'
  );
}

function analyzeRenderTreeMeaningfulness(tree: VNode): {
  validSchema: boolean;
  hasMeaningfulUi: boolean;
  hasCompileErrorAlert: boolean;
  isErrorAlertOnly: boolean;
} {
  const validation = validateRenderTree(tree);
  if (!validation.ok) {
    return {
      validSchema: false,
      hasMeaningfulUi: false,
      hasCompileErrorAlert: false,
      isErrorAlertOnly: false,
    };
  }

  const allNodes = walkVNodes(validation.value);
  const nonRootNodes = allNodes.slice(1);
  if (nonRootNodes.length === 0) {
    return {
      validSchema: true,
      hasMeaningfulUi: false,
      hasCompileErrorAlert: false,
      isErrorAlertOnly: false,
    };
  }

  const containerOnly = new Set(['Stack', 'Row', 'Grid', 'Divider']);
  const contentNodes = nonRootNodes.filter((n) => !containerOnly.has(n.component));
  const compileErrorAlerts = contentNodes.filter(isCompileErrorAlertNode);
  const nonErrorContentNodes = contentNodes.filter((n) => !isCompileErrorAlertNode(n));

  const hasCompileErrorAlert = compileErrorAlerts.length > 0;
  const isErrorAlertOnly = contentNodes.length > 0 && nonErrorContentNodes.length === 0;
  const hasMeaningfulUi = nonErrorContentNodes.length > 0 && !isErrorAlertOnly;

  return {
    validSchema: true,
    hasMeaningfulUi,
    hasCompileErrorAlert,
    isErrorAlertOnly,
  };
}

function createSandboxHarness(
  sandbox: QuickJsSandboxHost,
  messageId: string,
  initialInstruction: RenderInstruction,
): EvalSandboxHarness {
  let currentTree: VNode = initialInstruction.tree;
  let currentActiveEventIds: string[] = [...initialInstruction.activeEventIds];
  let currentVersion = initialInstruction.programVersion;
  let dispatchedEvents = 0;
  let stateMutationsObserved = 0;
  let treeMutationsObserved = 0;

  const getStateSnapshot = (): Record<string, unknown> => sandbox.getMessageState(messageId) ?? {};

  const dispatch = (node: VNode, eventName: string, payload?: SafePropValue): DispatchOutcome => {
    const eventId = node.events?.[eventName];
    if (!eventId) {
      return {
        ok: false,
        stateChanged: false,
        treeChanged: false,
        error: `Node "${node.id}" (<${node.component}>) has no "${eventName}" event handler`,
      };
    }

    const beforeStateJson = JSON.stringify(getStateSnapshot());
    const beforeTreeJson = JSON.stringify(currentTree);

    dispatchedEvents += 1;
    const res = sandbox.dispatchEvent({
      messageId,
      programVersion: currentVersion,
      eventId,
      ...(payload !== undefined ? { payload } : {}),
    });

    if (!res.ok) {
      return {
        ok: false,
        stateChanged: false,
        treeChanged: false,
        error: `${res.error.code}: ${res.error.message}`,
      };
    }

    currentTree = res.value.tree;
    currentActiveEventIds = [...res.value.activeEventIds];
    currentVersion = res.value.programVersion;

    const afterState = getStateSnapshot();
    const afterStateJson = JSON.stringify(afterState);
    const afterTreeJson = JSON.stringify(currentTree);

    const stateChanged = afterStateJson !== beforeStateJson;
    const treeChanged = afterTreeJson !== beforeTreeJson;
    if (stateChanged) stateMutationsObserved += 1;
    if (treeChanged) treeMutationsObserved += 1;

    return {
      ok: true,
      tree: currentTree,
      state: afterState,
      stateChanged,
      treeChanged,
    };
  };

  return {
    getTree: () => currentTree,
    getState: () => getStateSnapshot(),
    getActiveEventIds: () => [...currentActiveEventIds],
    getProgramVersion: () => currentVersion,
    getMessageId: () => messageId,
    dispatch,
    click: (node) => dispatch(node, 'onClick'),
    change: (node, value) => {
      if (node.events?.onChange) {
        return dispatch(node, 'onChange', value);
      }
      if (node.events?.onInput) {
        return dispatch(node, 'onInput', value);
      }
      return dispatch(node, 'onChange', value);
    },
    getStats: () => ({
      dispatchedEvents,
      stateMutationsObserved,
      treeMutationsObserved,
    }),
  };
}

let sharedSandboxPromise: Promise<QuickJsSandboxHost> | null = null;

async function getEvaluatorSandbox(): Promise<QuickJsSandboxHost> {
  if (!sharedSandboxPromise) {
    sharedSandboxPromise = QuickJsSandboxHost.create();
  }
  return sharedSandboxPromise;
}

/**
 * Evaluates a candidate iui-mdx-v1 source against an executable TaskContract (T01..T20)
 * using 9 independent layered metrics inside QuickJS-NG WASM.
 */
export async function evaluateSource(
  taskId: string,
  source: string,
  options: EvaluateSourceOptions = {},
): Promise<EvalResult> {
  const t0 = performance.now();
  const providerStatus: ProviderStatus = options.providerStatus ?? 'notApplicable';
  const providerSucceeded = providerStatus === 'succeeded';
  const contract = getTaskContract(taskId);
  if (!contract) {
    throw new Error(`Unknown taskId "${taskId}". Expected one of T01..T20.`);
  }

  const makeEarlyResult = (params: {
    metrics: LayeredEvalMetrics;
    outcome: EvalOutcome;
    failureCategory: FailureCategory;
    compileWarnings?: CompileWarning[];
    activeEventCount?: number;
    stateKeyCount?: number;
    details: string[];
    error?: string | null;
  }): EvalResult => ({
    taskId: contract.id,
    category: contract.category,
    metrics: params.metrics,
    outcome: params.outcome,
    failureCategory: params.failureCategory,
    compileWarnings: params.compileWarnings ?? [],
    activeEventCount: params.activeEventCount ?? 0,
    stateKeyCount: params.stateKeyCount ?? 0,
    dispatchedEvents: 0,
    stateMutationsObserved: 0,
    checksPassed: 0,
    checksTotal: 0,
    details: params.details,
    error: params.error ?? null,
    latencyMs: Number((performance.now() - t0).toFixed(2)),
    isolatedChild: false,
  });

  // Layer 1: Provider status short-circuits only when provider explicitly failed or NOT_RUN
  if (providerStatus === 'failed') {
    return makeEarlyResult({
      metrics: {
        providerSucceeded: false,
        providerStatus: 'failed',
        sourceFormatSucceeded: false,
        compilationSucceeded: false,
        sandboxExecutionSucceeded: false,
        renderTreeValid: false,
        requiredControlsPresent: false,
        interactionSucceeded: false,
        semanticCorrectnessSucceeded: false,
        fullTaskSucceeded: false,
      },
      outcome: 'finalFailed',
      failureCategory: 'PROVIDER_ERROR',
      details: [options.providerError ?? 'LLM provider call failed'],
      error: options.providerError ?? 'PROVIDER_ERROR',
    });
  }

  if (providerStatus === 'NOT_RUN') {
    return makeEarlyResult({
      metrics: {
        providerSucceeded: false,
        providerStatus: 'NOT_RUN',
        sourceFormatSucceeded: false,
        compilationSucceeded: false,
        sandboxExecutionSucceeded: false,
        renderTreeValid: false,
        requiredControlsPresent: false,
        interactionSucceeded: false,
        semanticCorrectnessSucceeded: false,
        fullTaskSucceeded: false,
      },
      outcome: 'NOT_RUN',
      failureCategory: null,
      details: ['Live provider evaluation not run'],
    });
  }

  const trimmed = typeof source === 'string' ? source.trim() : '';
  const details: string[] = [];

  // Layer 2: Source Format check
  if (trimmed.length === 0) {
    return makeEarlyResult({
      metrics: {
        providerSucceeded,
        providerStatus,
        sourceFormatSucceeded: false,
        compilationSucceeded: false,
        sandboxExecutionSucceeded: false,
        renderTreeValid: false,
        requiredControlsPresent: false,
        interactionSucceeded: false,
        semanticCorrectnessSucceeded: false,
        fullTaskSucceeded: false,
      },
      outcome: 'finalFailed',
      failureCategory: 'EMPTY_RESPONSE',
      details: ['Source is empty or whitespace-only'],
    });
  }

  const scan = scanIncrementalBlocks(source, 0, 0, true);
  const hasJsxBlock = scan.blocks.some((b) => b.kind === 'jsx');
  const hasJsBlock = scan.blocks.some((b) => b.kind === 'js' && b.closed && b.raw.trim().length > 0);
  const sourceFormatSucceeded = hasJsxBlock && hasJsBlock;
  if (!hasJsxBlock) {
    details.push('Source contains no iui-mdx-v1 JSX component blocks (plain text/Markdown only)');
  } else if (!hasJsBlock) {
    details.push('Source contains JSX but lacks a closed :::js state/logic block');
  }

  const msgId =
    options.messageId ??
    `eval-${contract.id}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

  // Layer 3: Compilation check
  let compiled;
  try {
    compiled = compileOnce(msgId, source);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    details.push(`Fatal compile error: ${errMsg}`);
    return makeEarlyResult({
      metrics: {
        providerSucceeded,
        providerStatus,
        sourceFormatSucceeded,
        compilationSucceeded: false,
        sandboxExecutionSucceeded: false,
        renderTreeValid: false,
        requiredControlsPresent: false,
        interactionSucceeded: false,
        semanticCorrectnessSucceeded: false,
        fullTaskSucceeded: false,
      },
      outcome: 'finalFailed',
      failureCategory: 'COMPILE_ERROR',
      details,
      error: errMsg,
    });
  }

  const hasPartialCompileErrorAlert = compiled.warnings.some(
    (w) => w.code === 'JSX_PARSE_ERROR' || w.code === 'UNKNOWN_COMPONENT_DOWNGRADED',
  );
  const hasIncompleteBlockWarning = compiled.warnings.some(
    (w) => w.code === 'JS_BLOCK_PENDING' || w.code === 'JSX_STREAMING_DEFERRED',
  );

  const compilationSucceeded =
    compiled.compiledBlocks > 0 && !hasPartialCompileErrorAlert && !hasIncompleteBlockWarning;

  if (hasPartialCompileErrorAlert) {
    details.push(
      `Compiler downgraded malformed/unsupported JSX to Alert: ${compiled.warnings.map((w) => w.code).join(', ')}`,
    );
  } else if (hasIncompleteBlockWarning) {
    details.push(
      `Compiler deferred incomplete block: ${compiled.warnings.map((w) => w.code).join(', ')}`,
    );
  }

  // Layer 4: QuickJS-NG WASM Sandbox Execution
  const sandbox = await getEvaluatorSandbox();
  try {
    const rendered = sandbox.loadProgram(compiled);
    if (!rendered.ok) {
      details.push(`Sandbox execution failed: ${rendered.error.code} - ${rendered.error.message}`);
      const failCat: FailureCategory = !hasJsxBlock
        ? 'PLAIN_TEXT_ONLY'
        : hasPartialCompileErrorAlert
          ? 'PARTIAL_COMPILE_ERROR_ALERT'
          : !compilationSucceeded
            ? 'COMPILE_ERROR'
            : 'SANDBOX_ERROR';

      return makeEarlyResult({
        metrics: {
          providerSucceeded,
          providerStatus,
          sourceFormatSucceeded,
          compilationSucceeded,
          sandboxExecutionSucceeded: false,
          renderTreeValid: false,
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          fullTaskSucceeded: false,
        },
        outcome: 'finalFailed',
        failureCategory: failCat,
        compileWarnings: compiled.warnings,
        details,
        error: `${rendered.error.code}: ${rendered.error.message}`,
      });
    }

    const instruction = rendered.value;
    const sandboxExecutionSucceeded = true;

    // Layer 5: Render Tree Validity (host validateRenderTree + meaningful non-error UI)
    const treeInfo = analyzeRenderTreeMeaningfulness(instruction.tree);
    const renderTreeValid =
      treeInfo.validSchema &&
      treeInfo.hasMeaningfulUi &&
      !treeInfo.isErrorAlertOnly &&
      !treeInfo.hasCompileErrorAlert;

    if (treeInfo.hasCompileErrorAlert || hasPartialCompileErrorAlert) {
      details.push('Rendered tree contains compiler error downgrade Alert');
      return makeEarlyResult({
        metrics: {
          providerSucceeded,
          providerStatus,
          sourceFormatSucceeded,
          compilationSucceeded: false,
          sandboxExecutionSucceeded,
          renderTreeValid: false,
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          fullTaskSucceeded: false,
        },
        outcome: 'finalFailed',
        failureCategory: 'PARTIAL_COMPILE_ERROR_ALERT',
        compileWarnings: compiled.warnings,
        activeEventCount: instruction.activeEventIds.length,
        stateKeyCount: instruction.stateKeys.length,
        details,
      });
    }

    if (!hasJsxBlock) {
      return makeEarlyResult({
        metrics: {
          providerSucceeded,
          providerStatus,
          sourceFormatSucceeded: false,
          compilationSucceeded,
          sandboxExecutionSucceeded,
          renderTreeValid,
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          fullTaskSucceeded: false,
        },
        outcome: 'finalFailed',
        failureCategory: 'PLAIN_TEXT_ONLY',
        compileWarnings: compiled.warnings,
        activeEventCount: instruction.activeEventIds.length,
        stateKeyCount: instruction.stateKeys.length,
        details,
      });
    }

    if (!renderTreeValid) {
      details.push('Render tree failed host validation or contains no meaningful UI beyond an empty container');
      return makeEarlyResult({
        metrics: {
          providerSucceeded,
          providerStatus,
          sourceFormatSucceeded,
          compilationSucceeded,
          sandboxExecutionSucceeded,
          renderTreeValid: false,
          requiredControlsPresent: false,
          interactionSucceeded: false,
          semanticCorrectnessSucceeded: false,
          fullTaskSucceeded: false,
        },
        outcome: 'finalFailed',
        failureCategory: 'MISSING_REQUIRED_CONTROLS',
        compileWarnings: compiled.warnings,
        activeEventCount: instruction.activeEventIds.length,
        stateKeyCount: instruction.stateKeys.length,
        details,
      });
    }

    // Layers 6, 7, 8: Semantic Control Discovery, Real Interaction & Golden Semantic Correctness
    const harness = createSandboxHarness(sandbox, msgId, instruction);
    const taskRes = contract.executeAndVerify(harness);
    const stats = harness.getStats();
    details.push(...taskRes.details);

    const providerOkForFull = providerStatus === 'succeeded' || providerStatus === 'notApplicable';
    const fullTaskSucceeded =
      providerOkForFull &&
      sourceFormatSucceeded &&
      compilationSucceeded &&
      sandboxExecutionSucceeded &&
      renderTreeValid &&
      taskRes.requiredControlsPresent &&
      taskRes.interactionSucceeded &&
      taskRes.semanticCorrectnessSucceeded;

    let failureCategory: FailureCategory = null;
    if (!fullTaskSucceeded) {
      if (taskRes.failureCategory) {
        failureCategory = taskRes.failureCategory;
      } else if (!compilationSucceeded) {
        failureCategory = 'COMPILE_ERROR';
      } else if (!sourceFormatSucceeded) {
        failureCategory = 'NO_CALLBACK_OR_STATIC';
      } else {
        failureCategory = 'WRONG_FORMULA';
      }
    }

    const outcome: EvalOutcome = fullTaskSucceeded
      ? options.attempt === 'repaired'
        ? 'repairedSucceeded'
        : 'firstPassSucceeded'
      : 'finalFailed';

    return {
      taskId: contract.id,
      category: contract.category,
      metrics: {
        providerSucceeded,
        providerStatus,
        sourceFormatSucceeded,
        compilationSucceeded,
        sandboxExecutionSucceeded,
        renderTreeValid,
        requiredControlsPresent: taskRes.requiredControlsPresent,
        interactionSucceeded: taskRes.interactionSucceeded,
        semanticCorrectnessSucceeded: taskRes.semanticCorrectnessSucceeded,
        fullTaskSucceeded,
      },
      outcome,
      failureCategory,
      compileWarnings: compiled.warnings,
      activeEventCount: instruction.activeEventIds.length,
      stateKeyCount: instruction.stateKeys.length,
      dispatchedEvents: stats.dispatchedEvents,
      stateMutationsObserved: stats.stateMutationsObserved,
      checksPassed: taskRes.checksPassed,
      checksTotal: taskRes.checksTotal,
      details,
      error: null,
      latencyMs: Number((performance.now() - t0).toFixed(2)),
      isolatedChild: false,
    };
  } finally {
    sandbox.disposeMessage(msgId);
  }
}

/**
 * Runs all 10 deterministic Negative Controls + 9 Positive Controls in-process.
 */
export async function runSelfCheck(): Promise<SelfCheckReport> {
  const negResults: NegativeControlCheckResult[] = [];
  for (const fx of NEGATIVE_FIXTURES) {
    const ev = await evaluateSource(fx.taskId, fx.source, { providerStatus: 'notApplicable' });
    const rejected = !ev.metrics.fullTaskSucceeded;
    const categoryMatched = ev.failureCategory === fx.expectedFailureCategory;
    negResults.push({
      id: fx.id,
      title: fx.title,
      taskId: fx.taskId,
      expectedFailureCategory: fx.expectedFailureCategory,
      actualFailureCategory: ev.failureCategory,
      fullTaskSucceeded: ev.metrics.fullTaskSucceeded,
      categoryMatched,
      passedControl: rejected && categoryMatched,
      metrics: ev.metrics,
      details: ev.details,
    });
  }

  const posResults: PositiveControlCheckResult[] = [];
  for (const fx of POSITIVE_FIXTURES) {
    const ev = await evaluateSource(fx.taskId, fx.source, { providerStatus: 'notApplicable' });
    posResults.push({
      id: fx.id,
      title: fx.title,
      taskId: fx.taskId,
      scenarioId: fx.scenarioId,
      fullTaskSucceeded: ev.metrics.fullTaskSucceeded,
      failureCategory: ev.failureCategory,
      metrics: ev.metrics,
      details: ev.details,
    });
  }

  const negRejected = negResults.filter((r) => !r.fullTaskSucceeded).length;
  const negFalsePositives = negResults.filter((r) => r.fullTaskSucceeded).length;
  const negCatMatched = negResults.filter((r) => r.categoryMatched).length;
  const posPassed = posResults.filter((r) => r.fullTaskSucceeded).length;
  const posFailed = posResults.length - posPassed;

  return {
    negativeControls: {
      total: negResults.length,
      rejected: negRejected,
      falsePositiveCount: negFalsePositives,
      categoryMatched: negCatMatched,
      results: negResults,
    },
    positiveControls: {
      total: posResults.length,
      passed: posPassed,
      failed: posFailed,
      results: posResults,
    },
    allControlsPassed:
      negFalsePositives === 0 &&
      negCatMatched === negResults.length &&
      posFailed === 0,
  };
}

/**
 * Spawns `evaluation/isolatedEvalWorker.ts` inside a credential-stripped child process.
 * Strips OPENAI_API_KEY, DEEPSEEK_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY, AI_API_KEY,
 * and all *SECRET* / *TOKEN* / *KEY* env vars before spawning.
 */
export async function invokeIsolatedWorker(
  request: IsolatedWorkerRequest,
  timeoutMs = 20_000,
): Promise<IsolatedWorkerResponse> {
  const tsxCli = path.join(EXPERIMENT_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const workerScript = path.join(EXPERIMENT_ROOT, 'evaluation', 'isolatedEvalWorker.ts');
  if (!fs.existsSync(tsxCli)) {
    throw new Error(`tsx CLI not found at ${tsxCli}`);
  }
  if (!fs.existsSync(workerScript)) {
    throw new Error(`isolatedEvalWorker.ts not found at ${workerScript}`);
  }

  const sanitizedEnv = buildSanitizedChildEnv(process.env);

  return new Promise<IsolatedWorkerResponse>((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, workerScript], {
      cwd: EXPERIMENT_ROOT,
      env: sanitizedEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(new Error(`Isolated eval worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const trimmedOut = stdout.trim();
      if (!trimmedOut) {
        reject(
          new Error(
            `Isolated eval worker exited with code ${String(code)} and empty stdout. stderr: ${stderr.trim()}`,
          ),
        );
        return;
      }
      // Parse the last JSON line in case runtime emitted non-JSON diagnostic lines
      const lines = trimmedOut.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const lastLine = lines[lines.length - 1];
      try {
        const parsed = JSON.parse(lastLine) as IsolatedWorkerResponse;
        resolve(parsed);
      } catch (err) {
        reject(
          new Error(
            `Failed to parse isolated worker output (exit=${String(code)}): ${err instanceof Error ? err.message : String(err)}\nstdout: ${trimmedOut.slice(0, 500)}\nstderr: ${stderr.slice(0, 500)}`,
          ),
        );
      }
    });

    child.stdin.write(JSON.stringify(request), 'utf8');
    child.stdin.end();
  });
}

/**
 * Evaluates untrusted candidate code in a credential-stripped child process.
 */
export async function evaluateInIsolatedChild(
  taskId: string,
  source: string,
  options: EvaluateSourceOptions = {},
  timeoutMs = 20_000,
): Promise<EvalResult> {
  const response = await invokeIsolatedWorker(
    { mode: 'evaluate', taskId, source, options },
    timeoutMs,
  );
  if (!response.ok) {
    throw new Error(`Isolated worker returned error: ${response.error}`);
  }
  if (response.mode !== 'evaluate') {
    throw new Error(`Unexpected isolated worker response mode: ${response.mode}`);
  }
  return {
    ...response.result,
    isolatedChild: true,
    envAudit: response.envAudit,
  };
}
