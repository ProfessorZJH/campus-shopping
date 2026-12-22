/**
 * Phase 00.1 Rebuilt LLM Evaluation Harness (9 Independent Layered Metrics + 20 Executable Contracts
 * + 10 Deterministic Negative Controls + Positive Controls + Credential-Stripped Child Isolation).
 *
 * STRICT HONESTY & SECURITY POLICY:
 * - Never fabricates model outputs or substitutes fixed templates as live LLM outputs.
 * - Never executes untrusted model-generated code in a process holding API keys; ALL code
 *   evaluation runs inside `evaluation/isolatedEvalWorker.ts` with stripped credentials.
 * - When OPENAI_API_KEY is absent, runs the deterministic evaluator self-check (10 negative +
 *   9 positive controls), writes structured JSON to var/verify/genui-rebuild-phase00-1/live-llm-eval-phase00-1.json
 *   with liveModelEvaluation.status = "NOT_RUN", and exits 0 iff all self-check controls pass.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXPERIMENT_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(__dirname, '../../..');
const OUT_DIR = path.join(REPO_ROOT, 'var', 'verify', 'genui-rebuild-phase00-2');
const OUT_PATH = path.join(OUT_DIR, 'live-llm-eval-phase00-2.json');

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

function buildSanitizedChildEnv(parentEnv = process.env) {
  const clean = {};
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

/**
 * Invokes `evaluation/isolatedEvalWorker.ts` via `node --import tsx` in a credential-stripped child process
 * (avoiding tsx CLI IPC pipe issues in restricted environments).
 */
function callIsolatedEvalWorker(request, timeoutMs = 45_000) {
  const workerScript = path.join(EXPERIMENT_ROOT, 'evaluation', 'isolatedEvalWorker.ts');

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', workerScript], {
      cwd: EXPERIMENT_ROOT,
      env: buildSanitizedChildEnv(process.env),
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
      reject(new Error(`isolatedEvalWorker timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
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
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(new Error(`isolatedEvalWorker exited ${code} with empty stdout. stderr: ${stderr.trim()}`));
        return;
      }
      const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
      try {
        resolve(JSON.parse(lines[lines.length - 1]));
      } catch (err) {
        reject(new Error(`Invalid JSON from isolatedEvalWorker: ${err.message}\n${trimmed.slice(0, 400)}`));
      }
    });

    child.stdin.write(JSON.stringify(request), 'utf8');
    child.stdin.end();
  });
}

function stripOuterMarkdownFence(raw) {
  const trimmed = String(raw || '').trim();
  const m = /^```(?:[a-zA-Z0-9_-]+)?\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

async function callOpenAiChat({ baseUrl, apiKey, model, messages }) {
  const t0 = Date.now();
  const resp = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages,
    }),
  });
  const latencyMs = Date.now() - t0;
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    return {
      ok: false,
      httpStatus: resp.status,
      error: `HTTP ${resp.status}: ${errBody.slice(0, 300)}`,
      content: '',
      usage: null,
      latencyMs,
    };
  }
  const json = await resp.json();
  const content = json.choices?.[0]?.message?.content ?? '';
  return {
    ok: true,
    httpStatus: resp.status,
    error: null,
    content: stripOuterMarkdownFence(content),
    usage: json.usage ?? null,
    latencyMs,
  };
}

const SYSTEM_PROMPT = [
  'You generate interactive UI documents in `iui-mdx-v1` format.',
  'Format rules:',
  '1. Start with a short Markdown heading if helpful, then declare state and derived computations inside a `:::js ... :::` block using `const [x, setX] = useState(init);`.',
  '2. Render the UI using JSX with ONLY these allowed components: Stack, Row, Grid, Text, Heading, Button, Slider, Input, Select, Checkbox, Metric, Progress, Badge, BarChart, Divider, Alert.',
  '3. Wire real interactive handlers (`onClick`, `onChange`) that update state via `useState` setters. Respect all numeric formulas, conditional button disabling, and boundary/invalid input safety (no NaN/Infinity).',
  '4. Do NOT output imports, exports, raw HTML tags, `<script>`, or explanations outside the iui-mdx-v1 document. Do NOT wrap the whole response in triple-backtick code fences.',
].join('\n');

function aggregateLayerCounts(taskResults) {
  const count = (fn) => taskResults.filter(fn).length;
  return {
    providerSucceeded: count((r) => r.metrics.providerSucceeded),
    sourceFormatSucceeded: count((r) => r.metrics.sourceFormatSucceeded),
    compilationSucceeded: count((r) => r.metrics.compilationSucceeded),
    sandboxExecutionSucceeded: count((r) => r.metrics.sandboxExecutionSucceeded),
    renderTreeValid: count((r) => r.metrics.renderTreeValid),
    requiredControlsPresent: count((r) => r.metrics.requiredControlsPresent),
    interactionSucceeded: count((r) => r.metrics.interactionSucceeded),
    semanticCorrectnessSucceeded: count((r) => r.metrics.semanticCorrectnessSucceeded),
    fullTaskSucceeded: count((r) => r.metrics.fullTaskSucceeded),
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const apiKey = process.env.OPENAI_API_KEY || '';
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  // Always run deterministic evaluator self-check & fetch authoritative 20 tasks via isolated worker
  const [selfCheckResp, tasksResp] = await Promise.all([
    callIsolatedEvalWorker({ mode: 'self-check' }, 45_000),
    callIsolatedEvalWorker({ mode: 'list-tasks' }, 20_000),
  ]);

  if (!selfCheckResp.ok || selfCheckResp.mode !== 'self-check') {
    throw new Error(`Evaluator self-check worker failed: ${selfCheckResp.error || 'unknown error'}`);
  }
  if (!tasksResp.ok || tasksResp.mode !== 'list-tasks') {
    throw new Error(`Failed to load 20 task contracts: ${tasksResp.error || 'unknown error'}`);
  }

  const evaluatorSelfCheck = selfCheckResp.report;
  const tasks20 = tasksResp.tasks;

  if (!apiKey) {
    const report = {
      schemaVersion: 'genui-eval-phase00-2-v1',
      generatedAt: new Date().toISOString(),
      evaluatorSelfCheck,
      liveModelEvaluation: {
        status: 'NOT_RUN',
        reason:
          'OPENAI_API_KEY is not configured in environment. Per project honesty rules, no paid credentials are used without authorization and no synthetic outputs are substituted as real model outputs.',
        configuredBaseUrl: baseUrl,
        configuredModel: model,
        taskCount: tasks20.length,
        howToRun: 'OPENAI_API_KEY=<key> OPENAI_BASE_URL=<url> OPENAI_MODEL=<model> npm run eval:live',
        tasks: tasks20.map((t) => ({
          taskId: t.id,
          category: t.category,
          title: t.title,
          verificationMode: t.verificationMode,
          outcome: 'NOT_RUN',
          providerStatus: 'NOT_RUN',
        })),
      },
    };

    fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');
    console.log(
      JSON.stringify(
        {
          outPath: OUT_PATH,
          liveModelEvaluationStatus: report.liveModelEvaluation.status,
          evaluatorSelfCheckSummary: {
            allControlsPassed: evaluatorSelfCheck.allControlsPassed,
            negativeControls: {
              total: evaluatorSelfCheck.negativeControls.total,
              rejected: evaluatorSelfCheck.negativeControls.rejected,
              falsePositiveCount: evaluatorSelfCheck.negativeControls.falsePositiveCount,
              categoryMatched: evaluatorSelfCheck.negativeControls.categoryMatched,
            },
            positiveControls: {
              total: evaluatorSelfCheck.positiveControls.total,
              passed: evaluatorSelfCheck.positiveControls.passed,
              failed: evaluatorSelfCheck.positiveControls.failed,
            },
            fullMatrixConfusion: evaluatorSelfCheck.fullMatrix?.confusionMatrix ?? null,
            holdoutConfusion: evaluatorSelfCheck.holdoutSuite?.confusionMatrix ?? null,
            envIsolationVerified: evaluatorSelfCheck.envAudit?.strippedVerified ?? false,
          },
        },
        null,
        2,
      ),
    );

    if (!evaluatorSelfCheck.allControlsPassed || !evaluatorSelfCheck.envAudit?.strippedVerified) {
      process.exitCode = 1;
    }
    return;
  }

  // Live OpenAI-compatible evaluation path (parent holds API key; child worker executes untrusted code with stripped env)
  const taskResults = [];
  for (const task of tasks20) {
    const firstCall = await callOpenAiChat({
      baseUrl,
      apiKey,
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: task.prompt },
      ],
    });

    if (!firstCall.ok) {
      const failResp = await callIsolatedEvalWorker({
        mode: 'evaluate',
        taskId: task.id,
        source: '',
        options: {
          providerStatus: 'failed',
          attempt: 'firstPass',
          providerError: firstCall.error,
        },
      });
      const evalRes = failResp.ok ? failResp.result : null;
      taskResults.push({
        taskId: task.id,
        category: task.category,
        title: task.title,
        outcome: 'finalFailed',
        failureCategory: 'PROVIDER_ERROR',
        metrics: evalRes?.metrics ?? {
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
        attempts: 1,
        usage: { firstPass: firstCall.usage, repair: null },
        latencyMs: { firstPass: firstCall.latencyMs, repair: 0, total: firstCall.latencyMs },
        error: firstCall.error,
      });
      continue;
    }

    const firstEvalResp = await callIsolatedEvalWorker({
      mode: 'evaluate',
      taskId: task.id,
      source: firstCall.content,
      options: { providerStatus: 'succeeded', attempt: 'firstPass' },
    });
    if (!firstEvalResp.ok) {
      throw new Error(`Isolated evaluation crashed on ${task.id}: ${firstEvalResp.error}`);
    }
    const firstEval = firstEvalResp.result;

    if (firstEval.metrics.fullTaskSucceeded) {
      taskResults.push({
        taskId: task.id,
        category: task.category,
        title: task.title,
        outcome: 'firstPassSucceeded',
        failureCategory: null,
        metrics: firstEval.metrics,
        attempts: 1,
        firstPassResult: firstEval,
        repairResult: null,
        usage: { firstPass: firstCall.usage, repair: null },
        latencyMs: {
          firstPass: firstCall.latencyMs,
          repair: 0,
          total: firstCall.latencyMs + firstEval.latencyMs,
        },
      });
      continue;
    }

    // Single targeted repair turn
    const repairPrompt = [
      `Your previous iui-mdx-v1 output failed automated executable verification.`,
      `Failure category: ${firstEval.failureCategory}`,
      `Diagnostic details:\n- ${(firstEval.details || []).join('\n- ') || 'None'}`,
      `Please return a corrected, complete iui-mdx-v1 document that satisfies all requirements and edge cases.`,
    ].join('\n');

    const repairCall = await callOpenAiChat({
      baseUrl,
      apiKey,
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: task.prompt },
        { role: 'assistant', content: firstCall.content },
        { role: 'user', content: repairPrompt },
      ],
    });

    let finalEval = firstEval;
    let repairEval = null;
    if (repairCall.ok) {
      const repResp = await callIsolatedEvalWorker({
        mode: 'evaluate',
        taskId: task.id,
        source: repairCall.content,
        options: { providerStatus: 'succeeded', attempt: 'repaired' },
      });
      if (repResp.ok) {
        repairEval = repResp.result;
        finalEval = repairEval;
      }
    }

    taskResults.push({
      taskId: task.id,
      category: task.category,
      title: task.title,
      outcome: finalEval.metrics.fullTaskSucceeded ? 'repairedSucceeded' : 'finalFailed',
      failureCategory: finalEval.failureCategory,
      metrics: finalEval.metrics,
      attempts: 2,
      firstPassResult: firstEval,
      repairResult: repairEval,
      usage: { firstPass: firstCall.usage, repair: repairCall.usage },
      latencyMs: {
        firstPass: firstCall.latencyMs,
        repair: repairCall.latencyMs,
        total:
          firstCall.latencyMs +
          firstEval.latencyMs +
          repairCall.latencyMs +
          (repairEval?.latencyMs ?? 0),
      },
    });
  }

  const firstPassSucceededCount = taskResults.filter((r) => r.outcome === 'firstPassSucceeded').length;
  const repairedSucceededCount = taskResults.filter((r) => r.outcome === 'repairedSucceeded').length;
  const finalFailedCount = taskResults.filter((r) => r.outcome === 'finalFailed').length;

  const report = {
    schemaVersion: 'genui-eval-phase00-1-v1',
    generatedAt: new Date().toISOString(),
    evaluatorSelfCheck,
    liveModelEvaluation: {
      status: 'COMPLETED',
      configuredBaseUrl: baseUrl,
      configuredModel: model,
      taskCount: taskResults.length,
      firstPassSucceededCount,
      repairedSucceededCount,
      finalFailedCount,
      layeredPassCounts: aggregateLayerCounts(taskResults),
      tasks: taskResults,
    },
  };

  fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2), 'utf8');
  console.log(
    JSON.stringify(
      {
        outPath: OUT_PATH,
        status: report.liveModelEvaluation.status,
        model,
        taskCount: taskResults.length,
        firstPassSucceededCount,
        repairedSucceededCount,
        finalFailedCount,
        layeredPassCounts: report.liveModelEvaluation.layeredPassCounts,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
