import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  IncrementalSseStreamDecoder,
  createCompilerSession,
  formatWireReadySsePatchFrame,
  loadFrozenComponentRegistry,
  runStreamingSseLoopbackClient,
  startCompilerLoopbackServer,
  type BlockPatchEnvelope,
  type CompileDelta,
  type TerminationReason,
} from '../src/index.js';

const enc = new TextEncoder();

function splitFixedBytes(bytes: Uint8Array, chunkSize: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    out.push(bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize)));
  }
  return out;
}

function assertEveryDeltaWireReadyParity(
  delta: CompileDelta,
  label: string,
): BlockPatchEnvelope | null {
  if (delta.envelope === null) {
    assert.equal(
      delta.serializedEnvelope,
      null,
      `[${label}] serializedEnvelope must be null whenever envelope is null`,
    );
    return null;
  }

  const se = delta.serializedEnvelope;
  assert.ok(se !== null && typeof se === 'object', `[${label}] missing serializedEnvelope`);

  // Forbid lazy getters / closures
  const jsonDesc = Object.getOwnPropertyDescriptor(se, 'json');
  const bytesDesc = Object.getOwnPropertyDescriptor(se, 'utf8Bytes');
  assert.equal(typeof jsonDesc?.get, 'undefined', `[${label}] json must be a materialized value, not a getter`);
  assert.equal(typeof bytesDesc?.get, 'undefined', `[${label}] utf8Bytes must be a materialized value, not a getter`);
  assert.equal(typeof se.json, 'string', `[${label}] json must be a string`);
  assert.ok(se.json.length > 0, `[${label}] json must be non-empty`);
  assert.equal(typeof se.utf8Bytes, 'number', `[${label}] utf8Bytes must be a number`);
  assert.equal(Number.isInteger(se.utf8Bytes), true, `[${label}] utf8Bytes must be an integer`);

  // Exact UTF-8 byte length equivalence
  const actualUtf8Bytes = Buffer.byteLength(se.json, 'utf8');
  assert.equal(
    actualUtf8Bytes,
    se.utf8Bytes,
    `[${label}] Buffer.byteLength(serializedEnvelope.json, 'utf8') (${actualUtf8Bytes}) != serializedEnvelope.utf8Bytes (${se.utf8Bytes})`,
  );

  // Wire JSON must not embed serializedEnvelope itself and must deep-equal JSON.stringify(delta.envelope)
  const parsedWire = JSON.parse(se.json) as Record<string, unknown>;
  assert.equal(
    'serializedEnvelope' in parsedWire,
    false,
    `[${label}] wire JSON must never embed serializedEnvelope`,
  );
  const refJson = JSON.stringify(delta.envelope);
  const parsedRef = JSON.parse(refJson) as Record<string, unknown>;
  assert.ok(
    isDeepStrictEqual(parsedWire, parsedRef),
    `[${label}] JSON.parse(serializedEnvelope.json) != JSON.parse(JSON.stringify(delta.envelope))`,
  );
  assert.equal(
    se.json,
    refJson,
    `[${label}] serializedEnvelope.json must match canonical JSON.stringify(delta.envelope)`,
  );

  return parsedWire as unknown as BlockPatchEnvelope;
}

describe('Phase 02 R4 Wire-Ready Envelope & Zero-Reserialization Loopback Transport (P1-01)', () => {
  const registry = loadFrozenComponentRegistry();

  it('P1-01A: guarantees full JSON & UTF-8 byte parity across all 16 content, escaping, multibyte-split, delta, and EOF/error categories on every emitted frame', () => {
    const richMultiBlockSource = [
      '引导段落：ASCII 123 & 中文标题 & Emoji 🚀🎧👨‍👩‍👧‍👦 e\u0301\r\n',
      '包含 "双引号"、\'单引号\'、反斜杠 C:\\campus\\sku\\01\\item 与制表符\t换行。\n',
      ':::js scope="document"\n',
      'const docSku = resource("catalog.sku", { skuId: "sku_\\"alpha\\"_\\\\01" });\n',
      ':::\n',
      ':::js\n',
      'const qty = state(2);\n',
      'const note = state("第一行\\n第二行\\t\\"引号\\"\\\\斜杠🚀");\n',
      'const label = derived(() => `${note.value} x ${qty.value}`);\n',
      ':::\n',
      '<Stack gap="md">\n',
      '  <Card key="c-main" title="引号\\"测试\\" & 路径 C:\\\\dir\\\\file 🚀">\n',
      '    <Text>{label.value}</Text>\n',
      '    <Slider min={0} max={10} bind={qty} />\n',
      '    <ResourceView resource={docSku} fallbackText="加载中..." />\n',
      '    <ResourceView resource={docSku} illegalProp="触发局部隔离与UNBIND" />\n',
      '    <Button onClick={() => { qty.value += 1; }}>确认加购 ✅</Button>\n',
      '  </Card>\n',
      '</Stack>\n',
      '\n尾部多块说明文本\n',
      '<Card key="c-tail" title="第二UI块"><Badge tone="info">完成</Badge></Card>',
    ].join('');

    const rawBytes = enc.encode(richMultiBlockSource);

    // Test across 1-byte (splits every 3-byte CJK & 4-byte Emoji & CRLF), 7-byte, and whole-buffer chunkings
    for (const [mode, chunks] of [
      ['1B_multibyte_split', splitFixedBytes(rawBytes, 1)],
      ['7B_boundary_split', splitFixedBytes(rawBytes, 7)],
      ['whole_buffer', [rawBytes]],
    ] as const) {
      const session = createCompilerSession(
        {
          sessionId: `r4_wire_${mode}`,
          messageId: `mr4_wire_${mode}`,
        },
        registry,
      );
      const consumer = new BlockPatchConsumer({
        expectedSessionId: `r4_wire_${mode}`,
        expectedMessageId: `mr4_wire_${mode}`,
      });

      // Empty 0-byte heartbeat before & mid-stream must emit null envelope and null serializedEnvelope
      const hb0 = session.pushBytes(new Uint8Array(0));
      assert.equal(assertEveryDeltaWireReadyParity(hb0, `${mode}/hb0`), null);

      let totalWireBytes = 0;
      let emittedFrames = 0;
      let sawSourceMappings = false;
      let sawResourceBindings = false;
      let sawDiagnostics = false;
      let sawProgramFragments = false;

      for (let i = 0; i < chunks.length; i += 1) {
        if (i === Math.floor(chunks.length / 2)) {
          const hbMid = session.pushBytes(new Uint8Array(0));
          assert.equal(assertEveryDeltaWireReadyParity(hbMid, `${mode}/hbMid`), null);
        }
        const delta = session.pushBytes(chunks[i]!);
        const parsedEnv = assertEveryDeltaWireReadyParity(delta, `${mode}/chunk_${i}`);
        if (parsedEnv) {
          emittedFrames += 1;
          totalWireBytes += delta.serializedEnvelope!.utf8Bytes;
          if (parsedEnv.programDelta.sourceMappings.length > 0) sawSourceMappings = true;
          if ((parsedEnv.programDelta.resourceBindings?.length ?? 0) > 0) sawResourceBindings = true;
          if (
            parsedEnv.diagnosticsDelta.added.length > 0 ||
            parsedEnv.diagnosticsDelta.retiredIds.length > 0 ||
            parsedEnv.diagnosticsDelta.nodeBindings.length > 0
          ) {
            sawDiagnostics = true;
          }
          if (parsedEnv.programDelta.commitFragments.length > 0) sawProgramFragments = true;
          consumer.applyEnvelope(parsedEnv);
        }
      }

      const finDelta = session.finish('EOF_NORMAL');
      const finEnv = assertEveryDeltaWireReadyParity(finDelta, `${mode}/eof`);
      assert.ok(finEnv, `[${mode}] expected terminal EOF_NORMAL envelope`);
      emittedFrames += 1;
      totalWireBytes += finDelta.serializedEnvelope!.utf8Bytes;
      consumer.applyEnvelope(finEnv);

      // Idempotent repeat finish must return null envelope & null serializedEnvelope (zero retained JSON)
      const repeatFin = session.finish('EOF_NORMAL');
      assert.equal(assertEveryDeltaWireReadyParity(repeatFin, `${mode}/repeat_eof`), null);

      assert.ok(emittedFrames >= 2);
      assert.equal(sawSourceMappings, true);
      assert.equal(sawResourceBindings, true);
      assert.equal(sawDiagnostics, true);
      assert.equal(sawProgramFragments, true);
      assert.equal(session.getMetrics().serializedBytes, totalWireBytes);
      assert.ok(isDeepStrictEqual(session.exportAstSnapshot(), consumer.exportCanonicalAst()));
      assert.ok(
        isDeepStrictEqual(session.exportProgramSnapshot(), consumer.exportProgramManifest()),
      );
      session.dispose();
    }

    // Coalescing hold (empty delta on non-empty push), abnormal EOF, invalid UTF-8, and maxDocumentBytes limit rejection
    const coalescedSess = createCompilerSession(
      {
        sessionId: 'r4_coalesce',
        messageId: 'mr4_coalesce',
        minCoalesceBytes: 64,
      },
      registry,
    );
    // First tiny markdown push triggers first-frame milestone; second 1-byte plain char holds for coalescing
    assertEveryDeltaWireReadyParity(coalescedSess.pushBytes(enc.encode('起始文本')), 'coalesce_0');
    const heldDelta = coalescedSess.pushBytes(enc.encode('a'));
    assert.equal(heldDelta.envelope, null);
    assert.equal(heldDelta.serializedEnvelope, null);
    const abortDelta = coalescedSess.finish('EOF_ABORTED_NETWORK');
    const abortEnv = assertEveryDeltaWireReadyParity(abortDelta, 'coalesce_abort');
    assert.equal(abortEnv?.termination.state, 'EOF_ABORTED_NETWORK');
    assert.equal(abortEnv?.termination.isFinal, true);
    coalescedSess.dispose();

    // Invalid UTF-8 + maxDocumentBytes overflow error termination
    const limitSess = createCompilerSession(
      {
        sessionId: 'r4_limit_err',
        messageId: 'mr4_limit_err',
        resourceLimits: { maxDocumentBytes: 32 },
      },
      registry,
    );
    assertEveryDeltaWireReadyParity(
      limitSess.pushBytes(new Uint8Array([0xff, 0x41, 0x42])),
      'invalid_utf8',
    );
    const overDelta = limitSess.pushBytes(enc.encode('0123456789012345678901234567890123456789'));
    const overEnv = assertEveryDeltaWireReadyParity(overDelta, 'limit_exceeded');
    assert.equal(overDelta.documentStatus, 'REJECTED');
    assert.ok(overEnv?.diagnosticsDelta.added.some((d) => d.diagnostic.code === 'IUI-E504'));
    assertEveryDeltaWireReadyParity(
      limitSess.finish('EOF_TRUNCATED_TOKEN_LIMIT' as TerminationReason),
      'limit_finish',
    );
    limitSess.dispose();
  });

  it('P1-01B: proves LoopbackServer reuses compiler serializedEnvelope with ZERO JSON.stringify(envelope) calls and kills fallback regression mutation', async () => {
    let envelopeStringifyCount = 0;
    const origStringify = JSON.stringify;
    const isEnvelopeObject = (val: unknown): boolean =>
      Boolean(
        val &&
          typeof val === 'object' &&
          (val as Record<string, unknown>).protocolVersion === 'iui-patch/1.0' &&
          'envelopeHash' in (val as Record<string, unknown>) &&
          'metricsReference' in (val as Record<string, unknown>),
      );

    JSON.stringify = ((...args: unknown[]): string => {
      if (isEnvelopeObject(args[0])) {
        envelopeStringifyCount += 1;
      }
      return (origStringify as (...a: unknown[]) => string)(...args);
    }) as typeof JSON.stringify;

    const server = await startCompilerLoopbackServer({ registry });
    try {
      // 1. Verify full-duplex POST /v1/stream-compile
      const streamChunks = [
        enc.encode(':::js\nconst count = state(1);\n:::\n'),
        enc.encode('<Card title="复用验证 🚀"><Text>{count.value}</Text>'),
        enc.encode('<Button onClick={() => { count.value += 1; }}>+1</Button></Card>'),
      ];
      const streamRes = await runStreamingSseLoopbackClient({
        server,
        sessionId: 'r4_lb_stream',
        messageId: 'mr4_lb_stream',
        chunks: streamChunks,
        pacedChunkAck: true,
      });
      assert.ok(streamRes.envelopeCount >= 3);
      assert.equal(
        envelopeStringifyCount,
        0,
        `LoopbackServer /v1/stream-compile must NEVER call JSON.stringify(envelope), got ${envelopeStringifyCount}`,
      );

      // 2. Verify stateful REST + SSE endpoints (/v1/sessions -> /push -> /finish -> /events)
      const httpJson = (method: string, reqPath: string, body?: Uint8Array | string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const payloadBuf =
            body === undefined
              ? undefined
              : typeof body === 'string'
                ? Buffer.from(body, 'utf8')
                : Buffer.from(body);
          const req = http.request(
            `${server.baseUrl}${reqPath}`,
            {
              method,
              headers: payloadBuf ? { 'Content-Length': payloadBuf.byteLength } : undefined,
            },
            (res) => {
              const parts: Buffer[] = [];
              res.on('data', (c: Buffer) => parts.push(c));
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body: Buffer.concat(parts).toString('utf8') }),
              );
            },
          );
          req.on('error', reject);
          if (payloadBuf) req.write(payloadBuf);
          req.end();
        });

      const created = await httpJson(
        'POST',
        '/v1/sessions',
        origStringify({ sessionId: 'r4_lb_rest', messageId: 'mr4_lb_rest' }),
      );
      assert.equal(created.status, 201);

      for (const ch of streamChunks) {
        const pushed = await httpJson('POST', '/v1/sessions/r4_lb_rest/push', ch);
        assert.equal(pushed.status, 200);
      }
      const finished = await httpJson(
        'POST',
        '/v1/sessions/r4_lb_rest/finish',
        origStringify({ reason: 'EOF_NORMAL' }),
      );
      assert.equal(finished.status, 200);

      const eventsResp = await httpJson('GET', '/v1/sessions/r4_lb_rest/events');
      assert.equal(eventsResp.status, 200);
      const sseDec = new IncrementalSseStreamDecoder();
      const frames = [
        ...sseDec.pushChunk(enc.encode(eventsResp.body)),
        ...sseDec.finish(),
      ];
      assert.ok(frames.length >= 3);
      const restConsumer = new BlockPatchConsumer({
        expectedSessionId: 'r4_lb_rest',
        expectedMessageId: 'mr4_lb_rest',
      });
      for (const f of frames) {
        restConsumer.applyEnvelope(JSON.parse(f.data) as BlockPatchEnvelope);
      }
      assert.equal(restConsumer.exportCanonicalAst().completionStatus, 'COMMITTED');
      assert.equal(
        envelopeStringifyCount,
        0,
        `LoopbackServer stateful /v1/sessions must NEVER call JSON.stringify(envelope), got ${envelopeStringifyCount}`,
      );
      await httpJson('DELETE', '/v1/sessions/r4_lb_rest');

      // 3. Dedicated Reverse Mutation Proof:
      //    Poison delta.envelope.toJSON AND keep JSON.stringify spy active:
      //    - Production formatWireReadySsePatchFrame succeeds with 0 envelope stringify calls.
      //    - A regressed transport implementation falling back to JSON.stringify(delta.envelope) deterministically FAILS.
      const probeSess = createCompilerSession(
        { sessionId: 'r4_mut_probe', messageId: 'mr4_mut_probe' },
        registry,
      );
      const probeDelta = probeSess.pushBytes(enc.encode('<Card title="防退化"><Text>OK</Text></Card>'));
      probeSess.dispose();
      assert.ok(probeDelta.envelope && probeDelta.serializedEnvelope);

      const poisonedEnvelope = Object.defineProperty(
        { ...probeDelta.envelope },
        'toJSON',
        {
          value() {
            throw new Error('TRANSPORT_REGRESSED_TO_JSON_STRINGIFY_ENVELOPE');
          },
        },
      );

      // Production transport formatter consumes serializedEnvelope directly -> unaffected by poisoned envelope!
      const prodFormatted = formatWireReadySsePatchFrame(
        poisonedEnvelope,
        probeDelta.serializedEnvelope,
      );
      assert.equal(prodFormatted.jsonBytes, probeDelta.serializedEnvelope.utf8Bytes);
      assert.equal(envelopeStringifyCount, 0);

      // Missing serializedEnvelope is deterministically rejected rather than silently re-stringifying
      assert.throws(
        () => formatWireReadySsePatchFrame(poisonedEnvelope, null),
        /LOOPBACK_MISSING_WIRE_READY_ENVELOPE/,
      );

      // Reverse mutation: if transport regresses to JSON.stringify(envelope), BOTH spy and poison trap kill it!
      const regressedTransportFormatter = (env: BlockPatchEnvelope) => {
        const json = JSON.stringify(env);
        return `id: ${env.sequence}\nevent: patch\ndata: ${json}\n\n`;
      };
      assert.throws(
        () => regressedTransportFormatter(poisonedEnvelope),
        /TRANSPORT_REGRESSED_TO_JSON_STRINGIFY_ENVELOPE/,
      );
      const countBeforeUnpoisoned = envelopeStringifyCount;
      regressedTransportFormatter(probeDelta.envelope);
      assert.equal(
        envelopeStringifyCount,
        countBeforeUnpoisoned + 1,
        'JSON.stringify spy must deterministically detect transport regression on unpoisoned envelopes too',
      );
    } finally {
      JSON.stringify = origStringify;
      await server.close();
    }
  });

  it('P1-01C: kills real compiled LoopbackServer source mutation if network layer regresses back to JSON.stringify(envelope)', async () => {
    const thisFile = fileURLToPath(import.meta.url);
    const distRoot = path.resolve(path.dirname(thisFile), '..');
    const lbJsPath = path.join(distRoot, 'src', 'server', 'loopbackServer.js');
    const mutLbJsPath = path.join(
      distRoot,
      'src',
      'server',
      `.tmp-r4-mut-loopbackServer-${process.pid}-${Date.now()}.js`,
    );

    const runLiveLoopbackZeroReserializationGate = async (
      startSrv: typeof startCompilerLoopbackServer,
      runClient: typeof runStreamingSseLoopbackClient,
    ): Promise<void> => {
      let envelopeReserializeCalls = 0;
      const orig = JSON.stringify;
      JSON.stringify = ((...args: unknown[]): string => {
        const v = args[0];
        if (
          v &&
          typeof v === 'object' &&
          (v as Record<string, unknown>).protocolVersion === 'iui-patch/1.0' &&
          'envelopeHash' in (v as Record<string, unknown>) &&
          'metricsReference' in (v as Record<string, unknown>)
        ) {
          envelopeReserializeCalls += 1;
        }
        return (orig as (...a: unknown[]) => string)(...args);
      }) as typeof JSON.stringify;

      const srv = await startSrv({ registry });
      try {
        await runClient({
          server: srv,
          sessionId: 'r4_real_mut',
          messageId: 'mr4_real_mut',
          chunks: [
            enc.encode('<Stack gap="sm">'),
            enc.encode('<Card title="源码反向变异验证"><Text>测试</Text></Card>'),
            enc.encode('</Stack>'),
          ],
          pacedChunkAck: false,
        });
        assert.equal(
          envelopeReserializeCalls,
          0,
          `LoopbackServer regressed to JSON.stringify(envelope): observed ${envelopeReserializeCalls} calls`,
        );
      } finally {
        JSON.stringify = orig;
        await srv.close();
      }
    };

    try {
      // 1. Unmutated real LoopbackServer passes the gate cleanly
      await runLiveLoopbackZeroReserializationGate(
        startCompilerLoopbackServer,
        runStreamingSseLoopbackClient,
      );

      // 2. Write mutated sibling loopbackServer module in dist/src/server regressing back to JSON.stringify(envelope)
      const originalLbJs = fs.readFileSync(lbJsPath, 'utf8');
      assert.ok(
        originalLbJs.includes('serializedEnvelope.json'),
        'Expected loopbackServer.js to reference serializedEnvelope.json',
      );
      const mutatedLbJs = originalLbJs
        .replace(
          'data: ${serializedEnvelope.json}',
          'data: ${JSON.stringify(envelope)}',
        )
        .replace(
          'const jsonBytes = serializedEnvelope.utf8Bytes;',
          'const jsonBytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");',
        );
      assert.notEqual(mutatedLbJs, originalLbJs, 'Failed to apply reverse mutation to loopbackServer.js');
      fs.writeFileSync(mutLbJsPath, mutatedLbJs, 'utf8');

      const mutatedMod = (await import(pathToFileURL(mutLbJsPath).href)) as {
        startCompilerLoopbackServer: typeof startCompilerLoopbackServer;
        runStreamingSseLoopbackClient: typeof runStreamingSseLoopbackClient;
      };

      // 3. Running the exact same gate against the mutated real HTTP/SSE server MUST FAIL!
      await assert.rejects(
        () =>
          runLiveLoopbackZeroReserializationGate(
            mutatedMod.startCompilerLoopbackServer,
            mutatedMod.runStreamingSseLoopbackClient,
          ),
        /LoopbackServer regressed to JSON\.stringify\(envelope\): observed [1-9]\d* calls/,
      );
    } finally {
      fs.rmSync(mutLbJsPath, { force: true });
    }
  });
});
