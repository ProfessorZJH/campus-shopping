import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { startCompileServer, type CompileServerHandle } from '../server/index.ts';
import { StreamCompileClient } from '../server/client.ts';
import { PHASE02_STREAMING_EXAMPLES } from '../examples/streaming.ts';

describe('Phase 02 Server-side SSE Compile Service', () => {
  let srv: CompileServerHandle;

  beforeAll(async () => {
    srv = await startCompileServer(0, '127.0.0.1');
  });

  afterAll(async () => {
    await srv.close();
  });

  it('reports healthy non-executing server status', async () => {
    const res = await fetch(`${srv.url}/api/health`);
    expect(res.ok).toBe(true);
    const data = (await res.json()) as { ok: boolean; executesModelJs: boolean; activeSessions: number };
    expect(data.ok).toBe(true);
    expect(data.executesModelJs).toBe(false);
    expect(data.activeSessions).toBe(0);
  });

  it('streams BlockDeltaUpdate over SSE with mid-stream barrier pause & release', async () => {
    const ex = PHASE02_STREAMING_EXAMPLES[0]; // Bake sale
    const client = new StreamCompileClient(srv.url);
    const identity = createStateIdentity({ conversationId: 'srv-test', messageId: 'm-barrier', stateNamespace: 'ns-1' });
    let sawBarrier = false;
    let sawDone = false;
    let finalCode = '';

    await client.streamCompile(
      {
        identity,
        source: ex.source,
        chunkMode: 'model',
        charsPerChunk: 40,
        delayMs: 2,
        transport: 'delta',
        barrierMarker: ex.barrierAfterMarker,
      },
      {
        onProgram(prog) {
          finalCode = prog.code;
        },
        onBarrier(sid) {
          sawBarrier = true;
          expect(finalCode).toContain('Sell a cookie');
          expect(finalCode).not.toContain('Live Revenue Projection');
          void client.releaseBarrier(sid);
        },
        onDone() {
          sawDone = true;
        },
      },
    );

    expect(sawBarrier).toBe(true);
    expect(sawDone).toBe(true);
    expect(finalCode).toContain('Live Revenue Projection');
    expect(srv.getStats().activeSessions).toBe(0);
  });

  it('cancels active stream and releases server session cleanly', async () => {
    const client = new StreamCompileClient(srv.url);
    const identity = createStateIdentity({ conversationId: 'srv-test', messageId: 'm-cancel', stateNamespace: 'ns-1' });
    let cancelled = false;

    await client.streamCompile(
      {
        identity,
        source: PHASE02_STREAMING_EXAMPLES[2].source,
        chunkMode: 'model',
        charsPerChunk: 10,
        delayMs: 20,
        transport: 'delta',
      },
      {
        onSession(info) {
          setTimeout(() => {
            void client.cancel(info.sessionId);
          }, 30);
        },
        onCancelled() {
          cancelled = true;
        },
      },
    );

    expect(cancelled).toBe(true);
    // Allow close event cleanup tick
    await new Promise((r) => setTimeout(r, 50));
    expect(srv.getStats().activeSessions).toBe(0);
  });

  it('handles 20 concurrent SSE sessions without leaking resources', async () => {
    const tasks = Array.from({ length: 20 }, async (_, idx) => {
      const client = new StreamCompileClient(srv.url);
      const id = createStateIdentity({
        tenantId: `tenant-${idx}`,
        conversationId: 'conc',
        messageId: `msg-${idx}`,
        stateNamespace: `ns-${idx}`,
      });
      let done = false;
      await client.streamCompile(
        {
          identity: id,
          source: `## Session ${idx}\n\n<Text>Value ${idx}</Text>`,
          chunkMode: 'model',
          charsPerChunk: 12,
          delayMs: 0,
          transport: 'delta',
        },
        {
          onDone() {
            done = true;
          },
        },
      );
      return done;
    });

    const results = await Promise.all(tasks);
    expect(results.every(Boolean)).toBe(true);
    expect(srv.getStats().activeSessions).toBe(0);
  });

  it('keeps browser demo and SSE client strictly free of Babel and marked', () => {
    const files = [
      path.resolve(process.cwd(), 'demo/App.vue'),
      path.resolve(process.cwd(), 'demo/main.ts'),
      path.resolve(process.cwd(), 'server/client.ts'),
      path.resolve(process.cwd(), 'compiler/delta.ts'),
    ];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      expect(src).not.toMatch(/from\s+['"]@babel\//);
      expect(src).not.toMatch(/from\s+['"]marked['"]/);
      expect(src).not.toMatch(/from\s+['"].*reference\/compiler/);
    }
  });
});
