import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { type ProviderIdentity } from '../generation/sessionProtocol.ts';
import {
  type LlmProviderAdapter,
  type LlmStreamCallInput,
  type ProviderStreamEvent,
} from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';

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

function makeContentChunks(count: number): { header: string; chunks: string[]; expectedFull: string } {
  const header = '## Replay Test\n\n:::js\nconst [qty, setQty] = useState(42);\n:::\n\n<Metric label="Qty" value={String(qty)} />\n\n';
  const chunks: string[] = [];
  for (let i = 1; i <= count; i++) {
    chunks.push(`Segment-${String(i).padStart(3, '0')}: payload-ok. `);
  }
  return { header, chunks, expectedFull: header + chunks.join('') };
}

describe('Phase 05 Real HTTP Replay & SSE Backpressure Integration', () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('reproduces & fixes COMPLETED replay with 230 chunks over real Node HTTP (default limits & retries)', async () => {
    const { header, chunks, expectedFull } = makeContentChunks(230);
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

    const identity = createStateIdentity({ conversationId: 'rp-230', messageId: 'm-230' });
    const started = service.startSession({
      identity,
      prompt: '230 chunk replay test',
      providerMode: 'mock',
      coalesceMs: 50,
    });
    const finished = await waitForTerminal(service, started.sessionId);
    expect(finished.status).toBe('COMPLETED');
    expect(provider.callCount).toBe(1);

    for (const afterSeq of [0, 1, 100, finished.lastTransportSeq]) {
      const client = new GenerationClient(url);
      let source = '';
      let doneCount = 0;
      let errCount = 0;
      let lastErr = '';
      let sawProgramWithQty = false;

      await client.streamSession(
        started.sessionId,
        identity,
        {
          onSourceChunk(chunk) {
            source += chunk;
          },
          onSourceSync(full) {
            source = full;
          },
          onProgram(prog) {
            if (prog.code.includes('qty') && prog.code.includes('42')) sawProgramWithQty = true;
          },
          onDone() {
            doneCount += 1;
          },
          onError(code, msg) {
            errCount += 1;
            lastErr = `${code}: ${msg}`;
          },
        },
        {
          startAfterSeq: afterSeq,
        },
      );

      const post = service.getSummary(started.sessionId)!;
      expect(errCount, `afterSeq=${afterSeq} failed: ${lastErr} (drops=${post.metrics.slowConsumerDrops}, srcLen=${source.length})`).toBe(0);
      expect(doneCount, `afterSeq=${afterSeq} doneCount`).toBe(1);
      expect(post.metrics.slowConsumerDrops, `afterSeq=${afterSeq} slowConsumerDrops`).toBe(0);
      if (afterSeq === 0) {
        expect(source).toBe(expectedFull);
        expect(sawProgramWithQty).toBe(true);
        // Proves real Node HTTP write()===false backpressure actually triggered during replay and drained cleanly!
        expect(post.metrics.backpressurePauses).toBeGreaterThan(0);
      } else if (afterSeq === 1) {
        expect(source).toBe(expectedFull);
      }
      expect(provider.callCount).toBe(1);
    }
  });

  it('handles real HTTP replay across 100, 180, 230, 255, 256, 257, 330 chunks and cache boundaries', async () => {
    const counts = [100, 180, 230, 255, 256, 257, 330];
    for (const count of counts) {
      const { header, chunks, expectedFull } = makeContentChunks(count);
      const provider = new ScriptedProvider(async function* () {
        yield { kind: 'content', text: header };
        for (const c of chunks) yield { kind: 'content', text: c };
        yield { kind: 'done', finishReason: 'stop' };
      });
      const service = new GenerationSessionService({ mockProvider: provider });
      const { server, cleanupAll } = createCompileServer({ generationService: service });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      try {
        const identity = createStateIdentity({ conversationId: `rp-${count}`, messageId: `m-${count}` });
        const started = service.startSession({
          identity,
          prompt: `${count} chunks`,
          providerMode: 'mock',
          coalesceMs: 50,
        });
        const finished = await waitForTerminal(service, started.sessionId);
        expect(finished.status).toBe('COMPLETED');

        const oldest = finished.oldestReplaySeq;
        const mid = Math.floor(finished.lastTransportSeq / 2);
        const seqSet = new Set([
          0,
          1,
          mid,
          Math.max(0, oldest - 2),
          Math.max(0, oldest - 1),
          oldest,
          finished.lastTransportSeq,
        ]);

        for (const afterSeq of seqSet) {
          const client = new GenerationClient(url);
          let source = '';
          let doneCount = 0;
          let errCount = 0;
          let lastErr = '';
          let sawSnapshot = false;

          await client.streamSession(
            started.sessionId,
            identity,
            {
              onSourceChunk(c) { source += c; },
              onSourceSync(full) { source = full; },
              onProgram(_p, meta) { if (meta.resynced) sawSnapshot = true; },
              onDone() { doneCount += 1; },
              onError(code, msg) { errCount += 1; lastErr = `${code}: ${msg}`; },
            },
            { startAfterSeq: afterSeq },
          );

          const post = service.getSummary(started.sessionId)!;
          expect(errCount, `count=${count}, afterSeq=${afterSeq} err=${lastErr}, drops=${post.metrics.slowConsumerDrops}`).toBe(0);
          expect(doneCount, `count=${count}, afterSeq=${afterSeq} doneCount`).toBe(1);
          expect(post.metrics.slowConsumerDrops, `count=${count}, afterSeq=${afterSeq} drops`).toBe(0);
          if (afterSeq === 0) {
            expect(source, `count=${count} full source mismatch`).toBe(expectedFull);
            if (oldest > 1) expect(sawSnapshot, `count=${count} expected snapshot on evicted replay`).toBe(true);
          }
          expect(provider.callCount).toBe(1);
        }
      } finally {
        cleanupAll();
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
  }, 30_000);

  it('coordinates live chunks emitted during backpressured replay with zero duplicates, zero gaps, and exact order', async () => {
    let releaseTail!: () => void;
    const tailGate = new Promise<void>((r) => {
      releaseTail = r;
    });
    const { header, chunks } = makeContentChunks(210);
    const tailChunks = Array.from({ length: 25 }, (_, i) => `LIVE_TAIL_${String(i + 1).padStart(2, '0')} `);

    const provider = new ScriptedProvider(async function* () {
      yield { kind: 'content', text: header };
      for (const c of chunks) yield { kind: 'content', text: c };
      await tailGate;
      for (const tc of tailChunks) {
        yield { kind: 'content', text: tc };
        await waitMs(1);
      }
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({ mockProvider: provider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(async () => {
      releaseTail();
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const identity = createStateIdentity({ conversationId: 'rp-live', messageId: 'm-live' });
    const started = service.startSession({
      identity,
      prompt: 'live overlap replay',
      providerMode: 'mock',
      coalesceMs: 50,
    });

    // Wait until all 210 initial chunks are recorded in replay buffer while session is still STREAMING
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const s = service.getSummary(started.sessionId)!;
      if (s.metrics.rawTokenChunks >= 211) break;
      await waitMs(10);
    }

    const client = new GenerationClient(url);
    let source = '';
    let doneCount = 0;
    let errCount = 0;
    let dupCount = 0;
    let lastErr = '';
    const seenChunkSeqs: number[] = [];

    const streamPromise = client.streamSession(
      started.sessionId,
      identity,
      {
        onSourceChunk(c, _rev, seq) {
          source += c;
          seenChunkSeqs.push(seq);
        },
        onSourceSync(full) {
          source = full;
        },
        onDuplicateDropped() {
          dupCount += 1;
        },
        onDone() {
          doneCount += 1;
        },
        onError(code, msg) {
          errCount += 1;
          lastErr = `${code}: ${msg}`;
        },
      },
      { startAfterSeq: 0 },
    );

    // Immediately release live tail so live chunks arrive WHILE replay is actively draining!
    releaseTail();
    await streamPromise;

    const finalSummary = service.getSummary(started.sessionId)!;
    expect(errCount, `err=${lastErr}`).toBe(0);
    expect(doneCount).toBe(1);
    expect(dupCount).toBe(0);
    expect(finalSummary.metrics.slowConsumerDrops).toBe(0);
    // Strict monotonicity of received transportSeq
    for (let i = 1; i < seenChunkSeqs.length; i++) {
      expect(seenChunkSeqs[i]).toBeGreaterThan(seenChunkSeqs[i - 1]);
    }
    expect(source).toBe(header + chunks.join('') + tailChunks.join(''));
    expect(provider.callCount).toBe(1);
  });

  it('isolates a paused real HTTP socket from a healthy GenerationClient concurrently receiving 230+ chunks', async () => {
    let releaseStream!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStream = r;
    });
    const { header, chunks } = makeContentChunks(220);
    const provider = new ScriptedProvider(async function* () {
      await gate;
      yield { kind: 'content', text: header };
      for (const c of chunks) {
        yield { kind: 'content', text: c };
      }
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({ mockProvider: provider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    closers.push(async () => {
      releaseStream();
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const identity = createStateIdentity({ conversationId: 'rp-conc', messageId: 'm-conc' });
    const started = service.startSession({
      identity,
      prompt: 'concurrent slow + healthy',
      providerMode: 'mock',
      coalesceMs: 0,
    });

    // Open a real raw HTTP client that immediately pauses reading (simulates stalled browser/network)
    const pausedHolder: { req?: http.ClientRequest; res?: http.IncomingMessage } = {};
    const pausedConnected = new Promise<void>((resolve) => {
      pausedHolder.req = http.get(
        { host: '127.0.0.1', port, path: `/api/generate/stream/${started.sessionId}?afterSeq=0` },
        (res) => {
          pausedHolder.res = res;
          res.pause(); // STOP READING!
          resolve();
        },
      );
      pausedHolder.req.on('error', () => {});
    });
    await pausedConnected;

    const healthyClient = new GenerationClient(url);
    let source = '';
    let doneCount = 0;
    let errCount = 0;
    const healthyPromise = healthyClient.streamSession(
      started.sessionId,
      identity,
      {
        onSourceChunk(c) { source += c; },
        onSourceSync(full) { source = full; },
        onDone() { doneCount += 1; },
        onError() { errCount += 1; },
      },
      { startAfterSeq: 0 },
    );

    await waitMs(30);
    releaseStream();
    await healthyPromise;

    const summary = service.getSummary(started.sessionId)!;
    expect(summary.status).toBe('COMPLETED');
    expect(errCount).toBe(0);
    expect(doneCount).toBe(1);
    expect(source).toBe(header + chunks.join(''));
    expect(provider.callCount).toBe(1);
    // Clean up stalled socket
    pausedHolder.res?.destroy();
    pausedHolder.req?.destroy();
  });
});
