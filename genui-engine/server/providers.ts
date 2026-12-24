/**
 * Phase 05 Server-side LLM Provider Adapters (OpenAI-compatible / DeepSeek + Deterministic Fault Injector).
 *
 * Security invariants:
 * - API keys are read ONLY on the server from explicitly injected environment variables.
 * - Credentials are NEVER logged, returned to browsers, or exposed to sandboxed JS.
 * - Outbound URLs reject embedded credentials, query/fragment, control chars, and non-TLS public HTTP.
 * - Bounded SSE line / event / total byte decoding mirrors `ai-service/app/provider_stream.py`.
 * - ZERO silent fallback to canned answers: live unconfigured mode fails explicitly with
 *   `PROVIDER_UNCONFIGURED`; mock mode MUST be explicitly requested (`providerMode: 'mock'`).
 */

import type {
  GenerationErrorCode,
  GenerationStartRequest,
  ProviderIdentity,
  TokenUsage,
} from '../generation/sessionProtocol.ts';
import { buildGenerationSystemPrompt } from '../generation/promptContract.ts';

const MAX_SSE_LINE_BYTES = 65_536;
const MAX_SSE_EVENT_BYTES = 256 * 1024;
const MAX_SSE_TOTAL_BYTES = 4 * 1024 * 1024;

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export type ProviderStreamEvent =
  | { kind: 'content'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'usage'; usage: TokenUsage }
  | { kind: 'done'; finishReason: string | null };

export class ProviderStreamError extends Error {
  readonly code: GenerationErrorCode;
  readonly httpStatus?: number;
  readonly retryable: boolean;

  constructor(code: GenerationErrorCode, message: string, options?: { httpStatus?: number; retryable?: boolean }) {
    super(message);
    this.name = 'ProviderStreamError';
    this.code = code;
    this.httpStatus = options?.httpStatus;
    this.retryable = options?.retryable ?? false;
  }
}

export interface LlmStreamCallInput {
  readonly messages: readonly ChatMessage[];
  readonly temperature?: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly isRepairAttempt?: boolean;
  readonly mockScenario?: string;
  readonly mockFault?: GenerationStartRequest['mockFault'];
}

export interface LlmProviderAdapter {
  readonly identity: ProviderIdentity;
  streamChat(input: LlmStreamCallInput): AsyncIterable<ProviderStreamEvent>;
}

export interface LiveProviderConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly name: 'openai' | 'deepseek' | 'openai-compatible';
  readonly baseUrlRedacted: string;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function validateAndRedactBaseUrl(rawUrl: string): { normalized: string; redacted: string } {
  if (!rawUrl || /[\s\x00-\x1f\\]/.test(rawUrl)) {
    throw new ProviderStreamError('PROVIDER_AUTH_ERROR', 'LLM base URL contains invalid characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ProviderStreamError('PROVIDER_AUTH_ERROR', 'LLM base URL is malformed.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ProviderStreamError('PROVIDER_AUTH_ERROR', 'LLM base URL must use https or loopback http.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ProviderStreamError('PROVIDER_AUTH_ERROR', 'LLM base URL must not embed credentials, query, or hash.');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new ProviderStreamError('PROVIDER_AUTH_ERROR', 'Non-loopback LLM endpoint must use TLS (https).');
  }
  const normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  const redacted = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
  return { normalized, redacted };
}

export function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
}

function detectProviderName(baseUrl: string): 'openai' | 'deepseek' | 'openai-compatible' {
  const lower = baseUrl.toLowerCase();
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('api.openai.com')) return 'openai';
  return 'openai-compatible';
}

/**
 * Resolves live OpenAI-compatible / DeepSeek configuration ONLY from explicitly
 * injected environment variables. Returns `null` if no API key is configured.
 */
export function resolveLiveProviderConfig(env: NodeJS.ProcessEnv = process.env): LiveProviderConfig | null {
  const genuiKey = env.GENUI_LLM_API_KEY?.trim();
  const deepseekKey = env.DEEPSEEK_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();
  const genericKey = env.LLM_API_KEY?.trim();

  let apiKey = '';
  let rawBase = '';
  let model = '';

  if (genuiKey) {
    apiKey = genuiKey;
    rawBase = env.GENUI_LLM_BASE_URL?.trim() || env.LLM_BASE_URL?.trim() || 'https://api.openai.com/v1';
    model = env.GENUI_LLM_MODEL?.trim() || env.LLM_MODEL?.trim() || 'gpt-4o-mini';
  } else if (deepseekKey) {
    apiKey = deepseekKey;
    rawBase = env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com/v1';
    model = env.DEEPSEEK_MODEL?.trim() || 'deepseek-chat';
  } else if (openaiKey) {
    apiKey = openaiKey;
    rawBase = env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1';
    model = env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  } else if (genericKey) {
    apiKey = genericKey;
    rawBase = env.LLM_BASE_URL?.trim() || 'https://api.openai.com/v1';
    model = env.LLM_MODEL?.trim() || 'gpt-4o-mini';
  } else {
    return null;
  }

  const { normalized, redacted } = validateAndRedactBaseUrl(rawBase);
  return {
    apiKey,
    baseUrl: normalized,
    model,
    name: detectProviderName(normalized),
    baseUrlRedacted: redacted,
  };
}

function parseUsageObject(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const promptTokens = Number(r.prompt_tokens ?? 0);
  const completionTokens = Number(r.completion_tokens ?? 0);
  const details = r.completion_tokens_details as Record<string, unknown> | undefined;
  const reasoningTokens = Number(details?.reasoning_tokens ?? r.reasoning_tokens ?? 0);
  const totalTokens = Number(r.total_tokens ?? promptTokens + completionTokens);
  if (![promptTokens, completionTokens, totalTokens].every((n) => Number.isFinite(n) && n >= 0)) {
    return null;
  }
  return {
    promptTokens: Math.floor(promptTokens),
    completionTokens: Math.floor(completionTokens),
    reasoningTokens: Number.isFinite(reasoningTokens) && reasoningTokens > 0 ? Math.floor(reasoningTokens) : 0,
    totalTokens: Math.floor(totalTokens),
  };
}

/**
 * Parses a single OpenAI-compatible SSE `data:` payload, separating DeepSeek/reasoning
 * `reasoning_content` from final `content` deltas.
 */
export function parseOpenAiStreamData(rawData: string): ProviderStreamEvent[] {
  const trimmed = rawData.trim();
  if (!trimmed) return [];
  // `[DONE]` is a transport sentinel (not a finish_reason value).
  if (trimmed === '[DONE]') return [{ kind: 'done', finishReason: null }];

  let chunk: Record<string, unknown>;
  try {
    chunk = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', 'Upstream SSE frame contained invalid JSON.');
  }
  if (!chunk || typeof chunk !== 'object') {
    return [];
  }

  const out: ProviderStreamEvent[] = [];
  const usage = parseUsageObject(chunk.usage);
  if (usage) out.push({ kind: 'usage', usage });

  const choices = chunk.choices;
  if (!Array.isArray(choices) || choices.length === 0) return out;
  const first = choices[0] as Record<string, unknown>;
  const delta = (first.delta ?? first.message ?? {}) as Record<string, unknown>;

  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    out.push({ kind: 'reasoning', text: delta.reasoning_content });
  }
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    out.push({ kind: 'content', text: delta.content });
  }
  if (typeof first.finish_reason === 'string' && first.finish_reason.length > 0) {
    out.push({ kind: 'done', finishReason: first.finish_reason });
  }
  return out;
}

export class OpenAiCompatibleStreamProvider implements LlmProviderAdapter {
  readonly identity: ProviderIdentity;
  private readonly config: LiveProviderConfig;

  constructor(config: LiveProviderConfig) {
    this.config = config;
    this.identity = {
      kind: 'live',
      name: config.name,
      model: config.model,
      baseUrlRedacted: config.baseUrlRedacted,
    };
  }

  async *streamChat(input: LlmStreamCallInput): AsyncIterable<ProviderStreamEvent> {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    input.signal.addEventListener('abort', onExternalAbort, { once: true });
    if (input.signal.aborted) controller.abort();

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, input.timeoutMs);

    try {
      const endpoint = `${this.config.baseUrl}/chat/completions`;
      const bodyPayload: Record<string, unknown> = {
        model: this.config.model,
        messages: input.messages.length > 0
          ? input.messages
          : [{ role: 'system', content: buildGenerationSystemPrompt() }],
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: input.maxTokens,
      };
      if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
        bodyPayload.temperature = Math.max(0, Math.min(2, input.temperature));
      }

      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify(bodyPayload),
          signal: controller.signal,
        });
      } catch {
        if (timedOut) {
          throw new ProviderStreamError('PROVIDER_TIMEOUT', `Upstream LLM timed out after ${input.timeoutMs}ms.`, { retryable: true });
        }
        if (input.signal.aborted) {
          throw new ProviderStreamError('PROVIDER_ABORTED', 'Generation aborted by client.', { retryable: false });
        }
        throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', 'Failed to connect to upstream LLM endpoint.', { retryable: true });
      }

      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          throw new ProviderStreamError('PROVIDER_AUTH_ERROR', `Upstream LLM rejected authentication (HTTP ${res.status}).`, { httpStatus: res.status });
        }
        if (res.status === 429) {
          throw new ProviderStreamError('PROVIDER_RATE_LIMITED', 'Upstream LLM rate limit exceeded (HTTP 429).', { httpStatus: 429, retryable: true });
        }
        throw new ProviderStreamError('PROVIDER_HTTP_ERROR', `Upstream LLM returned HTTP ${res.status}.`, { httpStatus: res.status, retryable: res.status >= 500 });
      }
      if (!res.body) {
        throw new ProviderStreamError('PROVIDER_EMPTY_RESPONSE', 'Upstream LLM returned an empty response body.');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let lineBuf = '';
      let dataLines: string[] = [];
      let eventBytes = 0;
      let totalBytes = 0;
      let emittedContentChars = 0;
      let finishedReason: string | null = null;
      let sawFinishReason = false;
      let sawDoneSentinel = false;

      const flushEvent = async function* (): AsyncGenerator<ProviderStreamEvent> {
        if (dataLines.length === 0) return;
        const payload = dataLines.join('\n');
        dataLines = [];
        eventBytes = 0;
        for (const evt of parseOpenAiStreamData(payload)) {
          if (evt.kind === 'content') emittedContentChars += evt.text.length;
          if (evt.kind === 'done') {
            if (evt.finishReason !== null) {
              sawFinishReason = true;
              // Preserve explicit non-stop finish reasons (e.g. 'length', 'content_filter').
              if (finishedReason === null || finishedReason === 'stop') {
                finishedReason = evt.finishReason;
              }
            } else {
              sawDoneSentinel = true;
            }
          }
          yield evt;
        }
      };

      const processLine = async function* (rawLine: string): AsyncGenerator<ProviderStreamEvent> {
        const line = rawLine.replace(/\r$/, '');
        if (line === '') {
          yield* flushEvent();
          return;
        }
        if (line.startsWith(':')) return;
        if (line.startsWith('data:')) {
          const val = line.slice(5).replace(/^ /, '');
          const added = Buffer.byteLength(val, 'utf8') + (dataLines.length > 0 ? 1 : 0);
          eventBytes += added;
          if (eventBytes > MAX_SSE_EVENT_BYTES) {
            throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', 'Upstream SSE event exceeded max byte cap.');
          }
          dataLines.push(val);
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_SSE_TOTAL_BYTES) {
          await reader.cancel().catch(() => {});
          throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', 'Upstream SSE stream exceeded total byte cap.');
        }
        lineBuf += decoder.decode(value, { stream: true });
        if (lineBuf.length > MAX_SSE_LINE_BYTES && !lineBuf.includes('\n')) {
          await reader.cancel().catch(() => {});
          throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', 'Upstream SSE line exceeded max byte cap.');
        }
        let nl = lineBuf.indexOf('\n');
        while (nl !== -1) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          yield* processLine(line);
          nl = lineBuf.indexOf('\n');
        }
      }

      lineBuf += decoder.decode();
      if (lineBuf.length > 0) {
        yield* processLine(lineBuf);
      }
      yield* flushEvent();

      if (input.signal.aborted) {
        throw new ProviderStreamError('PROVIDER_ABORTED', 'Generation aborted by client.', { retryable: false });
      }
      if (timedOut) {
        throw new ProviderStreamError('PROVIDER_TIMEOUT', `Upstream LLM timed out after ${input.timeoutMs}ms.`, { retryable: true });
      }
      if (emittedContentChars === 0) {
        throw new ProviderStreamError('PROVIDER_EMPTY_RESPONSE', 'Upstream LLM completed with zero content tokens.');
      }
      if (finishedReason === 'length') {
        throw new ProviderStreamError('PROVIDER_TRUNCATED', 'Upstream LLM output was truncated at token budget limit.');
      }
      if (!sawFinishReason && !sawDoneSentinel) {
        throw new ProviderStreamError(
          'PROVIDER_NETWORK_ERROR',
          'Upstream LLM stream ended unexpectedly without finish_reason or [DONE].',
          { retryable: true },
        );
      }
      if (finishedReason !== null && finishedReason !== 'stop') {
        throw new ProviderStreamError(
          'PROVIDER_HTTP_ERROR',
          `Upstream LLM stream ended with abnormal finish_reason="${finishedReason}".`,
          { retryable: false },
        );
      }
    } catch (err) {
      if (err instanceof ProviderStreamError) throw err;
      if (timedOut) {
        throw new ProviderStreamError('PROVIDER_TIMEOUT', `Upstream LLM timed out after ${input.timeoutMs}ms.`, { retryable: true });
      }
      if (input.signal.aborted) {
        throw new ProviderStreamError('PROVIDER_ABORTED', 'Generation aborted by client.', { retryable: false });
      }
      throw new ProviderStreamError('PROVIDER_NETWORK_ERROR', redactSecrets(err instanceof Error ? err.message : 'Upstream stream error.'), { retryable: true });
    } finally {
      clearTimeout(deadlineTimer);
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic Mock / Fault-Injection Provider (ONLY used when explicitly requested)
// ---------------------------------------------------------------------------

const MOCK_FIXTURES: Record<string, string> = {
  dorm_budget: `## Dorm Opening Budget (Example Data)

Adjust your budget and quantities below. *(All prices are illustrative example data.)*

:::js
const [budget, setBudget] = useState(500);
const [deskLamp, setDeskLamp] = useState(1);
const [storage, setStorage] = useState(2);
const total = deskLamp * 79 + storage * 45 + 120;
const remaining = budget - total;
:::

<Stack variant="card" padding={14} gap={10}>
  <Slider label="Total Budget" min={200} max={1200} step={20} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Row gap={8} wrap>
    <Button size="sm" onClick={() => setDeskLamp(deskLamp + 1)}>{"Add Lamp (" + deskLamp + ")"}</Button>
    <Button size="sm" onClick={() => setStorage(storage + 1)}>{"Add Storage Box (" + storage + ")"}</Button>
    <Button size="sm" variant="ghost" onClick={() => { setDeskLamp(1); setStorage(2); }}>Reset</Button>
  </Row>
  <Grid columns={3} gap={10}>
    <Metric label="Budget" value={"¥" + budget} />
    <Metric label="Spent" value={"¥" + total} />
    <Metric label="Remaining" value={"¥" + remaining} />
  </Grid>
  <Alert tone={remaining < 0 ? "warning" : "success"} title="Budget Check" text={remaining < 0 ? "Over budget by ¥" + (-remaining) : "Within budget, ¥" + remaining + " left."} />
</Stack>

Feel free to adjust the slider while the rest of this explanation streams in.`,

  plain_qa: `### Why use incremental compilation?

Incremental compilation splits a streaming response into independent blocks (Markdown, logic, and UI trees) so only the actively growing block is re-parsed on each update.

- **Lower CPU overhead**: completed blocks stay cached by content hash.
- **Better responsiveness**: user interactions keep running while prose continues streaming.
- **Safer isolation**: malformed trailing syntax never destroys earlier valid UI.`,

  compound_interest: `## Compound Interest Explorer (Example Data)

:::js
const [principal, setPrincipal] = useState(10000);
const [rate, setRate] = useState(6);
const [years, setYears] = useState(10);
const points = Array.from({ length: Math.min(years, 10) }, (_, i) => {
  const y = i + 1;
  return { label: "Y" + y, value: Math.round(principal * Math.pow(1 + rate / 100, y)) };
});
const finalAmt = Math.round(principal * Math.pow(1 + rate / 100, years));
:::

<Stack variant="card" padding={14} gap={10}>
  <Slider label="Principal" min={1000} max={50000} step={1000} value={principal} unit="CNY" onChange={(v) => setPrincipal(v)} />
  <Slider label="Annual Rate" min={1} max={15} step={1} value={rate} unit="%" onChange={(v) => setRate(v)} />
  <Slider label="Years" min={1} max={20} step={1} value={years} unit="yr" onChange={(v) => setYears(v)} />
  <Metric label="Final Amount" value={"¥" + finalAmt} />
  <BarChart title="Growth Projection" unit="CNY" items={points} />
</Stack>`,

  mixed_dual_calc: `## Dual Independent Calculators & Chart (Example Data)

Here is a brief explanation introducing two independent widgets plus a linked chart.

:::js
function MiniCounter({ title, unitPrice }) {
  const [count, setCount] = useState(1);
  return (
    <Row key={title} gap={8} align="center" justify="space-between">
      <Text>{title + ": " + count + " (¥" + (count * unitPrice) + ")"}</Text>
      <Button size="sm" onClick={() => setCount(count + 1)}>{"Add " + title}</Button>
    </Row>
  );
}
const [budget, setBudget] = useState(300);
:::

<Stack variant="card" padding={14} gap={10}>
  <Heading level={3}>Independent Counters</Heading>
  <MiniCounter key="coffee" title="Coffee" unitPrice={18} />
  <MiniCounter key="notebook" title="Notebook" unitPrice={25} />
  <Divider label="Linked Budget Chart" />
  <Slider label="Allowance" min={100} max={600} step={20} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <BarChart title="Allocation" unit="CNY" items={[{ label: "Books", value: Math.round(budget * 0.4) }, { label: "Food", value: Math.round(budget * 0.45) }, { label: "Reserve", value: Math.round(budget * 0.15) }]} />
</Stack>

Trailing summary prose continues safely while you interact above.`,

  repaired_ok: `## Recovered Calculator (Example Data)

:::js
const [n, setN] = useState(1);
:::

<Stack variant="card" padding={14} gap={8}>
  <Metric label="Recovered Count" value={String(n)} />
  <Button size="sm" onClick={() => setN(n + 1)}>Increment</Button>
</Stack>`,
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function splitMockTokens(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) {
    out.push(chars.slice(i, i + size).join(''));
  }
  return out;
}

export class DeterministicMockStreamProvider implements LlmProviderAdapter {
  readonly identity: ProviderIdentity = {
    kind: 'mock-test',
    name: 'mock-fault-injector',
    model: 'deterministic-mock/1.0',
    baseUrlRedacted: 'local://mock-test',
    degradedReason: 'MOCK_TEST_PROVIDER_EXPLICITLY_SELECTED',
  };

  /** Total upstream call invocations (verifies reconnect NEVER re-calls the LLM). */
  callCount = 0;

  async *streamChat(input: LlmStreamCallInput): AsyncIterable<ProviderStreamEvent> {
    this.callCount += 1;
    const fault = input.mockFault ?? 'none';

    if (fault === 'rate_limit') {
      throw new ProviderStreamError('PROVIDER_RATE_LIMITED', 'Simulated HTTP 429 rate limit.', { httpStatus: 429, retryable: true });
    }
    if (fault === 'timeout') {
      await sleepAbortable(Math.min(120, input.timeoutMs), input.signal);
      throw new ProviderStreamError('PROVIDER_TIMEOUT', 'Simulated upstream timeout.', { retryable: true });
    }
    if (fault === 'empty') {
      yield { kind: 'done', finishReason: 'stop' };
      throw new ProviderStreamError('PROVIDER_EMPTY_RESPONSE', 'Simulated empty upstream response.');
    }

    // Separate reasoning delta first (verifies thinking content never leaks into compiler!)
    yield { kind: 'reasoning', text: '[mock-reasoning] Planning response format cleanly.' };

    let content: string;
    if (input.isRepairAttempt && fault === 'bad_syntax_then_repair') {
      content = MOCK_FIXTURES.repaired_ok;
    } else if (fault === 'bad_syntax_then_repair') {
      content = `## Broken Draft\n\n:::js\nconst [x, setX] = useState(1;\n:::\n\n<Text>Broken</Text>`;
    } else if (fault === 'forbidden_code') {
      content = `## Security Probe\n\n:::js\neval("1+1");\n:::\n\n<Text>Blocked</Text>`;
    } else if (fault === 'unknown_component') {
      content = `## Unknown Component\n\n<EvilScriptTag foo="bar">hi</EvilScriptTag>`;
    } else if (input.mockScenario && MOCK_FIXTURES[input.mockScenario]) {
      content = MOCK_FIXTURES[input.mockScenario];
    } else {
      content = MOCK_FIXTURES.dorm_budget;
    }

    const chunkSize = fault === 'burst' ? 4 : fault === 'slow' ? 20 : 28;
    const delayMs = fault === 'burst' ? 1 : fault === 'slow' ? 90 : 18;
    const tokens = splitMockTokens(content, chunkSize);

    for (let i = 0; i < tokens.length; i++) {
      if (input.signal.aborted) {
        throw new ProviderStreamError('PROVIDER_ABORTED', 'Generation aborted by client.');
      }
      yield { kind: 'content', text: tokens[i] };
      if (fault === 'truncated' && i === Math.floor(tokens.length / 2)) {
        yield {
          kind: 'usage',
          usage: { promptTokens: 120, completionTokens: i * 4, reasoningTokens: 8, totalTokens: 128 + i * 4 },
        };
        throw new ProviderStreamError('PROVIDER_TRUNCATED', 'Simulated token budget truncation (finish_reason=length).');
      }
      if (delayMs > 0) await sleepAbortable(delayMs, input.signal);
    }

    yield {
      kind: 'usage',
      usage: {
        promptTokens: 180,
        completionTokens: Math.ceil(content.length / 4),
        reasoningTokens: 12,
        totalTokens: 192 + Math.ceil(content.length / 4),
      },
    };
    yield { kind: 'done', finishReason: 'stop' };
  }
}
