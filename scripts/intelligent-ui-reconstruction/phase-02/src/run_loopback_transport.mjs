/**
 * Phase 02 Real Local HTTP + SSE + TCP Loopback Transport Verification Suite (Section 23).
 *
 * Measures exact multi-layer byte accounting over real OS TCP loopback sockets (`127.0.0.1`):
 *   1. `sourceInputBytes`          (raw UTF-8 input bytes)
 *   2. `corePatchJsonBytes`        (`BlockPatchEnvelope` JSON UTF-8 payload bytes)
 *   3. `sseFramingOverheadBytes`   (`id: ...\nevent: patch\ndata: ...\n\n` framing bytes)
 *   4. `httpBodyReceivedBytes`     (HTTP response stream body bytes received)
 *   5. `serverTcpSocketBytesWritten` & `clientTcpSocketBytesRead` (real OS `net.Socket` wire bytes)
 *
 * Never conflates `JSON.stringify` byte length with real TCP wire bytes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
  runStreamingSseLoopbackClient,
  startCompilerLoopbackServer,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  collectEnvironmentMeta,
  PHASE02_RESULTS_DIR,
} from './common.mjs';
import { buildValidUnclosedStackPayload } from './run_streaming_demos.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

function sliceChunks(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) {
    out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  }
  return out;
}

function fitLogLogExponent(points) {
  const n = points.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const [x, y] of points) {
    const lx = Math.log(x);
    const ly = Math.log(Math.max(1, y));
    sumX += lx;
    sumY += ly;
    sumXY += lx * ly;
    sumXX += lx * lx;
  }
  const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
  return Number(slope.toFixed(4));
}

export async function runLoopbackTransportSuite(options = {}) {
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  const registry = loadFrozenComponentRegistry();
  const server = await startCompilerLoopbackServer({ registry });

  try {
    const scales = [
      { label: '1KiB', bytes: 1024, chunkSize: 256 },
      { label: '4KiB', bytes: 4096, chunkSize: 1024 },
      { label: '16KiB', bytes: 16384, chunkSize: 1024 },
      { label: '64KiB', bytes: 65536, chunkSize: 1024 },
      { label: '256KiB', bytes: 262144, chunkSize: 1024 },
    ];

    const scaleResults = [];
    for (const sc of scales) {
      const built = buildValidUnclosedStackPayload(sc.bytes);
      const chunks = sliceChunks(built.bytes, sc.chunkSize);

      const ref = createCompilerSession(
        { sessionId: `sess_lb_${sc.label}`, messageId: `msg_lb_${sc.label}` },
        registry,
      );
      ref.pushBytes(built.bytes);
      ref.finish('EOF_NORMAL');
      const expectedAst = ref.exportAstSnapshot();
      ref.dispose();

      const res = await runStreamingSseLoopbackClient({
        server,
        sessionId: `sess_lb_${sc.label}`,
        messageId: `msg_lb_${sc.label}`,
        chunks,
        pacedChunkAck: false,
      });

      const tb = res.transportBytes;
      const astEqual = isDeepStrictEqual(res.consumerAst, expectedAst);
      const layerOrderValid =
        tb.corePatchJsonBytes > 0 &&
        tb.sseFramingOverheadBytes > 0 &&
        tb.corePatchJsonBytes + tb.sseFramingOverheadBytes === tb.httpBodyReceivedBytes &&
        tb.clientTcpSocketBytesRead > tb.httpBodyReceivedBytes;

      scaleResults.push({
        scale: sc.label,
        sourceInputBytes: tb.sourceInputBytes,
        chunkSize: sc.chunkSize,
        chunkCount: res.chunkCount,
        envelopeCount: res.envelopeCount,
        corePatchJsonBytes: tb.corePatchJsonBytes,
        sseFramingOverheadBytes: tb.sseFramingOverheadBytes,
        httpBodyReceivedBytes: tb.httpBodyReceivedBytes,
        serverTcpSocketBytesWritten: tb.serverTcpSocketBytesWritten,
        clientTcpSocketBytesRead: tb.clientTcpSocketBytesRead,
        clientTcpSocketBytesWritten: tb.clientTcpSocketBytesWritten,
        wireToSourceRatio: Number((tb.clientTcpSocketBytesRead / tb.sourceInputBytes).toFixed(3)),
        patchJsonToSourceRatio: Number((tb.corePatchJsonBytes / tb.sourceInputBytes).toFixed(3)),
        consumerMatchesServerAst: astEqual,
        layerHierarchyValid: layerOrderValid,
        passed: astEqual && layerOrderValid,
      });
    }

    const s16 = scaleResults.find((x) => x.scale === '16KiB');
    const s64 = scaleResults.find((x) => x.scale === '64KiB');
    const s256 = scaleResults.find((x) => x.scale === '256KiB');
    const wireExponent = fitLogLogExponent([
      [s16.sourceInputBytes, s16.clientTcpSocketBytesRead],
      [s64.sourceInputBytes, s64.clientTcpSocketBytesRead],
      [s256.sourceInputBytes, s256.clientTcpSocketBytesRead],
    ]);
    const patchJsonExponent = fitLogLogExponent([
      [s16.sourceInputBytes, s16.corePatchJsonBytes],
      [s64.sourceInputBytes, s64.corePatchJsonBytes],
      [s256.sourceInputBytes, s256.corePatchJsonBytes],
    ]);

    const mixedSource =
      '实时选购助手：' +
      ':::js\nconst count = state(1);\nconst snap = resource("catalog.snapshot", { keyword: "水" });\n:::\n' +
      '<Button key="btn-early" onClick={() => { count.value = count.value + 1; }}>加一({count.value})</Button>\n' +
      '以下为继续生成的长段补充说明文本，证明客户端无需等待全文结束即可收到首个交互按钮程序与资源预取声明。'.repeat(6) +
      '\n<Card key="card-tail" title="尾部组件"><ResourceView resource={snap} fallbackText="加载中" /></Card>';
    const mixedBytes = utf8Enc.encode(mixedSource);

    const pacedChunks = sliceChunks(mixedBytes, 32);
    const pacedRes = await runStreamingSseLoopbackClient({
      server,
      sessionId: 'sess_lb_early_paced',
      messageId: 'msg_lb_early_paced',
      chunks: pacedChunks,
      pacedChunkAck: true,
    });

    const oneByteChunks = sliceChunks(mixedBytes, 1);
    const coalescedRes = await runStreamingSseLoopbackClient({
      server,
      sessionId: 'sess_lb_1b_coalesced',
      messageId: 'msg_lb_1b_coalesced',
      chunks: oneByteChunks,
      minCoalesceBytes: 64,
      pacedChunkAck: false,
    });

    const earlyDeliveryPassed =
      pacedRes.earlyDeliveryProof.receivedInteractiveProgramBeforeStreamEnd === true &&
      pacedRes.earlyDeliveryProof.firstInteractiveProgramChunkIndex !== null &&
      pacedRes.earlyDeliveryProof.firstInteractiveProgramChunkIndex < pacedChunks.length - 5 &&
      pacedRes.earlyDeliveryProof.firstResourcePrefetchChunkIndex !== null &&
      pacedRes.earlyDeliveryProof.firstResourcePrefetchChunkIndex < pacedChunks.length - 5 &&
      coalescedRes.envelopeCount < oneByteChunks.length / 4 &&
      coalescedRes.envelopeCount > 4 &&
      isDeepStrictEqual(pacedRes.consumerAst, coalescedRes.consumerAst);

    const allPassed =
      scaleResults.every((s) => s.passed) &&
      wireExponent < 1.15 &&
      patchJsonExponent < 1.15 &&
      earlyDeliveryPassed &&
      server.activeSessionCount() === 0;

    const report = {
      ...collectEnvironmentMeta(
        'node scripts/intelligent-ui-reconstruction/phase-02/src/run_loopback_transport.mjs',
      ),
      allPassed,
      protocolOverheadExplanation: {
        envelopeHeaderFields:
          'Each BlockPatchEnvelope carries fixed version/identity/hash header (~310 bytes UTF-8 JSON).',
        sseFramingOverhead:
          'Each SSE frame adds `id: <seq>\\nevent: patch\\ndata: <json>\\n\\n` (~30-35 bytes per frame).',
        httpAndTcpOverhead:
          'HTTP response headers + HTTP/1.1 chunked transfer-encoding hex length prefixes (`<hex>\\r\\n...\\r\\n`) account for the exact delta between `httpBodyReceivedBytes` and `clientTcpSocketBytesRead`.',
      },
      scaleSweep: scaleResults,
      scalingAnalysis_16KiB_to_256KiB: {
        ratio_64KiB_over_16KiB_tcpRead: Number(
          (s64.clientTcpSocketBytesRead / s16.clientTcpSocketBytesRead).toFixed(3),
        ),
        ratio_256KiB_over_64KiB_tcpRead: Number(
          (s256.clientTcpSocketBytesRead / s64.clientTcpSocketBytesRead).toFixed(3),
        ),
        fittedTcpWireExponent: wireExponent,
        fittedCorePatchJsonExponent: patchJsonExponent,
        historicalBaselineAComparison: {
          phase00BaselineA_256KB_cumulativeSerializedBytes:
            'Quadratic O(n^2) full-tree resends (>32 MiB cumulative serialized output at 256 KB)',
          phase02Incremental_256KiB_corePatchJsonBytes: s256.corePatchJsonBytes,
          phase02Incremental_256KiB_realClientTcpBytesRead: s256.clientTcpSocketBytesRead,
        },
      },
      earlyInteractiveAndCoalescingProof: {
        passed: earlyDeliveryPassed,
        paced32ByteStream: {
          totalChunks: pacedChunks.length,
          envelopeCount: pacedRes.envelopeCount,
          earlyDeliveryProof: pacedRes.earlyDeliveryProof,
          transportBytes: pacedRes.transportBytes,
        },
        singleByteWith64BCoalescing: {
          totalChunks: oneByteChunks.length,
          emittedEnvelopes: coalescedRes.envelopeCount,
          transportBytes: coalescedRes.transportBytes,
        },
      },
    };

    fs.mkdirSync(resultsDir, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDir, 'loopback-transport-report.json'),
      JSON.stringify(report, null, 2) + '\n',
      'utf8',
    );
    return report;
  } finally {
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const rep = await runLoopbackTransportSuite();
  console.log(
    JSON.stringify(
      {
        allPassed: rep.allPassed,
        scalingAnalysis_16KiB_to_256KiB: rep.scalingAnalysis_16KiB_to_256KiB,
        scaleSweep: rep.scaleSweep,
        earlyInteractiveAndCoalescingProof: rep.earlyInteractiveAndCoalescingProof,
      },
      null,
      2,
    ),
  );
  process.exit(rep.allPassed ? 0 : 1);
}
