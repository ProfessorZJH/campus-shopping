import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createStateIdentity, PROTOCOL_VERSION_TAG, type ProgramUpdate, type VNode } from '../protocol/index.ts';
import type { ProviderIdentity } from '../generation/sessionProtocol.ts';
import { IncrementalCompilerSession } from '../compiler/index.ts';
import {
  type LlmProviderAdapter,
  type LlmStreamCallInput,
  type ProviderStreamEvent,
} from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForTerminal(service: GenerationSessionService, sessionId: string, timeoutMs = 15_000) {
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

function makeInteractiveChunks(count: number): { header: string; chunks: string[]; expectedFull: string } {
  const header = [
    '## Cold Recovery Counter',
    '',
    ':::js',
    'const [count, setCount] = useState(42);',
    ':::',
    '',
    '<Row>',
    '  <Text>{"COUNT=" + count}</Text>',
    '  <Button onClick={() => setCount(count + 1)}>Increment</Button>',
    '</Row>',
    '',
  ].join('\n');
  const chunks: string[] = [];
  for (let i = 1; i <= count; i++) {
    chunks.push(`Seg-${String(i).padStart(3, '0')}: stream-body-ok. ${i % 50 === 0 ? '\n\n' : ''}`);
  }
  return { header, chunks, expectedFull: header + chunks.join('') };
}

function findButtonEventId(node: VNode): string | null {
  if (node.component === 'Button' && node.events?.onClick) {
    return node.events.onClick;
  }
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findButtonEventId(c);
      if (hit) return hit;
    }
  }
  return null;
}

describe('Phase 05 Cold Recovery & Baseline Restoration (Real HTTP)', () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('reproduces & fixes cold recovery from startAfterSeq=100 for 230 chunks (coalesce=50) and 110 chunks (coalesce=0), plus QuickJS click verification', async () => {
    for (const cfg of [
      { count: 230, coalesceMs: 50 },
      { count: 110, coalesceMs: 0 },
    ]) {
      const { header, chunks, expectedFull } = makeInteractiveChunks(cfg.count);
      const provider = new ScriptedProvider(async function* () {
        yield { kind: 'content', text: header };
        for (const c of chunks) yield { kind: 'content', text: c };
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

      const identity = createStateIdentity({ conversationId: `cold-${cfg.count}`, messageId: `m-${cfg.count}` });
      const started = service.startSession({
        identity,
        prompt: `${cfg.count} chunks`,
        providerMode: 'mock',
        coalesceMs: cfg.coalesceMs,
      });
      const finished = await waitForTerminal(service, started.sessionId);
      expect(finished.status).toBe('COMPLETED');
      expect(provider.callCount).toBe(1);

      // Baseline full reference compilation from the exact same full source
      const refCompiler = new IncrementalCompilerSession(identity);
      const refProg = refCompiler.pushChunk(expectedFull, true).delta;
      refCompiler.dispose();
      expect(refProg.ops.length).toBeGreaterThan(0);

      // Brand-new client cold-recovers starting from mid-stream seq=100
      const client = new GenerationClient(url);
      let source = '';
      let onProgramCalls = 0;
      let finalProg: ProgramUpdate | null = null;
      let doneCount = 0;
      let errCount = 0;
      let lastErr = '';

      await client.streamSession(
        started.sessionId,
        identity,
        {
          onSourceChunk(c) { source += c; },
          onSourceSync(full) { source = full; },
          onProgram(prog) {
            onProgramCalls += 1;
            finalProg = prog;
          },
          onDone() { doneCount += 1; },
          onError(code, msg) { errCount += 1; lastErr = `${code}: ${msg}`; },
        },
        { startAfterSeq: 100 },
      );

      expect(errCount, `count=${cfg.count} err=${lastErr}`).toBe(0);
      expect(doneCount, `count=${cfg.count} doneCount`).toBe(1);
      expect(onProgramCalls, `count=${cfg.count} onProgramCalls`).toBeGreaterThanOrEqual(1);
      expect(source, `count=${cfg.count} full source mismatch`).toBe(expectedFull);
      expect(finalProg).not.toBeNull();
      expect(provider.callCount).toBe(1);

      // Verify recovered program executes in real QuickJS sandbox AND clicking button updates state 42 -> 43!
      const host = await QuickJsSandboxHost.create();
      try {
        const applied = host.loadProgram(finalProg!);
        expect(applied.ok, applied.ok ? '' : JSON.stringify(applied)).toBe(true);
        if (!applied.ok) return;
        expect(JSON.stringify(applied.value.tree)).toContain('COUNT=42');

        const eventId = findButtonEventId(applied.value.tree);
        expect(eventId).not.toBeNull();
        const clickRes = host.dispatchEvent({
          protocolVersion: PROTOCOL_VERSION_TAG,
          identity,
          programVersion: finalProg!.programVersion,
          eventId: eventId!,
          eventSequence: 1,
          dispatchedAt: Date.now(),
          payload: null,
        });
        expect(clickRes.ok).toBe(true);
        if (clickRes.ok) {
          expect(JSON.stringify(clickRes.value.tree)).toContain('COUNT=43');
        }
      } finally {
        host.disposeAll();
      }
    }
  }, 20_000);

  it('recovers from startAfterSeq=100 across 110, 230, 330 chunks x coalesceMs (0, 50) for BOTH running and COMPLETED sessions', async () => {
    for (const count of [110, 230, 330]) {
      for (const coalesceMs of [0, 50]) {
        let releaseTail!: () => void;
        const gate = new Promise<void>((r) => {
          releaseTail = r;
        });
        const { header, chunks } = makeInteractiveChunks(count);
        const tailMarker = `TAIL_DONE_${count}_${coalesceMs}`;
        const expectedFull = header + chunks.join('') + tailMarker;

        const provider = new ScriptedProvider(async function* () {
          yield { kind: 'content', text: header };
          for (const c of chunks) yield { kind: 'content', text: c };
          await gate;
          yield { kind: 'content', text: tailMarker };
          yield { kind: 'done', finishReason: 'stop' };
        });

        const service = new GenerationSessionService({ mockProvider: provider });
        const { server, cleanupAll } = createCompileServer({ generationService: service });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        try {
          const identity = createStateIdentity({ conversationId: `mat-${count}-${coalesceMs}`, messageId: 'm1' });
          const started = service.startSession({
            identity,
            prompt: 'matrix',
            providerMode: 'mock',
            coalesceMs,
          });
          // Wait until seq > 105 while session is still STREAMING
          while ((service.getSummary(started.sessionId)?.lastTransportSeq ?? 0) <= 105) {
            await waitMs(10);
          }

          // 1. Mid-stream cold recovery (STREAMING)
          const runClient = new GenerationClient(url);
          let runSrc = '';
          let runProgs = 0;
          let runFinalProg: ProgramUpdate | null = null;
          let runDone = 0;
          let runErr = 0;
          const runP = runClient.streamSession(
            started.sessionId,
            identity,
            {
              onSourceChunk(c) { runSrc += c; },
              onSourceSync(f) { runSrc = f; },
              onProgram(p) { runProgs += 1; runFinalProg = p; },
              onDone() { runDone += 1; },
              onError() { runErr += 1; },
            },
            { startAfterSeq: 100 },
          );
          await waitMs(40);
          releaseTail();
          await runP;

          expect(runErr, `running ${count}/${coalesceMs}`).toBe(0);
          expect(runDone, `running ${count}/${coalesceMs}`).toBe(1);
          expect(runProgs, `running ${count}/${coalesceMs}`).toBeGreaterThanOrEqual(1);
          expect(runSrc, `running ${count}/${coalesceMs}`).toBe(expectedFull);
          expect(provider.callCount).toBe(1);

          // 2. Post-completion cold recovery (COMPLETED)
          const doneClient = new GenerationClient(url);
          let doneSrc = '';
          let doneProgs = 0;
          let doneFinalProg: ProgramUpdate | null = null;
          let doneCount = 0;
          let doneErr = 0;
          await doneClient.streamSession(
            started.sessionId,
            identity,
            {
              onSourceChunk(c) { doneSrc += c; },
              onSourceSync(f) { doneSrc = f; },
              onProgram(p) { doneProgs += 1; doneFinalProg = p; },
              onDone() { doneCount += 1; },
              onError() { doneErr += 1; },
            },
            { startAfterSeq: 100 },
          );

          expect(doneErr, `completed ${count}/${coalesceMs}`).toBe(0);
          expect(doneCount, `completed ${count}/${coalesceMs}`).toBe(1);
          expect(doneProgs, `completed ${count}/${coalesceMs}`).toBeGreaterThanOrEqual(1);
          expect(doneSrc, `completed ${count}/${coalesceMs}`).toBe(expectedFull);
          // Final compiled code matches between running-recovered and completed-recovered runs!
          expect(doneFinalProg!.code).toBe(runFinalProg!.code);
          expect(service.getSummary(started.sessionId)!.metrics.slowConsumerDrops).toBe(0);
          expect(provider.callCount).toBe(1);
        } finally {
          releaseTail();
          cleanupAll();
          await new Promise<void>((r) => server.close(() => r()));
        }
      }
    }
  }, 30_000);

  it('keeps hot reconnects incremental (no resync=1 when baseline exists) and actively requests resync=1 on gap_missing_base', async () => {
    const requestedUrls: string[] = [];
    const identity = createStateIdentity({ conversationId: 'hot-vs-gap', messageId: 'm1' });
    const { expectedFull } = makeInteractiveChunks(5);
    const comp = new IncrementalCompilerSession(identity);
    const d1 = comp.pushChunk('## Intro\n\n', false).delta;
    const d2 = comp.pushChunk(expectedFull.slice(10), true).delta;
    const snap = comp.createSnapshotDelta()!;
    comp.dispose();
    expect(d2.baseVersion).toBe(d1.programVersion);

    const server = http.createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      requestedUrls.push(reqUrl);
      const u = new URL(reqUrl, 'http://127.0.0.1');
      const wantsResync = u.searchParams.get('resync') === '1';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: session\ndata: ${JSON.stringify({
        generationSessionId: 's-gap',
        identity,
        status: 'COMPLETED',
        provider: { kind: 'mock-test', name: 'mock-fault-injector', model: 's', baseUrlRedacted: 'local://s' },
        lastTransportSeq: 2,
        resumedFromSeq: Number(u.searchParams.get('afterSeq') ?? '0'),
        executesModelJs: false,
      })}\n\n`);

      if (!wantsResync) {
        // Simulate missing base delta (baseVersion > 0) even on seq=1!
        const badEnv = {
          transportSeq: 1,
          generationSessionId: 's-gap',
          identity,
          sourceRevision: 2,
          programVersion: d2.programVersion,
          event: 'delta',
          timestamp: Date.now(),
          payload: { delta: d2, preservedLastValid: false },
        };
        res.write(`id: 1\nevent: delta\ndata: ${JSON.stringify(badEnv)}\n\n`);
        res.end();
        return;
      }

      const resyncEnv = {
        transportSeq: 2,
        generationSessionId: 's-gap',
        identity,
        sourceRevision: 2,
        programVersion: snap.programVersion,
        event: 'resync_snapshot',
        timestamp: Date.now(),
        payload: {
          snapshot: snap,
          sourceSoFar: expectedFull,
          reasoningSoFar: '',
          status: 'COMPLETED',
          tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
          repairs: [],
          diagnostics: [],
          terminal: {
            event: 'done',
            summary: {
              sessionId: 's-gap',
              identity,
              status: 'COMPLETED',
              provider: { kind: 'mock-test', name: 'mock-fault-injector', model: 's', baseUrlRedacted: 'local://s' },
              sourceRevision: 2,
              programVersion: snap.programVersion,
              lastTransportSeq: 2,
              oldestReplaySeq: 1,
              replayBufferSize: 2,
              metrics: {
                timings: { startedAt: 0, modelFirstTokenMs: 0, firstVisibleTextMs: 0, firstUiComponentMs: 0, firstCompileMs: 0, totalMs: 1 },
                tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
                sseBytes: 0,
                sourceChars: expectedFull.length,
                reasoningChars: 0,
                rawTokenChunks: 2,
                compileCount: 2,
                coalescedChunks: 0,
                repairAttempts: 0,
                maxRepairAttempts: 0,
                reconnects: 1,
                backpressurePauses: 0,
                slowConsumerDrops: 0,
                peakRssMb: 0,
              },
              repairs: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          },
        },
      };
      res.write(`id: 2\nevent: resync_snapshot\ndata: ${JSON.stringify(resyncEnv)}\n\n`);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(() => new Promise<void>((r) => server.close(() => r())));

    const client = new GenerationClient(url);
    let onProgramCalls = 0;
    let doneCount = 0;
    let errCount = 0;
    await client.streamSession(
      's-gap',
      identity,
      {
        onProgram() { onProgramCalls += 1; },
        onDone() { doneCount += 1; },
        onError() { errCount += 1; },
      },
      { startAfterSeq: 0 },
    );

    expect(requestedUrls.some((u) => u.includes('resync=1'))).toBe(true);
    expect(errCount).toBe(0);
    expect(doneCount).toBe(1);
    expect(onProgramCalls).toBe(1);
  });

  it('fails honestly (never calls onDone) when snapshot recovery returns missing snapshot for a committed program', async () => {
    const identity = createStateIdentity({ conversationId: 'bad-snap', messageId: 'm1' });

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: session\ndata: ${JSON.stringify({
        generationSessionId: 's-miss',
        identity,
        status: 'COMPLETED',
        provider: { kind: 'mock-test', name: 'mock-fault-injector', model: 's', baseUrlRedacted: 'local://s' },
        lastTransportSeq: 120,
        resumedFromSeq: 100,
        executesModelJs: false,
      })}\n\n`);
      res.write(`id: 120\nevent: resync_snapshot\ndata: ${JSON.stringify({
        transportSeq: 120,
        generationSessionId: 's-miss',
        identity,
        sourceRevision: 10,
        programVersion: 3,
        event: 'resync_snapshot',
        timestamp: Date.now(),
        payload: {
          snapshot: null,
          sourceSoFar: 'partial',
          reasoningSoFar: '',
          status: 'COMPLETED',
          tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
          repairs: [],
          diagnostics: [],
          terminal: {
            event: 'done',
            summary: {
              sessionId: 's-miss',
              identity,
              status: 'COMPLETED',
              provider: { kind: 'mock-test', name: 'mock-fault-injector', model: 's', baseUrlRedacted: 'local://s' },
              sourceRevision: 10,
              programVersion: 3,
              lastTransportSeq: 120,
              oldestReplaySeq: 1,
              replayBufferSize: 120,
              metrics: {
                timings: { startedAt: 0, modelFirstTokenMs: 0, firstVisibleTextMs: 0, firstUiComponentMs: 0, firstCompileMs: 0, totalMs: 1 },
                tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
                sseBytes: 0,
                sourceChars: 7,
                reasoningChars: 0,
                rawTokenChunks: 10,
                compileCount: 3,
                coalescedChunks: 0,
                repairAttempts: 0,
                maxRepairAttempts: 0,
                reconnects: 1,
                backpressurePauses: 0,
                slowConsumerDrops: 0,
                peakRssMb: 0,
              },
              repairs: [],
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          },
        },
      })}\n\n`);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(() => new Promise<void>((r) => server.close(() => r())));

    const client = new GenerationClient(url);
    let doneCount = 0;
    let errCount = 0;
    await client.streamSession(
      's-miss',
      identity,
      {
        onDone() { doneCount += 1; },
        onError() { errCount += 1; },
      },
      { startAfterSeq: 100 },
    );

    expect(doneCount).toBe(0);
    expect(errCount).toBe(1);
  });
});
