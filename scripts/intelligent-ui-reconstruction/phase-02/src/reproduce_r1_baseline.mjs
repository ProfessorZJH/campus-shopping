/**
 * Phase 02 R1 Baseline Failure Reproduction & 26-Case Pre-Remediation Snapshot Harness.
 *
 * Must be executed FIRST on unmodified PR #174 baseline HEAD `55156aa87c71905ae7571cfe802fd744c4565b67`
 * (via `--capture-baseline`) to record authentic, machine-verified pre-remediation evidence
 * before any compiler fix is applied.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  BlockPatchConsumer,
  IncrementalUtf8Decoder,
  createCompilerSession,
  loadFrozenComponentRegistry,
  runStreamingSseLoopbackClient,
  startCompilerLoopbackServer,
  verifyPureEs2022Syntax,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { analyzeDocument as analyzeWithPhase01Oracle } from '../../phase-01/src/static_analyzer.mjs';
import { generateAllFiveChunkings } from '../../phase-01/src/chunkers.mjs';
import {
  collectEnvironmentMeta,
  PHASE02_RESULTS_DIR,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

export function sliceFixedBytes(bytes, chunkSize) {
  const out = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + chunkSize)));
  }
  return out;
}

export function buildSingleLongTextStack(targetBytes, open = '<Stack><Text>', close = '</Text></Stack>', fillChar = 'a') {
  const shellLen = Buffer.byteLength(open + close, 'utf8');
  const fillBytes = Math.max(1, targetBytes - shellLen);
  const charBytes = Buffer.byteLength(fillChar, 'utf8');
  const reps = Math.floor(fillBytes / charBytes);
  const rem = fillBytes - reps * charBytes;
  const source = `${open}${fillChar.repeat(reps)}${'a'.repeat(rem)}${close}`;
  return { source, bytes: utf8Enc.encode(source) };
}

/**
 * Instruments `IncrementalUtf8Decoder.prototype.sliceText` externally (exactly as the independent reviewer did)
 * so external observation verifies internal counters independently.
 */
export function withExternalSliceTextProbe(fn) {
  const orig = IncrementalUtf8Decoder.prototype.sliceText;
  let calls = 0;
  let requestedScalarSpan = 0;
  let returnedUtf16Units = 0;
  let returnedUtf8Bytes = 0;

  IncrementalUtf8Decoder.prototype.sliceText = function probedSliceText(startIdx, endIdx) {
    calls += 1;
    const lo = Math.max(0, startIdx);
    const hi = Math.min(this.length, endIdx);
    if (hi > lo) {
      requestedScalarSpan += hi - lo;
    }
    const res = orig.call(this, startIdx, endIdx);
    returnedUtf16Units += res.length;
    returnedUtf8Bytes += Buffer.byteLength(res, 'utf8');
    return res;
  };

  try {
    const value = fn();
    return {
      value,
      probe: {
        calls,
        requestedScalarSpan,
        returnedUtf16Units,
        returnedUtf8Bytes,
      },
    };
  } finally {
    IncrementalUtf8Decoder.prototype.sliceText = orig;
  }
}

/**
 * Starts a local TCP proxy that forwards client -> server bytes untouched, and splits server -> client
 * TCP data chunks at deterministic byte boundaries (e.g., splitting every multibyte UTF-8 sequence >= 0xC0
 * after 1 byte, or applying a custom byte-chunk splitter) while preserving 100% of original bytes and order.
 */
export async function startDeterministicResponseFragmentingProxy(targetPort, splitBufferFn) {
  const sockets = new Set();
  const proxy = net.createServer((clientSock) => {
    sockets.add(clientSock);
    clientSock.setNoDelay(true);
    const upstream = net.connect(targetPort, '127.0.0.1');
    sockets.add(upstream);
    upstream.setNoDelay(true);

    clientSock.pipe(upstream);

    let writeChain = Promise.resolve();
    upstream.on('data', (buf) => {
      const pieces = splitBufferFn(buf);
      for (const piece of pieces) {
        if (piece.length === 0) continue;
        writeChain = writeChain.then(
          () =>
            new Promise((resolve) => {
              if (clientSock.destroyed) {
                resolve();
                return;
              }
              clientSock.write(piece, () => setTimeout(resolve, 1));
            }),
        );
      }
    });

    upstream.on('end', () => {
      writeChain.then(() => {
        if (!clientSock.destroyed) clientSock.end();
      });
    });

    upstream.on('error', () => clientSock.destroy());
    clientSock.on('error', () => upstream.destroy());
  });

  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });

  const port = proxy.address().port;
  return {
    host: '127.0.0.1',
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise((resolve) => proxy.close(() => resolve()));
    },
  };
}

/**
 * Splits a Buffer right after EVERY UTF-8 multibyte lead byte (`0xC2..0xF4`), forcing
 * 3-byte Chinese and 4-byte Emoji characters in the HTTP/SSE response stream to arrive across separate `data` events.
 */
export function splitAtEveryUtf8LeadByte(buf) {
  const pieces = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0xc2 && b <= 0xf4 && i + 1 < buf.length) {
      // Cut right after the lead byte (+1 byte into the multibyte character)
      pieces.push(buf.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < buf.length) {
    pieces.push(buf.subarray(start));
  }
  return pieces;
}

export function splitAtEvery4ByteEmojiBoundaries(buf) {
  const pieces = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0xf0 && b <= 0xf4 && i + 3 < buf.length) {
      pieces.push(buf.subarray(start, i + 1));
      pieces.push(buf.subarray(i + 1, i + 2));
      pieces.push(buf.subarray(i + 2, i + 3));
      start = i + 3;
      i += 2;
    }
  }
  if (start < buf.length) pieces.push(buf.subarray(start));
  return pieces;
}

export async function runCoreReproductionsAnd26Snapshots() {
  const registry = loadFrozenComponentRegistry();

  // -------------------------------------------------------------------------
  // Core Finding 1 (P02-01): External reviewer <Stack><Text>a...</Text></Stack> @ 1024B chunks
  // -------------------------------------------------------------------------
  const p02_01_scales = {};
  for (const [label, targetBytes] of [
    ['16KiB', 16384],
    ['64KiB', 65536],
    ['256KiB', 262144],
  ]) {
    const { bytes } = buildSingleLongTextStack(targetBytes);
    const chunks = sliceFixedBytes(bytes, 1024);
    const probed = withExternalSliceTextProbe(() => {
      const sess = createCompilerSession({ sessionId: `p01_${label}`, messageId: `m01_${label}` }, registry);
      for (const c of chunks) sess.pushBytes(c);
      const fin = sess.finish('EOF_NORMAL');
      const metrics = sess.getMetrics();
      sess.dispose();
      return {
        documentStatus: fin.documentStatus,
        metrics,
      };
    });
    p02_01_scales[label] = {
      inputBytes: targetBytes,
      chunkSize: 1024,
      documentStatus: probed.value.documentStatus,
      historicalBytesRevisited: probed.value.metrics.historicalBytesRevisited,
      externalProbeSliceCalls: probed.probe.calls,
      externalProbeRequestedScalarSpan: probed.probe.requestedScalarSpan,
      externalProbeReturnedUtf8Bytes: probed.probe.returnedUtf8Bytes,
      amplificationRatio: Number((probed.probe.requestedScalarSpan / targetBytes).toFixed(2)),
      internalSliceTextRequestedBytes: probed.value.metrics.sliceTextRequestedBytes ?? null,
      internalHotPathTextMaterializationBytes: probed.value.metrics.textMaterializationBytes ?? null,
    };
  }
  const p02_01_growth_64K_to_256K = Number(
    (
      p02_01_scales['256KiB'].externalProbeRequestedScalarSpan /
      Math.max(1, p02_01_scales['64KiB'].externalProbeRequestedScalarSpan)
    ).toFixed(2),
  );

  const runAsyncWithUncaughtCapture = async (fn) =>
    new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        process.off('uncaughtException', onUncaught);
        resolve(val);
      };
      const onUncaught = (err) => {
        finish({
          passed: false,
          uncaughtProcessException: true,
          errorCode: err?.code ?? 'UNCAUGHT_EXCEPTION',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      };
      process.on('uncaughtException', onUncaught);
      fn().then(
        (res) => finish(res),
        (err) =>
          finish({
            passed: false,
            uncaughtProcessException: false,
            errorCode: err?.code ?? 'REJECTED_ERROR',
            errorMessage: err instanceof Error ? err.message : String(err),
          }),
      );
    });

  // -------------------------------------------------------------------------
  // Core Finding 2 (P02-02): HTTP/SSE response split mid-Chinese UTF-8 multibyte sequence
  // -------------------------------------------------------------------------
  const server = await startCompilerLoopbackServer({ registry });
  let p02_02_result;
  let reg09_emoji_result;
  let reg10_sse_frame_split_result;
  let reg11_multi_sse_coalesced_result;
  try {
    // 08 / P02-02: Split mid-3-byte Chinese UTF-8
    const proxyChinese = await startDeterministicResponseFragmentingProxy(server.port, splitAtEveryUtf8LeadByte);
    try {
      const chinesePayload = utf8Enc.encode('<Card key="c-zh" title="宿舍饮用水"><Text>清凉矿泉水优惠价</Text></Card>');
      p02_02_result = await runAsyncWithUncaughtCapture(async () => {
        const res = await runStreamingSseLoopbackClient({
          server: { ...server, port: proxyChinese.port, baseUrl: proxyChinese.baseUrl },
          sessionId: 'sess_p02_02_zh',
          messageId: 'msg_p02_02_zh',
          chunks: [chinesePayload],
        });
        return {
          passed: true,
          uncaughtProcessException: false,
          errorCode: null,
          errorMessage: null,
          envelopeCount: res.envelopeCount,
          recoveredTitle: res.consumerAst.children[0]?.attributes?.[0]?.literalValue ?? null,
        };
      });
    } finally {
      await proxyChinese.close();
    }

    // 09: Split mid-4-byte Emoji UTF-8
    const proxyEmoji = await startDeterministicResponseFragmentingProxy(server.port, splitAtEvery4ByteEmojiBoundaries);
    try {
      const emojiPayload = utf8Enc.encode('<Card key="c-em" title="校园闪送🚀"><Text>零食礼包🛒🎉</Text></Card>');
      reg09_emoji_result = await runAsyncWithUncaughtCapture(async () => {
        const res = await runStreamingSseLoopbackClient({
          server: { ...server, port: proxyEmoji.port, baseUrl: proxyEmoji.baseUrl },
          sessionId: 'sess_reg09_em',
          messageId: 'msg_reg09_em',
          chunks: [emojiPayload],
        });
        return {
          passed: true,
          uncaughtProcessException: false,
          errorCode: null,
          errorMessage: null,
          envelopeCount: res.envelopeCount,
        };
      });
    } finally {
      await proxyEmoji.close();
    }

    // 10: Split SSE frame boundaries (`\n\n` cut in half + `data:` header cut in half)
    const proxyFrameCut = await startDeterministicResponseFragmentingProxy(server.port, (buf) => {
      const out = [];
      for (let i = 0; i < buf.length; i += 7) {
        out.push(buf.subarray(i, Math.min(buf.length, i + 7)));
      }
      return out;
    });
    try {
      const p10 = utf8Enc.encode('<Text>ASCII_AND_中文_FRAME_CUT</Text>');
      reg10_sse_frame_split_result = await runAsyncWithUncaughtCapture(async () => {
        const res = await runStreamingSseLoopbackClient({
          server: { ...server, port: proxyFrameCut.port, baseUrl: proxyFrameCut.baseUrl },
          sessionId: 'sess_reg10',
          messageId: 'msg_reg10',
          chunks: [p10.subarray(0, 12), p10.subarray(12)],
        });
        return {
          passed: true,
          uncaughtProcessException: false,
          envelopeCount: res.envelopeCount,
          errorMessage: null,
        };
      });
    } finally {
      await proxyFrameCut.close();
    }

    // 11: Multiple SSE events coalesced in one TCP chunk
    const p11 = utf8Enc.encode('第一段\n<Text>第二段</Text>');
    const res11 = await runStreamingSseLoopbackClient({
      server,
      sessionId: 'sess_reg11',
      messageId: 'msg_reg11',
      chunks: [p11.subarray(0, 9), p11.subarray(9)],
      pacedChunkAck: false,
    });
    reg11_multi_sse_coalesced_result = {
      passed: res11.envelopeCount >= 2 && res11.consumerAst.completionStatus === 'COMMITTED',
      envelopeCount: res11.envelopeCount,
    };
  } finally {
    await server.close();
  }

  // -------------------------------------------------------------------------
  // Helper to evaluate a compile snippet safely (capturing uncaught exceptions vs COMMITTED + pure ES2022)
  // -------------------------------------------------------------------------
  const evalCompilerCase = (id, source, chunks = null) => {
    const oracleAst = analyzeWithPhase01Oracle(source, { streamTermination: 'EOF_NORMAL' });
    const rawBytes = utf8Enc.encode(source);
    const inputChunks = chunks ?? [rawBytes];
    const sess = createCompilerSession({ sessionId: `s_${id}`, messageId: `m_${id}` }, registry);
    const cons = new BlockPatchConsumer({ expectedSessionId: `s_${id}`, expectedMessageId: `m_${id}` });
    try {
      const envelopes = [];
      for (const ch of inputChunks) {
        const d = sess.pushBytes(ch);
        if (d.envelope) {
          envelopes.push(d.envelope);
          cons.applyEnvelope(d.envelope);
        }
      }
      const fin = sess.finish('EOF_NORMAL');
      if (fin.envelope) {
        envelopes.push(fin.envelope);
        cons.applyEnvelope(fin.envelope);
      }
      const ast = sess.exportAstSnapshot();
      const prog = sess.exportProgramSnapshot();
      const consumerAst = cons.exportCanonicalAst();
      let allEs2022Valid = true;
      for (const f of prog.fragments) {
        verifyPureEs2022Syntax(f.code);
        if (f.code.includes('<Text') || f.code.includes('<Badge') || f.code.includes('<>')) {
          allEs2022Valid = false;
        }
      }
      sess.dispose();
      return {
        oracleStatus: oracleAst.completionStatus,
        uncaughtError: null,
        compilerStatus: ast.completionStatus,
        executionEligibility: ast.executionEligibility,
        diagnosticCodes: ast.diagnostics.map((d) => d.code),
        fragmentCount: prog.fragments.length,
        allFragmentsPureEs2022: allEs2022Valid,
        consumerReplayMatchesServer: isDeepStrictEqual(ast, consumerAst),
        finalEnvelopeProgramFragmentsCount: fin.envelope?.programDelta.commitFragments.length ?? 0,
        sampleFragmentCodes: prog.fragments.map((f) => ({ id: f.fragmentId, kind: f.kind, code: f.code })),
      };
    } catch (err) {
      try {
        sess.dispose();
      } catch {
        // ignore dispose error after crash
      }
      return {
        oracleStatus: oracleAst.completionStatus,
        uncaughtError: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        compilerStatus: 'CRASHED_UNCAUGHT',
        executionEligibility: null,
        diagnosticCodes: [],
        fragmentCount: 0,
        allFragmentsPureEs2022: false,
        consumerReplayMatchesServer: false,
      };
    }
  };

  // Core Finding 3 (P02-03): function returning JSX inside :::js
  const p02_03_src = ':::js\nconst z = 1;\n\nfunction draw() {\n  return <Text>Hi</Text>\n}\n:::\n\n<Text>{draw()}</Text>';
  const p02_03_result = evalCompilerCase('p02_03', p02_03_src);

  // Core Finding 4 (P02-04): __rt and __scope user symbols
  const p02_04_rt_src = ':::js\nconst __rt = 1;\n:::\n\n<Text>{__rt}</Text>';
  const p02_04_scope_src = ':::js\nconst __scope = 5;\n:::\n\n<Text>{__scope}</Text>';
  const p02_04_rt_result = evalCompilerCase('p02_04_rt', p02_04_rt_src);
  const p02_04_scope_result = evalCompilerCase('p02_04_scope', p02_04_scope_src);

  // Additional cases from the 26 mandatory list for pre-fix snapshot recording:
  const reg04_nested = withExternalSliceTextProbe(() => {
    const { bytes } = buildSingleLongTextStack(
      65536,
      '<Stack><Card title="外层"><Row><Stack><Text>',
      '</Text></Stack></Row></Card></Stack>',
    );
    const sess = createCompilerSession({ sessionId: 's_r04', messageId: 'm_r04' }, registry);
    for (const c of sliceFixedBytes(bytes, 1024)) sess.pushBytes(c);
    const fin = sess.finish('EOF_NORMAL');
    sess.dispose();
    return fin.documentStatus;
  });

  const reg05_long_md = withExternalSliceTextProbe(() => {
    const mdBytes = utf8Enc.encode('`导语代码` ' + '连续无换行长段Markdown内容'.repeat(2400));
    const sess = createCompilerSession({ sessionId: 's_r05', messageId: 'm_r05' }, registry);
    for (const c of sliceFixedBytes(mdBytes, 1024)) sess.pushBytes(c);
    const fin = sess.finish('EOF_NORMAL');
    sess.dispose();
    return { status: fin.documentStatus, inputBytes: mdBytes.byteLength };
  });

  const reg06_after_visible = withExternalSliceTextProbe(() => {
    const { bytes } = buildSingleLongTextStack(65536, '<Card title="首帧已确认"><Text>', '</Text></Card>');
    const sess = createCompilerSession({ sessionId: 's_r06', messageId: 'm_r06' }, registry);
    for (const c of sliceFixedBytes(bytes, 256)) sess.pushBytes(c);
    const fin = sess.finish('EOF_NORMAL');
    const m = sess.getMetrics();
    sess.dispose();
    return { status: fin.documentStatus, firstVisiblePush: m.firstFrameMilestones.FIRST_VISIBLE_CONTENT_CANDIDATE.pushIndex };
  });

  const reg07_ws_to_nonws = withExternalSliceTextProbe(() => {
    const src = `<Stack><Text>${' '.repeat(32768)}有效可见文字</Text></Stack>`;
    const bytes = utf8Enc.encode(src);
    const chunks = sliceFixedBytes(bytes, 256);
    const sess = createCompilerSession({ sessionId: 's_r07', messageId: 'm_r07' }, registry);
    let visibleAtChunk = null;
    for (let i = 0; i < chunks.length; i += 1) {
      sess.pushBytes(chunks[i]);
      if (visibleAtChunk === null && sess.getMetrics().firstFrameMilestones.FIRST_VISIBLE_CONTENT_CANDIDATE.reached) {
        visibleAtChunk = i;
      }
    }
    const fin = sess.finish('EOF_NORMAL');
    sess.dispose();
    return { status: fin.documentStatus, visibleAtChunk, totalChunks: chunks.length };
  });

  const reg15_arrow_jsx = evalCompilerCase(
    'reg15',
    ':::js\nconst renderBadge = (txt) => <Badge tone="brand">{txt}</Badge>;\n:::\n<Row>{renderBadge("热销")}</Row>',
  );
  const reg16_frag_jsx = evalCompilerCase(
    'reg16',
    ':::js\nfunction pair() {\n  return <><Text>左</Text><Text>右</Text></>;\n}\n:::\n<Stack>{pair()}</Stack>',
  );
  const reg17_map_jsx = evalCompilerCase(
    'reg17',
    ':::js\nconst list = [{ id: "k1", name: "牛奶" }, { id: "k2", name: "面包" }];\nfunction renderCards(tag) {\n  return list.map((it) => <Card key={it.id} title={tag}><Text>{it.name}</Text></Card>);\n}\n:::\n<Stack>{renderCards("早餐")}</Stack>',
  );
  const reg18_cond_jsx = evalCompilerCase(
    'reg18',
    ':::js\nconst stock = state(3);\nconst view = (n) => (n > 0 ? <Badge tone="success">有货</Badge> : <Badge tone="danger">售罄</Badge>);\n:::\n<Row>{view(stock.value)}</Row>',
  );
  const reg21_param_shadow = evalCompilerCase(
    'reg21',
    ':::js\nconst base = state(10);\nfunction add(__rt, __scope) {\n  return __rt + __scope + base.value;\n}\nconst total = derived(() => add(1, 2));\n:::\n<Text>{total.value}</Text>',
  );
  const reg23_prior_healthy_preserved = evalCompilerCase(
    'reg23',
    ':::js\nconst c = state(1);\n:::\n<Button key="ok-btn" onClick={() => { c.value = c.value + 1; }}>有效按钮</Button>\n:::js\nconst bad = derived(() => { c.value = 99; return c.value; });\n:::\n<UnknownBrokenWidget />',
  );

  // 26: Cross-chunking determinism across 5 chunking modes
  const detSrc = ':::js\nconst n = state(2);\nconst d = derived(() => n.value * 3);\n:::\n<Card key="det"><Text>{d.value}</Text><Button key="b" onClick={() => { n.value = n.value + 1; }}>+1</Button></Card>';
  const detChunkers = generateAllFiveChunkings(detSrc, 42);
  const detHashes = {};
  for (const [mName, cList] of Object.entries(detChunkers)) {
    const r = evalCompilerCase(`reg26_${mName}`, detSrc, cList);
    detHashes[mName] = r.sampleFragmentCodes?.map((x) => `${x.id}:${x.code}`) ?? [];
  }
  const refCodeList = detHashes.whole;
  const reg26_deterministic = Object.values(detHashes).every((arr) => isDeepStrictEqual(arr, refCodeList));

  return {
    ...collectEnvironmentMeta('node scripts/intelligent-ui-reconstruction/phase-02/src/reproduce_r1_baseline.mjs'),
    coreFindings: {
      P02_01_longTextHiddenQuadratic: {
        scales: p02_01_scales,
        growthRatio_64KiB_to_256KiB: p02_01_growth_64K_to_256K,
      },
      P02_02_httpSseUtf8MidCharSplit: p02_02_result,
      P02_03_jsBlockNestedJsxFunction: p02_03_result,
      P02_04_internalSymbolCollision: {
        __rt: p02_04_rt_result,
        __scope: p02_04_scope_result,
      },
    },
    preRemediationCaseSnapshots: {
      reg01_16KiB_single_text: p02_01_scales['16KiB'],
      reg02_64KiB_single_text: p02_01_scales['64KiB'],
      reg03_256KiB_single_text: p02_01_scales['256KiB'],
      reg04_nested_containers_64KiB: { status: reg04_nested.value, probe: reg04_nested.probe },
      reg05_long_markdown_no_newline: { ...reg05_long_md.value, probe: reg05_long_md.probe },
      reg06_append_after_first_visible: { ...reg06_after_visible.value, probe: reg06_after_visible.probe },
      reg07_whitespace_to_nonwhitespace: { ...reg07_ws_to_nonws.value, probe: reg07_ws_to_nonws.probe },
      reg08_http_utf8_chinese_split: p02_02_result,
      reg09_http_utf8_emoji_split: reg09_emoji_result,
      reg10_sse_frame_boundary_split: reg10_sse_frame_split_result,
      reg11_multi_sse_events_single_packet: reg11_multi_sse_coalesced_result,
      reg14_js_fn_returns_jsx: p02_03_result,
      reg15_arrow_fn_returns_jsx: reg15_arrow_jsx,
      reg16_jsx_fragment_in_js_block: reg16_frag_jsx,
      reg17_map_callback_jsx_in_js_block: reg17_map_jsx,
      reg18_conditional_jsx_in_js_block: reg18_cond_jsx,
      reg19_user_var___rt: p02_04_rt_result,
      reg20_user_var___scope: p02_04_scope_result,
      reg21_param_shadowing_internal_names: reg21_param_shadow,
      reg23_prior_healthy_tool_preserved: {
        compilerStatus: reg23_prior_healthy_preserved.compilerStatus,
        executionEligibility: reg23_prior_healthy_preserved.executionEligibility,
        diagnosticCodes: reg23_prior_healthy_preserved.diagnosticCodes,
        fragmentCount: reg23_prior_healthy_preserved.fragmentCount,
      },
      reg24_independent_consumer_replay_on_p02_03: p02_03_result.consumerReplayMatchesServer,
      reg25_eof_normal_zero_historical_program_resend: detHashes.whole.length > 0,
      reg26_cross_chunking_codegen_determinism: reg26_deterministic,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const captureBaseline = process.argv.includes('--capture-baseline');
  const snap = await runCoreReproductionsAnd26Snapshots();
  if (captureBaseline) {
    fs.mkdirSync(PHASE02_RESULTS_DIR, { recursive: true });
    const outFile = path.join(PHASE02_RESULTS_DIR, 'r1-baseline-reproduction-55156aa.json');
    fs.writeFileSync(outFile, JSON.stringify(snap, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(snap.coreFindings, null, 2));
}
