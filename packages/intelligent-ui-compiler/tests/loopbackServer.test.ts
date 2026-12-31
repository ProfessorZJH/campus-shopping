import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createCompilerSession,
  runStreamingSseLoopbackClient,
  startCompilerLoopbackServer,
} from '../src/index.js';

const enc = new TextEncoder();

describe('Resident Local HTTP + SSE Loopback Compiler Service & TCP Byte Accounting', () => {
  it('delivers early interactive UI program patches over real TCP/HTTP/SSE before upstream generation completes', async () => {
    const server = await startCompilerLoopbackServer();
    try {
      const chunks = [
        enc.encode('欢迎选购耳机'),
        enc.encode(':::js\nconst qty = state(1);\n:::'),
        enc.encode('<Button onClick={() => { qty.value = qty.value + 1; }}>加购</Button>'),
        enc.encode('后续还在继续生成的长文本说明第一部分...'),
        enc.encode('后续还在继续生成的长文本说明第二部分...'),
        enc.encode('<Card title="第二个块"><Text>末尾卡片</Text></Card>'),
      ];

      // Compare against direct in-process reference session
      const direct = createCompilerSession({
        sessionId: 'sess_loopback_1',
        messageId: 'msg_loopback_1',
      });
      for (const c of chunks) direct.pushBytes(c);
      direct.finish('EOF_NORMAL');
      const expectedAst = direct.exportAstSnapshot();
      direct.dispose();

      const res = await runStreamingSseLoopbackClient({
        server,
        sessionId: 'sess_loopback_1',
        messageId: 'msg_loopback_1',
        chunks,
        pacedChunkAck: true,
      });

      assert.equal(res.earlyDeliveryProof.receivedInteractiveProgramBeforeStreamEnd, true);
      assert.equal(res.earlyDeliveryProof.firstInteractiveProgramChunkIndex, 2);
      assert.equal(res.earlyDeliveryProof.firstPreviewStructureChunkIndex, 0);

      // Verify multi-layer byte accounting hierarchy:
      // corePatchJsonBytes < httpBodyReceivedBytes (due to SSE framing) <= clientTcpSocketBytesRead (due to HTTP headers + chunked framing)
      assert.ok(res.transportBytes.sourceInputBytes > 0);
      assert.ok(res.transportBytes.corePatchJsonBytes > 0);
      assert.ok(res.transportBytes.sseFramingOverheadBytes > 0);
      assert.equal(
        res.transportBytes.corePatchJsonBytes + res.transportBytes.sseFramingOverheadBytes,
        res.transportBytes.httpBodyReceivedBytes,
      );
      assert.ok(
        res.transportBytes.clientTcpSocketBytesRead > res.transportBytes.httpBodyReceivedBytes,
      );
      assert.deepEqual(res.consumerAst, expectedAst);
      assert.equal(server.activeSessionCount(), 0);
    } finally {
      await server.close();
    }
  });
});
