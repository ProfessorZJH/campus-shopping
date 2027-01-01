import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CompilerLifecycleError,
  DEFAULT_RESOURCE_LIMITS,
  createCompilerSession,
  getRegistryDiskLoadCount,
  loadFrozenComponentRegistry,
} from '../src/index.js';

const enc = new TextEncoder();

describe('CompilerSession Lifecycle, 100-Session Isolation & Resource Limits', () => {
  it('enforces idempotent finish, conflicting finish rejection, post-finish push rejection, and post-dispose lockout', () => {
    const registry = loadFrozenComponentRegistry();
    const loadsBefore = getRegistryDiskLoadCount();

    const s = createCompilerSession(
      { sessionId: 'sess_life_1', messageId: 'msg_life_1' },
      registry,
    );
    s.pushBytes(enc.encode('<Text>你好</Text>'));

    const f1 = s.finish('EOF_NORMAL');
    assert.equal(f1.state, 'EOF_NORMAL');
    assert.notEqual(f1.envelope, null);

    // Idempotent repeat finish with identical reason
    const f2 = s.finish('EOF_NORMAL');
    assert.equal(f2.state, 'EOF_NORMAL');
    assert.equal(f2.envelope, null);

    // Conflicting finish reason rejected
    assert.throws(
      () => s.finish('EOF_ABORTED_NETWORK'),
      (err: unknown) => err instanceof CompilerLifecycleError && err.code === 'COMPILER_FINISH_CONFLICT',
    );

    // Post-finish pushBytes rejected deterministically
    assert.throws(
      () => s.pushBytes(enc.encode('more')),
      (err: unknown) =>
        err instanceof CompilerLifecycleError && err.code === 'COMPILER_SESSION_ALREADY_FINISHED',
    );

    s.dispose();
    assert.equal(s.isDisposed, true);
    // Double dispose is safe no-op
    s.dispose();

    // Post-dispose usage rejected
    assert.throws(
      () => s.getMetrics(),
      (err: unknown) => err instanceof CompilerLifecycleError && err.code === 'COMPILER_SESSION_DISPOSED',
    );

    assert.equal(getRegistryDiskLoadCount(), loadsBefore, 'Frozen registry must not reload from disk');
  });

  it('guarantees strict zero-bleed isolation across 100 interleaved sessions sharing symbol names and localKeys', () => {
    const sessions = Array.from({ length: 100 }, (_, idx) => {
      const s = createCompilerSession({
        sessionId: `sess_iso_${idx}`,
        messageId: `msg_iso_${idx}`,
        conversationId: `conv_iso_${idx % 10}`,
        tenantId: `tenant_${idx % 5}`,
      });
      return { idx, session: s };
    });

    // Interleave chunk 1 across all 100 sessions (same state name `budget`, same localKey `"k1"`, distinct private token)
    for (const { idx, session } of sessions) {
      const c1 = `私有前缀_${idx}\n:::js\nconst budget = state(${idx * 100});\nconst secret_${idx} = resource("catalog.snapshot", { keyword: "item_${idx}" });\n`;
      session.pushBytes(enc.encode(c1));
    }

    // Interleave chunk 2 across all 100 sessions in reverse order
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      const { idx, session } = sessions[i];
      const c2 = `:::\n<Card key="k1" title="标题_${idx}"><Slider key="s1" bind={budget} min={0} max={10000} /></Card>`;
      session.pushBytes(enc.encode(c2));
    }

    for (const { idx, session } of sessions) {
      session.finish('EOF_NORMAL');
      const ast = session.exportAstSnapshot();
      const prog = session.exportProgramSnapshot();

      assert.equal(ast.completionStatus, 'COMMITTED');
      assert.equal(prog.sessionId, `sess_iso_${idx}`);
      assert.equal(prog.messageId, `msg_iso_${idx}`);
      assert.equal(prog.stateDeclarations.length, 1);
      assert.equal(prog.stateDeclarations[0].initializerCode, String(idx * 100));
      assert.equal(prog.stateDeclarations[0].stateIdentity.tenantId, `tenant_${idx % 5}`);
      assert.equal(prog.resources.length, 1);
      assert.equal(prog.resources[0].normalizedParameters.keyword, `item_${idx}`);

      // Verify zero cross-session private token leakage
      const serialized = JSON.stringify(prog);
      const otherIdx = (idx + 1) % 100;
      assert.equal(serialized.includes(`item_${otherIdx}"`), false);
      assert.equal(serialized.includes(`secret_${otherIdx}`), false);

      session.dispose();
    }
  });

  it('enforces limit - 1, limit, and limit + 1 across frozen language-version.json resource limits mid-stream', () => {
    assert.equal(DEFAULT_RESOURCE_LIMITS.maxDocumentBytes, 262144);
    assert.equal(DEFAULT_RESOURCE_LIMITS.maxJsxDepth, 32);
    assert.equal(DEFAULT_RESOURCE_LIMITS.maxAstNodes, 2000);
    assert.equal(DEFAULT_RESOURCE_LIMITS.maxTopLevelBlocks, 64);

    // 1. maxDocumentBytes: limit - 1 (262143), limit (262144), limit + 1 (262145)
    for (const [len, expectReject] of [
      [262143, false],
      [262144, false],
      [262145, true],
    ] as const) {
      const s = createCompilerSession({ sessionId: `s_bytes_${len}`, messageId: 'm_lim' });
      const buf = new Uint8Array(len).fill(0x61); // 'a'
      const dMid = s.pushBytes(buf);
      if (expectReject) {
        // Must reject mid-stream BEFORE finish()!
        assert.equal(dMid.documentStatus, 'REJECTED');
      }
      s.finish('EOF_NORMAL');
      const ast = s.exportAstSnapshot();
      assert.equal(
        ast.diagnostics.some((d) => d.code === 'IUI-E504' && d.recoverable === false),
        expectReject,
      );
      assert.equal(ast.completionStatus, expectReject ? 'REJECTED' : 'COMMITTED');
      s.dispose();
    }

    // 2. maxJsxDepth: 31, 32, 33
    for (const [depth, expectErr] of [
      [31, false],
      [32, false],
      [33, true],
    ] as const) {
      const open = '<Stack>'.repeat(depth - 1);
      const close = '</Stack>'.repeat(depth - 1);
      const s = createCompilerSession({ sessionId: `s_depth_${depth}`, messageId: 'm_lim' });
      s.pushBytes(enc.encode(`${open}<Text>x</Text>${close}`));
      s.finish('EOF_NORMAL');
      const ast = s.exportAstSnapshot();
      assert.equal(
        ast.diagnostics.some((d) => d.code === 'IUI-E502'),
        expectErr,
        `depth=${depth} expected IUI-E502=${expectErr}`,
      );
      s.dispose();
    }

    // 3. maxTopLevelBlocks: 63, 64, 65
    for (const [blocks, expectErr] of [
      [63, false],
      [64, false],
      [65, true],
    ] as const) {
      const doc = Array.from({ length: blocks }, () => '<Divider />').join('\n');
      const s = createCompilerSession({ sessionId: `s_top_${blocks}`, messageId: 'm_lim' });
      s.pushBytes(enc.encode(doc));
      s.finish('EOF_NORMAL');
      const ast = s.exportAstSnapshot();
      assert.equal(
        ast.diagnostics.some((d) => d.code === 'IUI-E503'),
        expectErr,
        `blocks=${blocks} expected IUI-E503=${expectErr}`,
      );
      s.dispose();
    }

    // 4. maxAstNodes (tested with explicit small cap 10 -> 9, 10, 11 AND verified default is 2000)
    for (const [count, expectErr] of [
      [9, false],
      [10, false],
      [11, true],
    ] as const) {
      // <Stack> (1) + (count - 1) * <Divider /> = `count` AST nodes
      const children = '<Divider />'.repeat(count - 1);
      const s = createCompilerSession({
        sessionId: `s_nodes_${count}`,
        messageId: 'm_lim',
        resourceLimits: { maxAstNodes: 10 },
      });
      s.pushBytes(enc.encode(`<Stack>${children}</Stack>`));
      s.finish('EOF_NORMAL');
      const ast = s.exportAstSnapshot();
      assert.equal(
        ast.diagnostics.some((d) => d.code === 'IUI-E503'),
        expectErr,
        `nodeCount=${count} expected IUI-E503=${expectErr}`,
      );
      s.dispose();
    }
  });
});
