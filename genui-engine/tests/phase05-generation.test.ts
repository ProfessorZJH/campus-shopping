import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ALLOWED_COMPONENTS, createStateIdentity } from '../protocol/index.ts';
import {
  buildCatalogSummary,
  buildGenerationSystemPrompt,
  GENERATION_PROMPT_VERSION,
} from '../generation/promptContract.ts';
import {
  OpenAiCompatibleStreamProvider,
  parseOpenAiStreamData,
  ProviderStreamError,
  redactSecrets,
  resolveLiveProviderConfig,
  validateAndRedactBaseUrl,
  DeterministicMockStreamProvider,
} from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { startCompileServer, createCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';

function waitMs(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

describe('Phase 05 Streaming Generation & Transport', () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('derives system prompt dynamically from formal ALLOWED_COMPONENTS (zero catalog drift)', () => {
    const prompt = buildGenerationSystemPrompt();
    const summary = buildCatalogSummary();
    expect(prompt).toContain(GENERATION_PROMPT_VERSION);
    expect(summary.length).toBe(ALLOWED_COMPONENTS.length);
    for (const comp of ALLOWED_COMPONENTS) {
      expect(prompt).toContain(`<${comp}>`);
    }
    expect(prompt).toContain('Do NOT force interactive UI');
    expect(prompt).toContain('example/illustrative data');
  });

  it('validates provider URLs, redacts secrets, and separates DeepSeek reasoning_content from content', () => {
    expect(() => validateAndRedactBaseUrl('http://api.openai.com/v1')).toThrow(ProviderStreamError);
    expect(() => validateAndRedactBaseUrl('https://user:pass@api.openai.com/v1')).toThrow(ProviderStreamError);
    expect(validateAndRedactBaseUrl('http://127.0.0.1:8080/v1').normalized).toBe('http://127.0.0.1:8080/v1');
    expect(redactSecrets('Authorization: Bearer sk-1234567890abcdef')).not.toContain('sk-1234567890abcdef');

    // DeepSeek reasoning_content stays strictly separated from content
    const parsed = parseOpenAiStreamData(JSON.stringify({
      choices: [{ delta: { reasoning_content: 'thinking...', content: 'hello' }, finish_reason: null }],
    }));
    expect(parsed).toEqual([
      { kind: 'reasoning', text: 'thinking...' },
      { kind: 'content', text: 'hello' },
    ]);
    // `[DONE]` is a transport sentinel distinct from an explicit `finish_reason`.
    expect(parseOpenAiStreamData('[DONE]')).toEqual([{ kind: 'done', finishReason: null }]);
    expect(parseOpenAiStreamData(JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
    }))).toEqual([{ kind: 'done', finishReason: 'stop' }]);

    // Unconfigured env returns null (never silently invents a live provider)
    expect(resolveLiveProviderConfig({} as NodeJS.ProcessEnv)).toBeNull();
    const ds = resolveLiveProviderConfig({ DEEPSEEK_API_KEY: 'sk-test-1234567890' } as NodeJS.ProcessEnv);
    expect(ds?.name).toBe('deepseek');
    expect(ds?.model).toBe('deepseek-chat');
  });

  it('consumes a real loopback OpenAI-compatible HTTP SSE server (CJK split, reasoning separation, usage, 429)', async () => {
    let mode: 'ok' | '429' | 'empty' | 'truncated' = 'ok';
    const upstream = http.createServer((req, res) => {
      if (mode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (mode === 'empty') {
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'plan step 1' } }] })}\n\n`);
      // Split a multi-byte UTF-8 Chinese character across two raw TCP chunks!
      const cjkFrame = Buffer.from(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '你好世界' } }] })}\n\n`,
        'utf8',
      );
      const mid = cjkFrame.indexOf(Buffer.from('好', 'utf8')) + 1;
      res.write(cjkFrame.subarray(0, mid));
      setTimeout(() => {
        res.write(cjkFrame.subarray(mid));
        if (mode === 'truncated') {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
      }, 15);
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const port = (upstream.address() as { port: number }).port;
    closers.push(() => new Promise((r) => upstream.close(() => r())));

    const provider = new OpenAiCompatibleStreamProvider({
      apiKey: 'sk-loopback-test-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'test-model',
      name: 'openai-compatible',
      baseUrlRedacted: `http://127.0.0.1:${port}/v1`,
    });

    const events = [];
    for await (const e of provider.streamChat({
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 256,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    })) {
      events.push(e);
    }
    expect(events.filter((e) => e.kind === 'reasoning').map((e) => e.text).join('')).toBe('plan step 1');
    expect(events.filter((e) => e.kind === 'content').map((e) => e.text).join('')).toBe('你好世界');
    expect(events.some((e) => e.kind === 'usage')).toBe(true);

    mode = '429';
    await expect(async () => {
      for await (const _e of provider.streamChat({ messages: [], maxTokens: 64, timeoutMs: 2000, signal: new AbortController().signal })) {
        // noop
      }
    }).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });

    mode = 'empty';
    await expect(async () => {
      for await (const _e of provider.streamChat({ messages: [], maxTokens: 64, timeoutMs: 2000, signal: new AbortController().signal })) {
        // noop
      }
    }).rejects.toMatchObject({ code: 'PROVIDER_EMPTY_RESPONSE' });

    mode = 'truncated';
    await expect(async () => {
      for await (const _e of provider.streamChat({ messages: [], maxTokens: 64, timeoutMs: 2000, signal: new AbortController().signal })) {
        // noop
      }
    }).rejects.toMatchObject({ code: 'PROVIDER_TRUNCATED' });
  });

  it('refuses silent fallback to mock when live API key is missing (returns HTTP 503 PROVIDER_UNCONFIGURED)', async () => {
    const handle = await startCompileServer(0, '127.0.0.1');
    closers.push(() => handle.close());
    const client = new GenerationClient(handle.url);
    const cfg = await client.fetchConfig();
    if (!cfg.liveConfigured) {
      const started = await client.start({
        prompt: 'Make a budget calculator',
        providerMode: 'auto',
      });
      expect(started.ok).toBe(false);
      if (!started.ok) expect(started.errorCode).toBe('PROVIDER_UNCONFIGURED');
    }
  });

  it('reconnects after mid-stream disconnect without re-calling LLM, deduplicates frames, and handles missing delta gaps', async () => {
    const mockProvider = new DeterministicMockStreamProvider();
    const service = new GenerationSessionService({ mockProvider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(async () => {
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const client = new GenerationClient(url);

    // 1. mid_disconnect -> automatic reconnect & resume, provider called STRICTLY ONCE!
    let reconnects = 0;
    let doneStatus = '';
    const callsBefore = mockProvider.callCount;
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-disc' }),
        prompt: 'budget calculator',
        providerMode: 'mock',
        mockScenario: 'dorm_budget',
        mockFault: 'mid_disconnect',
      },
      {
        onReconnect() { reconnects += 1; },
        onDone(s) { doneStatus = s.status; },
      },
    );
    expect(reconnects).toBeGreaterThanOrEqual(1);
    expect(doneStatus).toBe('COMPLETED');
    expect(mockProvider.callCount - callsBefore).toBe(1);

    // 2. duplicate_events -> droppedDuplicates >= 1 and completes cleanly
    let dupDropped = 0;
    let dupDone = false;
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-dup' }),
        prompt: 'budget calculator',
        providerMode: 'mock',
        mockScenario: 'dorm_budget',
        mockFault: 'duplicate_events',
      },
      {
        onDuplicateDropped() { dupDropped += 1; },
        onDone() { dupDone = true; },
      },
    );
    expect(dupDropped).toBeGreaterThanOrEqual(1);
    expect(dupDone).toBe(true);

    // 3. missing_delta -> triggers reconnect replay & completes cleanly
    let gapReconnects = 0;
    let gapDone = false;
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-gap' }),
        prompt: 'budget calculator',
        providerMode: 'mock',
        mockScenario: 'dorm_budget',
        mockFault: 'missing_delta',
      },
      {
        onReconnect() { gapReconnects += 1; },
        onDone() { gapDone = true; },
      },
    );
    expect(gapReconnects).toBeGreaterThanOrEqual(1);
    expect(gapDone).toBe(true);
  }, 15_000);

  it('coalesces high-speed burst tokens, repairs syntax errors within budget, and refuses auto-repair on security rejections', async () => {
    const handle = await startCompileServer(0, '127.0.0.1');
    closers.push(() => handle.close());
    const client = new GenerationClient(handle.url);

    // Burst coalescing: compileCount MUST be strictly less than rawTokenChunks!
    let burstSummary: { metrics: { rawTokenChunks: number; compileCount: number; coalescedChunks: number } } | null = null;
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-burst' }),
        prompt: 'dual calc',
        providerMode: 'mock',
        mockScenario: 'mixed_dual_calc',
        mockFault: 'burst',
        coalesceMs: 40,
      },
      {
        onDone(s) { burstSummary = s; },
      },
    );
    expect(burstSummary).toBeTruthy();
    expect(burstSummary!.metrics.rawTokenChunks).toBeGreaterThan(20);
    expect(burstSummary!.metrics.compileCount).toBeLessThan(burstSummary!.metrics.rawTokenChunks);
    expect(burstSummary!.metrics.coalescedChunks).toBeGreaterThan(0);

    // Bounded repair succeeds in 1 attempt and emits a valid repaired ProgramUpdate
    let repairSeen = 0;
    let repairDone = '';
    let lastProgramCode = '';
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-repair' }),
        prompt: 'broken draft',
        providerMode: 'mock',
        mockFault: 'bad_syntax_then_repair',
        maxRepairAttempts: 1,
      },
      {
        onRepairAttempt() { repairSeen += 1; },
        onProgram(prog) { lastProgramCode = prog.code; },
        onDone(s) { repairDone = s.status; },
      },
    );
    expect(repairSeen).toBe(1);
    expect(repairDone).toBe('COMPLETED');
    expect(lastProgramCode).toContain('Recovered Calculator');

    // Security rejection MUST NOT auto-retry/bypass!
    let secRepairSeen = 0;
    let secErr = '';
    await client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-sec' }),
        prompt: 'evil code',
        providerMode: 'mock',
        mockFault: 'forbidden_code',
        maxRepairAttempts: 2,
      },
      {
        onRepairAttempt() { secRepairSeen += 1; },
        onError(code) { secErr = code; },
      },
    );
    expect(secRepairSeen).toBe(0);
    expect(secErr).toBe('COMPILER_SECURITY_REJECT');
  }, 15_000);

  it('cancels active generation cleanly and preserves terminal immutability', async () => {
    const handle = await startCompileServer(0, '127.0.0.1');
    closers.push(() => handle.close());
    const client = new GenerationClient(handle.url);

    let cancelConfirmed = false;
    let sessionId = '';
    const runPromise = client.runGeneration(
      {
        identity: createStateIdentity({ conversationId: 'p05', messageId: 'm-cancel' }),
        prompt: 'slow explain',
        providerMode: 'mock',
        mockScenario: 'dorm_budget',
        mockFault: 'slow',
      },
      {
        onSession(info) {
          sessionId = info.sessionId;
        },
        onCancelled() {
          cancelConfirmed = true;
        },
      },
    );

    await waitMs(160);
    await client.cancel(sessionId);
    await runPromise;

    expect(cancelConfirmed).toBe(true);
    const dbg = await fetch(`${handle.url}/api/generate/session/${sessionId}`).then((r) => r.json()) as {
      summary: { status: string };
    };
    expect(dbg.summary.status).toBe('CANCELLED');
  });

  it('isolates concurrent generation sessions cleanly', async () => {
    const handle = await startCompileServer(0, '127.0.0.1');
    closers.push(() => handle.close());

    const runOne = async (msgId: string, scenario: string) => {
      const c = new GenerationClient(handle.url);
      let source = '';
      let done = false;
      await c.runGeneration(
        {
          identity: createStateIdentity({ conversationId: 'p05-conc', messageId: msgId }),
          prompt: msgId,
          providerMode: 'mock',
          mockScenario: scenario,
        },
        {
          onSourceChunk(chunk) { source += chunk; },
          onDone() { done = true; },
        },
      );
      return { done, source };
    };

    const [a, b, c] = await Promise.all([
      runOne('c-1', 'dorm_budget'),
      runOne('c-2', 'plain_qa'),
      runOne('c-3', 'compound_interest'),
    ]);
    expect(a.done && b.done && c.done).toBe(true);
    expect(a.source).toContain('Dorm Opening Budget');
    expect(b.source).toContain('Why use incremental compilation');
    expect(c.source).toContain('Compound Interest Explorer');
  });
});
