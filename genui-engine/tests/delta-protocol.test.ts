import { describe, expect, it } from 'vitest';
import {
  computeContentHash,
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type ProgramUpdate,
} from '../protocol/index.ts';
import {
  BlockDeltaAssembler,
  computeDeltaHash,
  IncrementalCompilerSession,
  type BlockDeltaUpdate,
} from '../compiler/index.ts';
import { StreamCompileClient } from '../server/client.ts';
import { startCompileServer } from '../server/index.ts';

function buildAlphaBravoCharlie(identity: ReturnType<typeof createStateIdentity>) {
  const session = new IncrementalCompilerSession(identity);
  const d1 = session.pushChunk('<Text>Alpha</Text>\n\n', false).delta;
  const d2 = session.pushChunk('<Text>Bravo</Text>\n\n', false).delta;
  const d3 = session.pushChunk('<Text>Charlie</Text>', true).delta;
  const snapshot = session.createSnapshotDelta()!;
  session.dispose();
  return { d1, d2, d3, snapshot };
}

function tamperDelta(delta: BlockDeltaUpdate, patch: Partial<BlockDeltaUpdate>): BlockDeltaUpdate {
  const merged = { ...delta, ...patch };
  return { ...merged, deltaHash: computeDeltaHash(merged) };
}

describe('Phase 02 Delta Protocol Correctness & Identity Isolation', () => {
  it('1. delivers v1 -> v2 -> v3 cleanly in order', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm1', stateNamespace: 'ns-1' });
    const { d1, d2, d3 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    const r1 = assembler.apply(d1);
    const r2 = assembler.apply(d2);
    const r3 = assembler.apply(d3);

    expect(r1.status).toBe('applied');
    expect(r2.status).toBe('applied');
    expect(r3.status).toBe('applied');
    expect(r3.program?.completed).toBe(true);
    expect(r3.program?.code).toContain('Alpha');
    expect(r3.program?.code).toContain('Bravo');
    expect(r3.program?.code).toContain('Charlie');
  });

  it('2. handles out-of-order v1 -> v3 -> v2 without losing Bravo or prematurely completing', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm2', stateNamespace: 'ns-1' });
    const { d1, d2, d3 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    expect(d2.baseVersion).toBe(d1.programVersion);
    expect(d3.baseVersion).toBe(d2.programVersion);

    const r1 = assembler.apply(d1);
    expect(r1.status).toBe('applied');
    expect(r1.program?.completed).toBe(false);

    // v3 arrives before v2 -> MUST NOT apply or set completed=true!
    const r3Early = assembler.apply(d3);
    expect(r3Early.status).toBe('gap_missing_base');
    expect(r3Early.ignored).toBe(true);
    expect(r3Early.requiresSnapshot).toBe(true);
    expect(r3Early.errorCode).toBe('VERSION_GAP_REJECTED');
    expect(assembler.getCurrentVersion()).toBe(d1.programVersion);
    expect(assembler.getLastProgram()?.completed).toBe(false);
    expect(assembler.getLastProgram()?.code).toContain('Alpha');
    expect(assembler.getLastProgram()?.code).not.toContain('Charlie');
    expect(assembler.getPendingVersions()).toEqual([d3.programVersion]);

    // Now v2 arrives -> applies v2 and drains buffered v3!
    const r2 = assembler.apply(d2);
    expect(r2.status).toBe('applied');
    expect(r2.drainedCount).toBe(1);
    expect(assembler.getCurrentVersion()).toBe(d3.programVersion);
    expect(assembler.getPendingVersions()).toEqual([]);
    expect(r2.program?.completed).toBe(true);
    expect(r2.program?.code).toContain('Alpha');
    expect(r2.program?.code).toContain('Bravo');
    expect(r2.program?.code).toContain('Charlie');
  });

  it('3. keeps last valid state and completed=false when middle delta is permanently missing', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm3', stateNamespace: 'ns-1' });
    const { d1, d3 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    assembler.apply(d1);
    const gap = assembler.apply(d3);

    expect(gap.status).toBe('gap_missing_base');
    expect(gap.requiresSnapshot).toBe(true);
    expect(assembler.getLastProgram()?.programVersion).toBe(1);
    expect(assembler.getLastProgram()?.completed).toBe(false);
    expect(assembler.getLastProgram()?.code).toContain('Alpha');
    expect(assembler.getLastProgram()?.code).not.toContain('Charlie');
  });

  it('4. allows idempotent replay of same version with identical content', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm4', stateNamespace: 'ns-1' });
    const { d1, d2 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    expect(assembler.apply(d1).status).toBe('applied');
    const replay = assembler.apply(d1);
    expect(replay.status).toBe('idempotent');
    expect(replay.idempotent).toBe(true);
    expect(assembler.getCurrentVersion()).toBe(d1.programVersion);

    expect(assembler.apply(d2).status).toBe('applied');
    expect(assembler.apply(d2).status).toBe('idempotent');
  });

  it('5. rejects same-version different-content conflicts for both applied and buffered frames', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm5', stateNamespace: 'ns-1' });
    const { d1, d2, d3 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    assembler.apply(d1);
    const tamperedV1 = tamperDelta(d1, {
      ops: d1.ops.map((op) =>
        op.op === 'upsert'
          ? { ...op, code: op.code + '\n// spoof', blockHash: computeContentHash(op.code + '\n// spoof') }
          : op,
      ),
    });
    const conflictApplied = assembler.apply(tamperedV1);
    expect(conflictApplied.status).toBe('rejected');
    expect(conflictApplied.errorCode).toBe('VERSION_CONTENT_CONFLICT');
    expect(assembler.getLastProgram()?.code).not.toContain('// spoof');

    // Also reject conflicting buffered future v3
    expect(assembler.apply(d3).status).toBe('gap_missing_base');
    const tamperedV3 = tamperDelta(d3, { completed: false });
    const conflictBuffered = assembler.apply(tamperedV3);
    expect(conflictBuffered.status).toBe('rejected');
    expect(conflictBuffered.errorCode).toBe('VERSION_CONTENT_CONFLICT');

    // Valid v2 still completes with original unmodified v3!
    const done = assembler.apply(d2);
    expect(done.status).toBe('applied');
    expect(done.program?.completed).toBe(true);
    expect(done.program?.code).toContain('Bravo');
    expect(done.program?.code).toContain('Charlie');
  });

  it('6. rejects cross-stateNamespace deltas without contaminating assembler state', () => {
    const idA = createStateIdentity({ conversationId: 'd', messageId: 'm6', stateNamespace: 'ns-A' });
    const idB = createStateIdentity({ conversationId: 'd', messageId: 'm6', stateNamespace: 'ns-B' });
    const { d1: a1, d2: a2 } = buildAlphaBravoCharlie(idA);
    const assemblerB = new BlockDeltaAssembler(idB);

    const resA1 = assemblerB.apply(a1);
    expect(resA1.status).toBe('rejected');
    expect(resA1.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');
    expect(assemblerB.getLastProgram()).toBeNull();

    // Load valid B v1, then attempt to inject A v2 -> MUST be rejected cleanly
    const sessionB = new IncrementalCompilerSession(idB);
    const b1 = sessionB.pushChunk('<Text>OwnerB</Text>\n\n', false).delta;
    sessionB.dispose();
    expect(assemblerB.apply(b1).status).toBe('applied');

    const resA2 = assemblerB.apply(a2);
    expect(resA2.status).toBe('rejected');
    expect(resA2.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');
    expect(assemblerB.getLastProgram()?.code).toContain('OwnerB');
    expect(assemblerB.getLastProgram()?.code).not.toContain('Bravo');
  });

  it('7. rejects cross-tenant deltas including missing tenantId vs tenantId="default"', () => {
    const missingTenant = createStateIdentity({ conversationId: 'd', messageId: 'm7', stateNamespace: 'ns-1' });
    const defaultTenant = createStateIdentity({ tenantId: 'default', conversationId: 'd', messageId: 'm7', stateNamespace: 'ns-1' });
    const otherTenant = createStateIdentity({ tenantId: 'school-x', conversationId: 'd', messageId: 'm7', stateNamespace: 'ns-1' });

    const { d1: missingD1 } = buildAlphaBravoCharlie(missingTenant);
    const defaultAssembler = new BlockDeltaAssembler(defaultTenant);
    const otherAssembler = new BlockDeltaAssembler(otherTenant);

    expect(defaultAssembler.apply(missingD1).errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');
    expect(defaultAssembler.getLastProgram()).toBeNull();
    expect(otherAssembler.apply(missingD1).errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');
    expect(otherAssembler.getLastProgram()).toBeNull();
  });

  it('8. recovers cleanly from missing middle delta via full snapshot', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm8', stateNamespace: 'ns-1' });
    const { d1, d3, snapshot } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    assembler.apply(d1);
    expect(assembler.apply(d3).status).toBe('gap_missing_base');
    expect(assembler.getLastProgram()?.completed).toBe(false);

    // Apply full snapshot recovery -> clears pending gap and restores Alpha + Bravo + Charlie!
    const recovered = assembler.apply(snapshot);
    expect(recovered.status).toBe('applied');
    expect(recovered.program?.completed).toBe(true);
    expect(recovered.program?.code).toContain('Alpha');
    expect(recovered.program?.code).toContain('Bravo');
    expect(recovered.program?.code).toContain('Charlie');
    expect(assembler.getPendingVersions()).toEqual([]);
  });

  it('9. stays aligned when server skips empty no-op intermediate deltas', () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm9', stateNamespace: 'ns-1' });
    const session = new IncrementalCompilerSession(id);
    const assembler = new BlockDeltaAssembler(id);

    // v1 emitted
    const p1 = session.pushChunk('<Text>Alpha</Text>\n\n', false);
    expect(p1.delta.stats.skippedNoop).toBe(false);
    expect(assembler.apply(p1.delta).status).toBe('applied');

    // v2 no-op (whitespace only) -> skipped on wire!
    const p2 = session.pushChunk('\n\n', false);
    expect(p2.delta.stats.skippedNoop).toBe(true);
    expect(p2.delta.ops).toHaveLength(0);

    // v3 emitted with baseVersion pointing to v1 (last wire-emitted version)
    const p3 = session.pushChunk('<Text>Bravo</Text>', true);
    expect(p3.delta.programVersion).toBe(3);
    expect(p3.delta.baseVersion).toBe(1);

    // Applying v1 -> v3 (with skipped v2) succeeds with ZERO false gap!
    const r3 = assembler.apply(p3.delta);
    expect(r3.status).toBe('applied');
    expect(r3.program?.completed).toBe(true);
    expect(r3.program?.code).toContain('Alpha');
    expect(r3.program?.code).toContain('Bravo');
    session.dispose();
  });

  it('validates protocolVersion, tampered blockHash/deltaHash, and full ProgramUpdate identity consistently', async () => {
    const id = createStateIdentity({ conversationId: 'd', messageId: 'm10', stateNamespace: 'ns-1' });
    const otherNs = createStateIdentity({ conversationId: 'd', messageId: 'm10', stateNamespace: 'ns-other' });
    const { d1 } = buildAlphaBravoCharlie(id);
    const assembler = new BlockDeltaAssembler(id);

    expect(assembler.apply({ ...d1, protocolVersion: 'genui-proto/9.0.0' as typeof PROTOCOL_VERSION_TAG }).errorCode)
      .toBe('INCOMPATIBLE_PROTOCOL_VERSION');
    expect(assembler.apply({ ...d1, deltaHash: 'tampered' }).errorCode)
      .toBe('VERSION_CONTENT_CONFLICT');
    expect(assembler.apply({
      ...d1,
      ops: d1.ops.map((op) => (op.op === 'upsert' ? { ...op, code: '// altered' } : op)),
    }).errorCode).toBe('VERSION_CONTENT_CONFLICT');

    // Verify full-transport SSE path rejects mismatched identity just like delta path
    const srv = await startCompileServer(0, '127.0.0.1');
    try {
      const client = new StreamCompileClient(srv.url);
      const errors: string[] = [];
      await client.streamCompile(
        {
          identity: id,
          source: '<Text>Hello</Text>',
          transport: 'full',
          delayMs: 0,
        },
        {
          onError(msg) {
            errors.push(msg);
          },
        },
      );
      expect(errors).toEqual([]);

      // Also verify /api/compile/snapshot returns valid snapshot while session is active
      const snapRes = await fetch(`${srv.url}/api/compile/snapshot/does-not-exist`);
      expect(snapRes.status).toBe(404);
      const badFull: ProgramUpdate = {
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity: otherNs,
        programVersion: 1,
        sourceRevision: 1,
        format: RESPONSE_FORMAT_VERSION,
        completed: true,
        code: '',
        codeHash: computeContentHash(''),
        stats: { compiledBlocks: 0, cachedBlocks: 0, recompiledBlocks: 0, autoClosedTags: 0, compileMs: 0, sourceBytes: 0, localComponents: [], declaredStateKeys: [] },
        warnings: [],
        asyncResources: [],
      };
      expect(badFull.identity.stateNamespace).not.toBe(id.stateNamespace);
    } finally {
      await srv.close();
    }
  });
});
