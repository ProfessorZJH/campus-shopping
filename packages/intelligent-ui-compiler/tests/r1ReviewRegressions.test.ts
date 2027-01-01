import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  IncrementalSseStreamDecoder,
  IncrementalUtf8Decoder,
  PatchConsumerError,
  SseTransportDecodeError,
  createCompilerSession,
  loadFrozenComponentRegistry,
  startCompilerLoopbackServer,
  verifyPureEs2022Syntax,
} from '../src/index.js';

const utf8Enc = new TextEncoder();

function sliceFixed(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  }
  return out;
}

describe('Phase 02 R1 Review Remediation Suite (P02-01, P02-01B, P02-02, P02-03, P02-04, Section 9)', () => {
  const registry = loadFrozenComponentRegistry();

  it('P02-01 & P02-01B: eliminates hidden O(n^2) long-Text slicing and matches external prototype instrumentation', () => {
    const open = '<Stack><Text>';
    const close = '</Text></Stack>';
    const targetBytes = 65536;
    const bodyLen = targetBytes - Buffer.byteLength(open + close, 'utf8');
    const source = `${open}${'a'.repeat(bodyLen)}${close}`;
    const bytes = utf8Enc.encode(source);
    assert.equal(bytes.byteLength, targetBytes);

    const origSlice = IncrementalUtf8Decoder.prototype.sliceText;
    let extCalls = 0;
    let extCodeUnits = 0;
    let extRequestedSpan = 0;

    IncrementalUtf8Decoder.prototype.sliceText = function patchedSlice(
      this: IncrementalUtf8Decoder,
      startIdx: number,
      endIdx: number,
    ): string {
      const s = origSlice.call(this, startIdx, endIdx);
      if (!this.inSnapshotExport) {
        extCalls += 1;
        extCodeUnits += s.length;
        extRequestedSpan += Math.max(0, endIdx - startIdx);
      }
      return s;
    };

    try {
      const session = createCompilerSession(
        { sessionId: 'sess_r1_p0201', messageId: 'msg_r1_p0201' },
        registry,
      );
      const consumer = new BlockPatchConsumer({
        expectedSessionId: 'sess_r1_p0201',
        expectedMessageId: 'msg_r1_p0201',
      });

      for (const chunk of sliceFixed(bytes, 1024)) {
        const d = session.pushBytes(chunk);
        if (d.envelope) consumer.applyEnvelope(d.envelope);
      }
      const fin = session.finish('EOF_NORMAL');
      if (fin.envelope) consumer.applyEnvelope(fin.envelope);

      const mBeforeSnap = session.getMetrics();
      assert.equal(mBeforeSnap.snapshotExportCount, 0);
      assert.equal(mBeforeSnap.snapshotExportBytes, 0);

      // External probe vs internal P02-01B metrics exact match
      assert.equal(mBeforeSnap.sliceTextCalls, extCalls);
      assert.equal(mBeforeSnap.sliceTextRequestedCodeUnits, extCodeUnits);
      assert.equal(mBeforeSnap.sliceTextRequestedBytes, extRequestedSpan);
      assert.equal(mBeforeSnap.frontierCandidateTextBytes, 0);
      assert.equal(mBeforeSnap.historicalLexicalBytesRevisited, 0);
      assert.equal(mBeforeSnap.fullDocumentReparseCount, 0);

      // Pre-fix 64KiB sliced 2,194,608 bytes (33.49x); post-fix slices <= 1.05x and total materialization <= 4x
      assert.ok(
        mBeforeSnap.sliceTextRequestedBytes <= targetBytes * 1.05,
        `Expected sliceTextRequestedBytes <= ${targetBytes * 1.05}, got ${mBeforeSnap.sliceTextRequestedBytes}`,
      );
      assert.ok(
        mBeforeSnap.textMaterializationBytes <= targetBytes * 4,
        `Expected textMaterializationBytes <= ${targetBytes * 4}, got ${mBeforeSnap.textMaterializationBytes}`,
      );
      assert.equal(mBeforeSnap.firstFrameMilestones.FIRST_VISIBLE_CONTENT_CANDIDATE.reached, true);
      assert.equal(mBeforeSnap.firstFrameMilestones.FIRST_VISIBLE_CONTENT_CANDIDATE.pushIndex, 1);

      const serverAst = session.exportAstSnapshot();
      const mAfterSnap = session.getMetrics();
      assert.equal(mAfterSnap.snapshotExportCount, 1);
      assert.ok(mAfterSnap.snapshotExportBytes > targetBytes);
      assert.deepEqual(consumer.exportCanonicalAst(), serverAst);
      session.dispose();
    } finally {
      IncrementalUtf8Decoder.prototype.sliceText = origSlice;
    }
  });

  it('P02-02: decodes HTTP/SSE streams split mid-character across 3-byte CJK, 4-byte Emoji, CRLF, and rejects truncated/tampered frames', async () => {
    // 1. Unit-level IncrementalSseStreamDecoder boundary tests (1B, mid-UTF8, CRLF, truncated EOF, invalid byte)
    const frameStr =
      'id: 1\r\nevent: patch\r\ndata: {"msg":"中文🛒表情e\u0301"}\r\n\r\n' +
      'id: 2\nevent: summary\ndata: {"done":true}\n\n';
    const rawBytes = Buffer.from(frameStr, 'utf8');
    const sseDec = new IncrementalSseStreamDecoder();
    const collected: Array<{ eventType: string; data: string }> = [];
    for (let i = 0; i < rawBytes.length; i += 1) {
      for (const f of sseDec.pushChunk(rawBytes.subarray(i, i + 1))) {
        collected.push({ eventType: f.eventType, data: f.data });
      }
    }
    for (const f of sseDec.finish()) {
      collected.push({ eventType: f.eventType, data: f.data });
    }
    assert.equal(collected.length, 2);
    assert.deepEqual(JSON.parse(collected[0].data), { msg: '中文🛒表情e\u0301' });
    assert.deepEqual(JSON.parse(collected[1].data), { done: true });

    // Truncated half-UTF8 at EOF must throw SSE_UTF8_TRUNCATED_AT_EOF (never U+FFFD silent corruption)
    const truncDec = new IncrementalSseStreamDecoder();
    const chineseBytes = Buffer.from('id: 1\nevent: patch\ndata: "中"\n\n', 'utf8');
    const idxLead = chineseBytes.indexOf(0xe4); // '中' = E4 B8 AD
    truncDec.pushChunk(chineseBytes.subarray(0, idxLead + 2));
    assert.throws(
      () => truncDec.finish(),
      (err: unknown) => err instanceof SseTransportDecodeError && err.code === 'SSE_UTF8_TRUNCATED_AT_EOF',
    );

    // Invalid UTF-8 byte 0xFF must throw SSE_UTF8_INVALID_ENCODING immediately
    const badDec = new IncrementalSseStreamDecoder();
    assert.throws(
      () => badDec.pushChunk(Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0x0a, 0x0a])),
      (err: unknown) => err instanceof SseTransportDecodeError && err.code === 'SSE_UTF8_INVALID_ENCODING',
    );

    // 2. Real TCP socket mid-UTF8 byte-splitting proxy in front of startCompilerLoopbackServer
    const server = await startCompilerLoopbackServer({ registry });
    const proxySockets = new Set<net.Socket>();
    const proxy = net.createServer((clientSock) => {
      proxySockets.add(clientSock);
      clientSock.on('close', () => proxySockets.delete(clientSock));
      const upstream = net.connect(server.port, server.host);
      proxySockets.add(upstream);
      upstream.on('close', () => proxySockets.delete(upstream));
      clientSock.pipe(upstream);
      upstream.on('data', (buf: Buffer) => {
        // Force splits inside every 3-byte UTF-8 (0xE0..0xEF) and 4-byte UTF-8 (0xF0..0xF4) sequence!
        let start = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const b = buf[i];
          if ((b >= 0xe0 && b <= 0xf4) && i + 1 < buf.length) {
            const slice = buf.subarray(start, i + 1);
            if (slice.length > 0) clientSock.write(slice);
            start = i + 1;
          }
        }
        if (start < buf.length) clientSock.write(buf.subarray(start));
      });
      upstream.on('end', () => clientSock.end());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    const proxyPort = (proxy.address() as net.AddressInfo).port;

    try {
      const payload = utf8Enc.encode(
        '导购👋说明：\n:::js\nconst qty = state(2);\n:::\n<Card key="zh" title="零食礼包🛒"><Text>立减优惠¥15🚀</Text></Card>',
      );
      const consumer = new BlockPatchConsumer({
        expectedSessionId: 'sess_proxy_utf8',
        expectedMessageId: 'msg_proxy_utf8',
      });

      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: proxyPort,
            path: '/v1/stream-compile?sessionId=sess_proxy_utf8&messageId=msg_proxy_utf8&termination=EOF_NORMAL',
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
          },
          (res) => {
            const dec = new IncrementalSseStreamDecoder();
            res.on('data', (chunk: Buffer) => {
              try {
                for (const frame of dec.pushChunk(chunk)) {
                  if (frame.eventType === 'patch') {
                    consumer.applyEnvelope(JSON.parse(frame.data));
                  }
                }
              } catch (e) {
                reject(e);
              }
            });
            res.on('end', () => {
              try {
                for (const frame of dec.finish()) {
                  if (frame.eventType === 'patch') {
                    consumer.applyEnvelope(JSON.parse(frame.data));
                  }
                }
                resolve();
              } catch (e) {
                reject(e);
              }
            });
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(Buffer.from(payload));
      });

      const ref = createCompilerSession(
        { sessionId: 'sess_proxy_utf8', messageId: 'msg_proxy_utf8' },
        registry,
      );
      ref.pushBytes(payload);
      ref.finish('EOF_NORMAL');
      assert.deepEqual(consumer.exportCanonicalAst(), ref.exportAstSnapshot());
      ref.dispose();

      // Negative control: tampered patch content MUST still fail envelopeHash check!
      const tamperSess = createCompilerSession({ sessionId: 's_tamp', messageId: 'm_tamp' }, registry);
      const d1 = tamperSess.pushBytes(utf8Enc.encode('<Text>原始金额¥99</Text>'));
      assert.ok(d1.envelope);
      const tampered = structuredClone(d1.envelope);
      (tampered.operations[0] as { node: { componentName: string } }).node.componentName = 'TamperedCard';
      const tamperConsumer = new BlockPatchConsumer({ expectedSessionId: 's_tamp', expectedMessageId: 'm_tamp' });
      assert.throws(
        () => tamperConsumer.applyEnvelope(tampered),
        (err: unknown) => err instanceof PatchConsumerError && err.code === 'PATCH_INTEGRITY_HASH_MISMATCH',
      );
      tamperSess.dispose();
    } finally {
      for (const s of proxySockets) s.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await server.close();
    }
  });

  it('P02-03: lowers recursive JSX inside JavaScriptBlock functions, arrows, Fragments, .map(), conditionals, and closures to pure ES2022', () => {
    const source = [
      ':::js scope="document"',
      'function sharedTag(label) {',
      '  return <Badge tone="brand">{label}</Badge>;',
      '}',
      ':::',
      ':::js',
      'const count = state(2);',
      'function incCount() {',
      '  count.value = count.value + 1;',
      '}',
      'const items = [{ id: "a", title: "牛奶" }, { id: "b", title: "燕麦" }];',
      'const headerEl = <Text>清单头部</Text>;',
      'const renderSummary = (n) => (n > 1 ? <><Badge tone="success">多件</Badge>{sharedTag("热卖")}</> : <Text>单件</Text>);',
      'function draw(prefix) {',
      '  if (count.value <= 0) {',
      '    return <Text>空列表</Text>;',
      '  }',
      '  return (',
      '    <Stack gap="sm">',
      '      {headerEl}',
      '      {renderSummary(count.value)}',
      '      {items.map((it) => (',
      '        <Card key={it.id} title={prefix}>',
      '          <Text>{it.title}</Text>',
      '          <Button key="inc" onClick={incCount}>+1</Button>',
      '        </Card>',
      '      ))}',
      '    </Stack>',
      '  );',
      '}',
      ':::',
      '<Stack>{draw("推荐")}</Stack>',
    ].join('\n');

    const sess = createCompilerSession({ sessionId: 's_p0203', messageId: 'm_p0203' }, registry);
    const consumer = new BlockPatchConsumer({ expectedSessionId: 's_p0203', expectedMessageId: 'm_p0203' });
    for (const c of sliceFixed(utf8Enc.encode(source), 37)) {
      const d = sess.pushBytes(c);
      if (d.envelope) consumer.applyEnvelope(d.envelope);
    }
    const fin = sess.finish('EOF_NORMAL');
    if (fin.envelope) consumer.applyEnvelope(fin.envelope);

    const ast = sess.exportAstSnapshot();
    const prog = sess.exportProgramSnapshot();
    assert.equal(ast.completionStatus, 'COMMITTED');
    assert.equal(ast.executionEligibility, 'ELIGIBLE');
    assert.equal(ast.diagnostics.filter((d) => d.severity === 'error').length, 0);
    assert.ok(prog.fragments.length >= 3);
    for (const frag of prog.fragments) {
      assert.equal(verifyPureEs2022Syntax(frag.code), true);
      assert.equal(frag.code.includes('<Text>'), false);
      assert.equal(frag.code.includes('<>'), false);
    }
    assert.ok(prog.dependencies.some((d) => d.toId === 'fn::doc::sharedTag' && d.kind === 'calls_helper'));
    assert.ok(prog.eventHandlers.length >= 1);
    assert.ok(isDeepStrictEqual(consumer.exportCanonicalAst(), ast));
    sess.dispose();
  });

  it('P02-04: guarantees deterministic compiler internal symbol hygiene without mutating literals, properties, or parameter shadowing', () => {
    const source = [
      ':::js',
      '// __rt and __scope comment must stay intact',
      'const __rt = 10;',
      'const __rt$iui0 = 20;',
      'const __scope = 5;',
      'const __docScope = 6;',
      'const __blockScope = 7;',
      'const __iui_scope_logic = 8;',
      'const __iui_unit = 9;',
      'const meta = { __rt: "__rt literal", __scope: "__scope literal" };',
      'function combine(__rt, __scope) {',
      '  return <Text>{String(__rt + __scope)}-{meta.__rt}</Text>;',
      '}',
      ':::',
      '<Card title="__rt"><Text>{__rt + __rt$iui0 + __scope + __docScope + __blockScope + __iui_scope_logic + __iui_unit}</Text>{combine(1, 2)}</Card>',
    ].join('\n');

    const sess = createCompilerSession({ sessionId: 's_p0204', messageId: 'm_p0204' }, registry);
    sess.pushBytes(utf8Enc.encode(source));
    sess.finish('EOF_NORMAL');

    const ast = sess.exportAstSnapshot();
    const prog = sess.exportProgramSnapshot();
    assert.equal(ast.completionStatus, 'COMMITTED');
    assert.equal(ast.executionEligibility, 'ELIGIBLE');

    const logicFrag = prog.fragments.find((f) => f.kind === 'scope_logic')!;
    assert.ok(logicFrag);
    assert.equal(verifyPureEs2022Syntax(logicFrag.code), true);
    // __rt and __rt$iui0 were used by user, so compiler must deterministically escalate to __rt$iui1!
    assert.ok(logicFrag.code.includes('__rt$iui1'));
    assert.ok(logicFrag.code.includes('__scope$iui0'));
    assert.ok(logicFrag.code.includes('__docScope$iui0'));
    assert.ok(logicFrag.code.includes('__iui_scope_logic$iui0'));
    // String literals, comments, object keys, and user parameters remain 100% untouched
    assert.ok(logicFrag.code.includes('{ __rt: "__rt literal", __scope: "__scope literal" }'));
    assert.ok(logicFrag.code.includes('function combine(__rt, __scope)'));
    assert.ok(logicFrag.code.includes('__rt$iui1.createElement("Text"'));
    sess.dispose();

    // Undeclared direct access to `__rt` runtime bridge must remain blocked by IUI-E301
    const leakAttempt = createCompilerSession({ sessionId: 's_noleak', messageId: 'm_noleak' }, registry);
    leakAttempt.pushBytes(utf8Enc.encode(':::js\nconst stolen = __rt;\n:::\n<Text>x</Text>'));
    leakAttempt.finish('EOF_NORMAL');
    const leakAst = leakAttempt.exportAstSnapshot();
    assert.ok(leakAst.diagnostics.some((d) => d.code === 'IUI-E301'));
    assert.equal(leakAttempt.exportProgramSnapshot().fragments.length, 0);
    leakAttempt.dispose();
  });

  it('Section 9: isolates post-lowering codegen syntax failures with structured metadata while preserving prior and subsequent healthy blocks', () => {
    const multiBlockSource = [
      ':::js',
      'const ok1 = state(1);',
      ':::',
      '<Button key="btn-1" onClick={() => { ok1.value = ok1.value + 1; }}>工具一正常</Button>',
      ':::js',
      'const brokenVal = 42;',
      ':::',
      '<Text>{brokenVal}</Text>',
      ':::js',
      'const ok3 = state(9);',
      ':::',
      '<Card key="card-3" title="工具三正常"><Text>{ok3.value}</Text></Card>',
    ].join('\n');

    const sess = createCompilerSession(
      {
        sessionId: 's_iso',
        messageId: 'm_iso',
        debugCodegenCorruptHook: ({ fragmentId, generatedCode }) => {
          if (fragmentId === 'frag::block:ui-2/js:2') {
            return `${generatedCode} ??? SYNTAX_CORRUPTION`;
          }
          return generatedCode;
        },
      },
      registry,
    );
    const consumer = new BlockPatchConsumer({ expectedSessionId: 's_iso', expectedMessageId: 'm_iso' });
    for (const c of sliceFixed(utf8Enc.encode(multiBlockSource), 48)) {
      const d = sess.pushBytes(c);
      if (d.envelope) consumer.applyEnvelope(d.envelope);
    }
    const fin = sess.finish('EOF_NORMAL');
    if (fin.envelope) consumer.applyEnvelope(fin.envelope);

    const ast = sess.exportAstSnapshot();
    const prog = sess.exportProgramSnapshot();

    // 1. Structured diagnostic emitted with all required Section 9 fields
    const cgDiag = ast.diagnostics.find(
      (d) => d.detail?.failureCategory === 'GENERATED_CODE_VERIFICATION_ERROR',
    );
    assert.ok(cgDiag, 'Expected structured GENERATED_CODE_VERIFICATION_ERROR diagnostic');
    assert.equal(cgDiag.code, 'IUI-E401');
    assert.equal(cgDiag.detail?.diagnosticCode, 'IUI-E401');
    assert.equal(cgDiag.detail?.affectedBlock, 'block:ui-2');
    assert.equal(cgDiag.detail?.fragmentId, 'frag::block:ui-2/js:2');
    assert.equal(cgDiag.detail?.compilationStage, 'ES2022_CODEGEN_VERIFY');
    assert.equal(cgDiag.detail?.recoveryAction, 'isolate_block');
    assert.ok(typeof cgDiag.detail?.observableInternalReason === 'string');

    // 2. Failed JS block is REJECTED + BLOCKED_INVALID, zero empty/corrupted fragment emitted, zero Markdown leakage
    const js2 = ast.children[2];
    assert.equal(js2.type, 'JavaScriptBlock');
    assert.equal(js2.completionStatus, 'REJECTED');
    assert.equal(js2.executionEligibility, 'BLOCKED_INVALID');
    assert.equal(prog.fragments.some((f) => f.fragmentId === 'frag::block:ui-2/js:2'), false);
    assert.equal(ast.children.some((c) => c.type === 'Markdown'), false);

    // 3. Prior healthy block (block:ui-1) AND subsequent healthy block (block:ui-3) remain COMMITTED + ELIGIBLE
    assert.equal(ast.children[0].completionStatus, 'COMMITTED');
    assert.equal(ast.children[1].completionStatus, 'COMMITTED');
    assert.equal(ast.children[1].executionEligibility, 'ELIGIBLE');
    assert.equal(ast.children[4].completionStatus, 'COMMITTED');
    assert.equal(ast.children[5].completionStatus, 'COMMITTED');
    assert.equal(ast.children[5].executionEligibility, 'ELIGIBLE');
    assert.ok(prog.fragments.some((f) => f.scopeId === 'block:ui-1'));
    assert.ok(prog.fragments.some((f) => f.scopeId === 'block:ui-3'));
    assert.ok(isDeepStrictEqual(consumer.exportCanonicalAst(), ast));
    sess.dispose();

    // 4. Genuine UNRECOVERABLE_INFRASTRUCTURE_ERROR must NOT be silently swallowed
    const infraSess = createCompilerSession(
      {
        sessionId: 's_infra',
        messageId: 'm_infra',
        debugCodegenCorruptHook: () => {
          const fatal = new Error('Simulated host OOM / infrastructure abort') as Error & {
            failureCategory: string;
          };
          fatal.failureCategory = 'UNRECOVERABLE_INFRASTRUCTURE_ERROR';
          throw fatal;
        },
      },
      registry,
    );
    assert.throws(
      () => infraSess.pushBytes(utf8Enc.encode(':::js\nconst a = 1;\n:::\n')),
      /Simulated host OOM/,
    );
    infraSess.dispose();
  });
});
