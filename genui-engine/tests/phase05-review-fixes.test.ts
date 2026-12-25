import { EventEmitter } from 'node:events';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import {
  OpenAiCompatibleStreamProvider,
  type LlmProviderAdapter,
  type LlmStreamCallInput,
  type ProviderStreamEvent,
} from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';
import type { ProviderIdentity } from '../generation/sessionProtocol.ts';

function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForTerminal(service: GenerationSessionService, sessionId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = service.getSummary(sessionId);
    if (s && ['COMPLETED', 'CANCELLED', 'FAILED'].includes(s.status)) return s;
    await waitMs(15);
  }
  throw new Error(`Session ${sessionId} did not reach terminal state within ${timeoutMs}ms`);
}

class ScriptedProvider implements LlmProviderAdapter {
  readonly identity: ProviderIdentity = {
    kind: 'mock-test',
    name: 'mock-fault-injector',
    model: 'scripted/1.0',
    baseUrlRedacted: 'local://scripted',
    degradedReason: 'MOCK_TEST_PROVIDER_EXPLICITLY_SELECTED',
  };
  callCount = 0;
  private readonly script: (input: LlmStreamCallInput) => AsyncIterable<ProviderStreamEvent>;

  constructor(script: (input: LlmStreamCallInput) => AsyncIterable<ProviderStreamEvent>) {
    this.script = script;
  }

  streamChat(input: LlmStreamCallInput): AsyncIterable<ProviderStreamEvent> {
    this.callCount += 1;
    return this.script(input);
  }
}

class FakeSseResponse extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  statusCode = 0;
  headers: Record<string, string> = {};
  written: string[] = [];
  private pauseWrites: boolean;

  constructor(pauseWrites = false) {
    super();
    this.pauseWrites = pauseWrites;
  }

  writeHead(status: number, headers: Record<string, string>) {
    this.statusCode = status;
    this.headers = headers;
  }

  write(chunk: string): boolean {
    if (this.writableEnded || this.destroyed) return false;
    this.written.push(chunk);
    return !this.pauseWrites;
  }

  releaseDrain() {
    this.pauseWrites = false;
    this.emit('drain');
  }

  end() {
    this.writableEnded = true;
    this.emit('close');
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

describe('Phase 05 Review Fixes (TDD Reproduction Suite)', () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('P1-1: classifies abrupt upstream EOF (partial content, no finish_reason, no [DONE]) as FAILED, not COMPLETED', async () => {
    let scenario: 'abrupt_eof' | 'finish_only' | 'done_only' | 'finish_and_done' | 'length_and_done' = 'abrupt_eof';
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '## Partial\n\nHello ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }] })}\n\n`);
      if (scenario === 'abrupt_eof') {
        res.end();
        return;
      }
      if (scenario === 'finish_only') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end();
        return;
      }
      if (scenario === 'done_only') {
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (scenario === 'finish_and_done') {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const port = (upstream.address() as { port: number }).port;
    closers.push(() => new Promise<void>((r) => upstream.close(() => r())));

    const makeProvider = () =>
      new OpenAiCompatibleStreamProvider({
        apiKey: 'sk-test-loopback',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'loopback-test',
        name: 'openai-compatible',
        baseUrlRedacted: `http://127.0.0.1:${port}/v1`,
      });

    // 1. Abrupt EOF -> MUST fail session as PROVIDER_NETWORK_ERROR (NEVER COMPLETED!)
    scenario = 'abrupt_eof';
    const service = new GenerationSessionService({ liveProvider: makeProvider() });
    closers.push(() => service.disposeAll());
    const sAbrupt = service.startSession({
      identity: createStateIdentity({ conversationId: 'p1', messageId: 'abrupt-1' }),
      prompt: 'test abrupt eof',
      providerMode: 'live',
    });
    const abruptFinal = await waitForTerminal(service, sAbrupt.sessionId);
    expect(abruptFinal.status).toBe('FAILED');
    expect(abruptFinal.errorCode).toBe('PROVIDER_NETWORK_ERROR');

    // 2. finish_reason: "stop" without [DONE] -> COMPLETED
    scenario = 'finish_only';
    const sFinish = service.startSession({
      identity: createStateIdentity({ conversationId: 'p1', messageId: 'finish-only' }),
      prompt: 'test finish only',
      providerMode: 'live',
    });
    expect((await waitForTerminal(service, sFinish.sessionId)).status).toBe('COMPLETED');

    // 3. [DONE] without finish_reason -> COMPLETED
    scenario = 'done_only';
    const sDone = service.startSession({
      identity: createStateIdentity({ conversationId: 'p1', messageId: 'done-only' }),
      prompt: 'test done only',
      providerMode: 'live',
    });
    expect((await waitForTerminal(service, sDone.sessionId)).status).toBe('COMPLETED');

    // 4. finish_reason: "stop" + [DONE] -> COMPLETED
    scenario = 'finish_and_done';
    const sBoth = service.startSession({
      identity: createStateIdentity({ conversationId: 'p1', messageId: 'both' }),
      prompt: 'test both',
      providerMode: 'live',
    });
    expect((await waitForTerminal(service, sBoth.sessionId)).status).toBe('COMPLETED');

    // 5. finish_reason: "length" + [DONE] -> FAILED PROVIDER_TRUNCATED
    scenario = 'length_and_done';
    const sLen = service.startSession({
      identity: createStateIdentity({ conversationId: 'p1', messageId: 'len' }),
      prompt: 'test truncated',
      providerMode: 'live',
    });
    const lenFinal = await waitForTerminal(service, sLen.sessionId);
    expect(lenFinal.status).toBe('FAILED');
    expect(lenFinal.errorCode).toBe('PROVIDER_TRUNCATED');
  });

  it('P1-2: recovers COMPLETED sessions exceeding replay buffer (330 chunks) for afterSeq=0, afterSeq=1, and afterSeq=lastSeq', async () => {
    const provider = new ScriptedProvider(async function* () {
      yield { kind: 'content', text: '## Long Stream\n\n:::js\nconst [n, setN] = useState(1);\n:::\n\n<Metric label="N" value={String(n)} />\n\n' };
      for (let i = 1; i <= 330; i++) {
        yield { kind: 'content', text: `Chunk #${i}. ` };
      }
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({ mockProvider: provider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(async () => {
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const identity = createStateIdentity({ conversationId: 'p1-replay', messageId: 'm-330' });
    const started = service.startSession({
      identity,
      prompt: '330 chunk long answer',
      providerMode: 'mock',
      coalesceMs: 0,
    });
    const finished = await waitForTerminal(service, started.sessionId);
    expect(finished.status).toBe('COMPLETED');
    expect(finished.oldestReplaySeq).toBeGreaterThan(2);
    expect(provider.callCount).toBe(1);

    // Re-subscribe at afterSeq=0, afterSeq=1, and afterSeq=lastTransportSeq!
    for (const afterSeq of [0, 1, finished.lastTransportSeq]) {
      const client = new GenerationClient(url);
      let doneCount = 0;
      let errCount = 0;
      let lastErr = '';
      let resyncedProgCode = '';

      await client.streamSession(
        started.sessionId,
        identity,
        {
          onProgram(prog, meta) {
            if (meta.resynced) resyncedProgCode = prog.code;
          },
          onDone() {
            doneCount += 1;
          },
          onError(code, msg) {
            errCount += 1;
            lastErr = `${code}: ${msg}`;
          },
        },
        { startAfterSeq: afterSeq, maxReconnects: 2, reconnectBaseDelayMs: 20 },
      );

      expect(errCount, `afterSeq=${afterSeq} errored: ${lastErr}`).toBe(0);
      expect(doneCount, `afterSeq=${afterSeq} doneCount`).toBe(1);
      if (afterSeq < finished.oldestReplaySeq - 1) {
        expect(resyncedProgCode, `afterSeq=${afterSeq} should receive snapshot`).toContain('Long Stream');
      }
      expect(provider.callCount).toBe(1); // NEVER re-calls LLM!
    }
  });

  it('P1-2b: recovers running session after replay eviction and terminal FAILED/CANCELLED sessions (including no-snapshot)', async () => {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((r) => {
      releaseTail = r;
    });

    const runningProvider = new ScriptedProvider(async function* () {
      yield { kind: 'content', text: '## Live Running\n\n' };
      for (let i = 1; i <= 300; i++) {
        yield { kind: 'content', text: `Part ${i} ` };
      }
      await tailGate;
      yield { kind: 'content', text: 'TAIL_FINAL_MARKER' };
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({ mockProvider: runningProvider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(async () => {
      releaseTail();
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    // 1. Running session evicted past replay floor
    const runId = createStateIdentity({ conversationId: 'p1-run', messageId: 'm-run' });
    const sRun = service.startSession({ identity: runId, prompt: 'live', providerMode: 'mock', coalesceMs: 0 });
    while ((service.getSummary(sRun.sessionId)?.oldestReplaySeq ?? 0) <= 5) {
      await waitMs(15);
    }

    const runClient = new GenerationClient(url);
    let sawResync = false;
    let sawTail = false;
    let runDone = 0;
    let runErr = 0;
    const runPromise = runClient.streamSession(
      sRun.sessionId,
      runId,
      {
        onProgram(_p, meta) {
          if (meta.resynced) sawResync = true;
        },
        onSourceChunk(chunk) {
          if (chunk.includes('TAIL_FINAL_MARKER')) sawTail = true;
        },
        onDone() {
          runDone += 1;
        },
        onError() {
          runErr += 1;
        },
      },
      { startAfterSeq: 0, maxReconnects: 2, reconnectBaseDelayMs: 20 },
    );
    await waitMs(50);
    releaseTail();
    await runPromise;

    expect(sawResync).toBe(true);
    expect(sawTail).toBe(true);
    expect(runDone).toBe(1);
    expect(runErr).toBe(0);
    expect(runningProvider.callCount).toBe(1);

    // 2. FAILED session with NO valid snapshot (empty upstream)
    const emptyProvider = new ScriptedProvider(async function* () {
      yield { kind: 'done', finishReason: 'stop' };
      throw new Error('empty');
    });
    const failService = new GenerationSessionService({ mockProvider: emptyProvider });
    const failSrv = createCompileServer({ generationService: failService });
    await new Promise<void>((r) => failSrv.server.listen(0, '127.0.0.1', r));
    const failUrl = `http://127.0.0.1:${(failSrv.server.address() as { port: number }).port}`;
    closers.push(async () => {
      failSrv.cleanupAll();
      await new Promise<void>((r) => failSrv.server.close(() => r()));
    });

    const failId = createStateIdentity({ conversationId: 'p1-fail', messageId: 'm-fail' });
    const sFail = failService.startSession({ identity: failId, prompt: 'fail', providerMode: 'mock' });
    await waitForTerminal(failService, sFail.sessionId);

    const failClient = new GenerationClient(failUrl);
    let failErrCount = 0;
    await failClient.streamSession(
      sFail.sessionId,
      failId,
      {
        onError() { failErrCount += 1; },
      },
      { startAfterSeq: 0, maxReconnects: 2, reconnectBaseDelayMs: 20 },
    );
    expect(failErrCount).toBe(1);

    // 3. CANCELLED session
    const cancelId = createStateIdentity({ conversationId: 'p1-cancel', messageId: 'm-cancel' });
    const sCancel = service.startSession({ identity: cancelId, prompt: 'cancel', providerMode: 'mock' });
    service.cancelSession(sCancel.sessionId);
    const cancelClient = new GenerationClient(url);
    let cancelCount = 0;
    await cancelClient.streamSession(
      sCancel.sessionId,
      cancelId,
      {
        onCancelled() { cancelCount += 1; },
      },
      { startAfterSeq: 0, maxReconnects: 2, reconnectBaseDelayMs: 20 },
    );
    expect(cancelCount).toBe(1);
  });

  it('P2: applies SSE backpressure on write()===false, isolates slow consumers, and lets healthy subscribers finish', async () => {
    let releaseStream!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStream = r;
    });
    const provider = new ScriptedProvider(async function* () {
      await gate;
      for (let i = 1; i <= 40; i++) {
        yield { kind: 'content', text: `Backpressure chunk ${i} — ${'X'.repeat(64)}\n` };
      }
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({
      mockProvider: provider,
      maxSubscriberPendingBytes: 1024,
      maxSubscriberPendingEvents: 4,
    });
    closers.push(() => service.disposeAll());

    const id = createStateIdentity({ conversationId: 'p2-bp', messageId: 'm-bp' });
    const started = service.startSession({
      identity: id,
      prompt: 'backpressure test',
      providerMode: 'mock',
      coalesceMs: 0,
    });

    const slowRes = new FakeSseResponse(true);
    const fastRes = new FakeSseResponse(false);

    expect(service.attachSubscriber(started.sessionId, slowRes as unknown as http.ServerResponse, 0)).toBe(true);
    expect(service.attachSubscriber(started.sessionId, fastRes as unknown as http.ServerResponse, 0)).toBe(true);

    releaseStream();
    const finalSummary = await waitForTerminal(service, started.sessionId);
    expect(finalSummary.status).toBe('COMPLETED');
    // Fast subscriber MUST receive terminal done frame cleanly without interruption!
    expect(fastRes.written.some((chunk) => chunk.includes('event: done'))).toBe(true);
    expect(fastRes.destroyed).toBe(false);
    // Slow subscriber MUST have been paused & safely dropped when exceeding pending cap!
    expect(slowRes.destroyed).toBe(true);
    expect(finalSummary.metrics.backpressurePauses).toBeGreaterThanOrEqual(1);
    expect(finalSummary.metrics.slowConsumerDrops).toBeGreaterThanOrEqual(1);

    // Slow subscriber can still recover afterwards via resync_snapshot!
    const recoveredRes = new FakeSseResponse(false);
    expect(service.attachSubscriber(started.sessionId, recoveredRes as unknown as http.ServerResponse, 0)).toBe(true);
    expect(recoveredRes.written.some((chunk) => chunk.includes('event: done') || chunk.includes('event: resync_snapshot'))).toBe(true);
  });

  it('P2b: buffers and flushes SSE frames completely in order on drain when below pending cap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const provider = new ScriptedProvider(async function* () {
      await gate;
      yield { kind: 'content', text: 'DrainPart1 ' };
      yield { kind: 'content', text: 'DrainPart2' };
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({
      mockProvider: provider,
      maxSubscriberPendingBytes: 256 * 1024,
      maxSubscriberPendingEvents: 128,
    });
    closers.push(() => service.disposeAll());

    const id = createStateIdentity({ conversationId: 'p2-drain', messageId: 'm-drain' });
    const started = service.startSession({
      identity: id,
      prompt: 'drain test',
      providerMode: 'mock',
      coalesceMs: 0,
    });
    const pausedRes = new FakeSseResponse(true);
    service.attachSubscriber(started.sessionId, pausedRes as unknown as http.ServerResponse, 0);

    release();
    await waitForTerminal(service, started.sessionId);
    expect(pausedRes.destroyed).toBe(false);
    expect(pausedRes.writableEnded).toBe(false); // waiting for drain before end()!

    pausedRes.releaseDrain();
    const joined = pausedRes.written.join('');
    expect(joined).toContain('DrainPart1');
    expect(joined).toContain('DrainPart2');
    expect(joined).toContain('event: done');
    expect(pausedRes.writableEnded).toBe(true);
  });
});
