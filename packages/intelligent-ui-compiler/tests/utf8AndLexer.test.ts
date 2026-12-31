import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BlockPatchConsumer,
  createCompilerSession,
} from '../src/index.js';

const enc = new TextEncoder();

describe('Incremental UTF-8 Decoder & Persistent Lexical State Machine', () => {
  it('decodes split multibyte CJK, 4-byte Emoji, combining marks, BOM, and CRLF across 1-byte chunks', () => {
    const text = '\uFEFF你好👋🏽e\u0301\r\n<Card title="价格¥99">\r\n  <Text>完成✅</Text>\r\n</Card>';
    const raw = enc.encode(text);

    const sWhole = createCompilerSession({ sessionId: 's_utf8_w', messageId: 'm_utf8' });
    sWhole.pushBytes(raw);
    sWhole.finish('EOF_NORMAL');
    const wholeAst = sWhole.exportAstSnapshot();

    const sByte = createCompilerSession({ sessionId: 's_utf8_b', messageId: 'm_utf8' });
    const consumer = new BlockPatchConsumer({ expectedSessionId: 's_utf8_b', expectedMessageId: 'm_utf8' });
    let sawIncompleteUtf8Holdback = false;

    for (let i = 0; i < raw.length; i += 1) {
      // Interleave 0-byte heartbeat chunks
      if (i % 7 === 0) {
        const hb = sByte.pushBytes(new Uint8Array(0));
        assert.equal(hb.envelope, null);
      }
      const delta = sByte.pushBytes(raw.subarray(i, i + 1));
      if (delta.pendingTailKind === 'UTF8_INCOMPLETE_SEQUENCE') {
        sawIncompleteUtf8Holdback = true;
      }
      if (delta.envelope) {
        consumer.applyEnvelope(delta.envelope);
      }
    }
    const fin = sByte.finish('EOF_NORMAL');
    if (fin.envelope) consumer.applyEnvelope(fin.envelope);

    assert.equal(sawIncompleteUtf8Holdback, true);
    assert.equal(wholeAst.sourceMeta.hasBom, true);
    assert.equal(wholeAst.sourceMeta.lineEndingStyle, 'crlf');
    assert.deepEqual(sByte.exportAstSnapshot(), wholeAst);
    assert.deepEqual(consumer.exportCanonicalAst(), wholeAst);

    sWhole.dispose();
    sByte.dispose();
  });

  it('rejects invalid UTF-8 lead/overlong bytes and NUL (0x00) with IUI-E101 without crashing', () => {
    const s1 = createCompilerSession({ sessionId: 's_bad_utf8', messageId: 'm_bad_utf8' });
    s1.pushBytes(new Uint8Array([0x41, 0xff, 0x42, 0x00, 0x43]));
    s1.finish('EOF_NORMAL');
    const ast1 = s1.exportAstSnapshot();
    const e101Count = ast1.diagnostics.filter((d) => d.code === 'IUI-E101').length;
    assert.ok(e101Count >= 2, `Expected >=2 IUI-E101 diagnostics, got ${e101Count}`);
    s1.dispose();

    // Truncated 2-byte prefix of 3-byte CJK at EOF_NORMAL -> IUI-E101
    const s2 = createCompilerSession({ sessionId: 's_trunc_utf8', messageId: 'm_trunc_utf8' });
    const dStream = s2.pushBytes(new Uint8Array([0xe9, 0xa2]));
    assert.equal(dStream.pendingTailKind, 'UTF8_INCOMPLETE_SEQUENCE');
    s2.finish('EOF_NORMAL');
    const ast2 = s2.exportAstSnapshot();
    assert.ok(ast2.diagnostics.some((d) => d.code === 'IUI-E101'));
    assert.equal(ast2.completionStatus, 'REJECTED');
    s2.dispose();
  });

  it('prevents Phase 01 R1 premature error regressions on <But, <Slider min={0} /, and :::js scope=', () => {
    for (const prefix of ['<But', '<Slider min={0} /', ':::js scope=']) {
      const s = createCompilerSession({ sessionId: `s_pre_${prefix.length}`, messageId: 'm_pre' });
      s.pushBytes(enc.encode(prefix));
      const snap = s.exportAstSnapshot();
      const errors = snap.diagnostics.filter((d) => d.severity === 'error');
      assert.equal(errors.length, 0, `Prefix "${prefix}" emitted premature errors: ${JSON.stringify(errors)}`);
      s.dispose();
    }

    // Complete invalid structures MUST still be rejected immediately
    const sBad = createCompilerSession({ sessionId: 's_bad_comp', messageId: 'm_bad_comp' });
    sBad.pushBytes(enc.encode('<UnknownWidget />'));
    const snapBad = sBad.exportAstSnapshot();
    assert.ok(snapBad.diagnostics.some((d) => d.code === 'IUI-E203'));
    sBad.dispose();
  });

  it('handles ::: inside strings, template literals, comments, fenced code, inline code, and JSX >/< comparisons', () => {
    const doc = [
      '示例代码 `<Button>:::js</Button>` 与围栏：\n',
      '```jsx\n:::js\nconst fake = 1;\n:::\n<UnknownInFence />\n```\n',
      ':::js\n',
      'const label = "a:::b";\n',
      'const tpl = `x:::${1 < 2 ? ":::ok" : "no"}`;\n',
      '// line comment with :::\n',
      '/* block\n:::\ncomment */\n',
      'const score = state(80);\n',
      ':::\n',
      '<Card title={score.value > 50 && score.value < 100 ? "达标" : "待定"}><Text>{tpl}</Text></Card>',
    ].join('');

    const s = createCompilerSession({ sessionId: 's_lex_edge', messageId: 'm_lex_edge' });
    const raw = enc.encode(doc);
    for (let i = 0; i < raw.length; i += 3) {
      s.pushBytes(raw.subarray(i, Math.min(raw.length, i + 3)));
    }
    s.finish('EOF_NORMAL');
    const ast = s.exportAstSnapshot();
    assert.equal(ast.diagnostics.filter((d) => d.severity === 'error').length, 0);
    assert.equal(ast.completionStatus, 'COMMITTED');
    assert.equal(ast.executionEligibility, 'ELIGIBLE');
    assert.equal(ast.children.length, 3);
    assert.equal(ast.children[0].type, 'Markdown');
    assert.equal(ast.children[1].type, 'JavaScriptBlock');
    assert.equal(ast.children[2].type, 'JSXElement');
    s.dispose();
  });
});
