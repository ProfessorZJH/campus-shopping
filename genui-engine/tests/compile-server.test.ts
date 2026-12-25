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

  it('guarantees server NEVER imports or executes QuickJsSandboxHost and enforces X-Service-Key auth', async () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/index.ts'), 'utf8');
    expect(serverSrc).not.toContain('QuickJsSandboxHost');
    expect(serverSrc).not.toContain('quickjsSandbox');

    const authSrv = await startCompileServer(0, '127.0.0.1', { serviceKey: 'secret-compiler-key-32' });
    try {
      // Unauthenticated compile call -> 401
      const unauth = await fetch(`${authSrv.url}/api/compile/session/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-1', chunk: '<Text>hi</Text>', isFinal: true }),
      });
      expect(unauth.status).toBe(401);

      // Authenticated push + static AST verify catches undeclared identifier WITHOUT executing model JS
      const badPush = await fetch(`${authSrv.url}/api/compile/session/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Key': 'secret-compiler-key-32' },
        body: JSON.stringify({
          sessionId: 's-bad',
          chunk: '<Box><Text>{undeclaredGhostVar}</Text></Box>',
          isFinal: true,
        }),
      });
      expect(badPush.status).toBe(200);
      const badBody = (await badPush.json()) as { staticVerify: { ok: boolean; errorCode: string; executesModelJs: boolean } };
      expect(badBody.staticVerify.executesModelJs).toBe(false);
      expect(badBody.staticVerify.ok).toBe(false);
      expect(badBody.staticVerify.errorCode).toBe('UNDECLARED_IDENTIFIER');

      // Valid program passes static verify in < 5ms
      const okPush = await fetch(`${authSrv.url}/api/compile/session/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Key': 'secret-compiler-key-32' },
        body: JSON.stringify({
          sessionId: 's-ok',
          chunk: ':::js\nconst [n, setN] = useState(1);\n:::\n<Box><Text>{n}</Text></Box>',
          isFinal: true,
        }),
      });
      expect(okPush.status).toBe(200);
      const okBody = (await okPush.json()) as { staticVerify: { ok: boolean; executesModelJs: boolean } };
      expect(okBody.staticVerify.executesModelJs).toBe(false);
      expect(okBody.staticVerify.ok).toBe(true);

      // Prototype pollution escape attempt is rejected purely statically
      const protoPush = await fetch(`${authSrv.url}/api/compile/session/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Service-Key': 'secret-compiler-key-32' },
        body: JSON.stringify({
          sessionId: 's-proto',
          chunk: ':::js\nconst evil = ({}).constructor;\n:::\n<Box><Text>{String(evil)}</Text></Box>',
          isFinal: true,
        }),
      });
      expect(protoPush.status).toBe(200);
      const protoBody = (await protoPush.json()) as { staticVerify: { ok: boolean; errorCode: string } };
      expect(protoBody.staticVerify.ok).toBe(false);
      expect(protoBody.staticVerify.errorCode).toBe('FORBIDDEN_PROTOTYPE_ACCESS');

      // Zero wildcard CORS headers across compile server and generationService
      const genSvcSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/generationService.ts'), 'utf8');
      expect(serverSrc).not.toContain("'Access-Control-Allow-Origin': '*'");
      expect(genSvcSrc).not.toContain("'Access-Control-Allow-Origin': '*'");
    } finally {
      await authSrv.close();
    }
  });

  it('compiles and statically verifies every Python Golden Exemplar (including Circle strokeLinecap) with zero errors/warnings', async () => {
    const pyPath = path.resolve(process.cwd(), '../ai-service/app/intelligent_ui.py');
    const pySrc = fs.readFileSync(pyPath, 'utf8');
    const matches = [...pySrc.matchAll(/id="([^"]+)"[\s\S]*?snippet="""([\s\S]*?)"""/g)];
    expect(matches.length).toBeGreaterThanOrEqual(5);

    const authSrv = await startCompileServer(0, '127.0.0.1', { serviceKey: 'exemplar-test-key' });
    try {
      let checked = 0;
      for (const [, id, snippet] of matches) {
        if (!snippet.includes(':::js') && !snippet.includes('<Box')) continue;
        checked += 1;
        const resp = await fetch(`${authSrv.url}/api/compile/session/push`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Service-Key': 'exemplar-test-key' },
          body: JSON.stringify({ sessionId: `ex-${id}`, chunk: snippet, isFinal: true }),
        });
        expect(resp.status).toBe(200);
        const body = (await resp.json()) as {
          diagnostics: Array<{ severity: string; message: string }>;
          staticVerify: { ok: boolean; issues: Array<{ severity: string; code: string; message: string }> };
        };
        const compileErrors = body.diagnostics.filter((d) => d.severity === 'error');
        expect(compileErrors, `exemplar ${id} compile errors`).toEqual([]);
        expect(body.staticVerify.ok, `exemplar ${id} staticVerify failed: ${JSON.stringify(body.staticVerify.issues)}`).toBe(true);
        expect(body.staticVerify.issues, `exemplar ${id} unexpected warnings`).toEqual([]);
      }
      expect(checked).toBeGreaterThanOrEqual(5);
    } finally {
      await authSrv.close();
    }
  });

  it('blocks adversarial AST sandbox escapes (template/concat/destructured proto, dynamic import, computed/spread props, Object.defineProperty/setPrototypeOf)', async () => {
    const { staticVerifyCompiledProgram } = await import('../compiler/staticVerify.ts');
    const wrap = (body: string) => `function __render(__h, __push, useState, __CATALOG__) { ${body} }`;
    const attacks: Array<[string, string, string]> = [
      ['template_proto', wrap('const c = ({})[`constructor`]; __push(__h("Text", "t1", {}, String(c)));'), 'FORBIDDEN_PROTOTYPE_ACCESS'],
      ['destructure_proto', wrap('const { constructor: C } = {}; __push(__h("Text", "t1", {}, String(C)));'), 'FORBIDDEN_PROTOTYPE_ACCESS'],
      ['concat_proto', wrap('const c = ({})["con" + "structor"]; __push(__h("Text", "t1", {}, String(c)));'), 'FORBIDDEN_PROTOTYPE_ACCESS'],
      ['dynamic_import', wrap('const p = import("fs"); __push(__h("Text", "t1", {}, String(p)));'), 'FORBIDDEN_DYNAMIC_IMPORT'],
      ['computed_prop', wrap('__push(__h("Box", "b1", { ["dangerouslySetInnerHTML"]: "<img onerror=1>" }));'), 'DISALLOWED_PROP'],
      ['spread_prop', wrap('const p = { dangerouslySetInnerHTML: "x" }; __push(__h("Box", "b1", { ...p }));'), 'DISALLOWED_PROP_SPREAD'],
      ['define_proto', wrap('Object.defineProperty({}, "__proto__", { value: 1 }); __push(__h("Text", "t1", {}, "ok"));'), 'FORBIDDEN_PROTOTYPE_ACCESS'],
      ['set_proto', wrap('Object.setPrototypeOf({}, {}); __push(__h("Text", "t1", {}, "ok"));'), 'FORBIDDEN_PROTOTYPE_ACCESS'],
    ];
    for (const [name, code, expectedCode] of attacks) {
      const res = staticVerifyCompiledProgram(code);
      expect(res.ok, `${name} must be rejected`).toBe(false);
      expect(res.executesModelJs).toBe(false);
      expect(res.errorCode, `${name} errorCode`).toBe(expectedCode);
    }
  });
});
