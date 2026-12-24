import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  validateRenderInstruction,
  type VNode,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { SandboxWorkerClient } from '../runtime/scheduler.ts';
import { PHASE03_MESSAGES } from '../examples/runtimeScenarios.ts';

function compile(source: string, messageId: string, stateNamespace = 'ns-1') {
  const identity = createStateIdentity({ conversationId: 'p03-test', messageId, stateNamespace });
  const prog = compileCompleteSource({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity,
    sourceId: `src-${messageId}`,
    revision: 1,
    format: RESPONSE_FORMAT_VERSION,
    content: source,
    completed: true,
  }).program;
  return { identity, prog };
}

function textDump(root: VNode): string {
  const out: string[] = [];
  const walk = (n: VNode) => {
    for (const k of ['text', 'label', 'value', 'title'] as const) {
      if (n.props[k] !== undefined) out.push(String(n.props[k]));
    }
    n.children?.forEach(walk);
  };
  walk(root);
  return out.join(' | ');
}

function findBtn(root: VNode, label: string): VNode {
  let hit: VNode | undefined;
  const walk = (n: VNode) => {
    if (n.component === 'Button' && n.props.label === label) hit = n;
    n.children?.forEach(walk);
  };
  walk(root);
  if (!hit) throw new Error(`Button "${label}" not found`);
  return hit;
}

describe('Phase 03 Formal Isolated Runtime', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  async function makeHost() {
    const h = await QuickJsSandboxHost.create();
    hosts.push(h);
    return h;
  }

  it('tracks executionStats: full_eval -> idempotent_skip -> cached_event_rerender (zero evalCode)', async () => {
    const host = await makeHost();
    const { identity, prog } = compile(PHASE03_MESSAGES.alpha.source, 'stats-1');

    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.value.executionStats?.mode).toBe('full_eval');
    expect(r1.value.executionStats?.reusedCompiledProgram).toBe(false);

    // Identical replay skips execution completely
    const rSkip = host.loadProgram(prog);
    expect(rSkip.ok).toBe(true);
    if (rSkip.ok) {
      expect(rSkip.value.executionStats?.mode).toBe('idempotent_skip');
      expect(rSkip.value.executionStats?.evalMs).toBe(0);
    }

    // Event re-render reuses compiled program with ZERO evalCode
    const btn = findBtn(r1.value.tree, 'Sell A');
    const rEvt = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: null,
    });
    expect(rEvt.ok).toBe(true);
    if (rEvt.ok) {
      expect(rEvt.value.executionStats?.mode).toBe('cached_event_rerender');
      expect(rEvt.value.executionStats?.reusedCompiledProgram).toBe(true);
      expect(rEvt.value.executionStats?.evalMs).toBe(0);
      expect(textDump(rEvt.value.tree)).toContain('$22');
    }
  });

  it('supports LRU hibernation + checkpoint restore without tombstoning, while permanent dispose blocks restore', async () => {
    const host = await makeHost();
    const { identity, prog } = compile(PHASE03_MESSAGES.alpha.source, 'hib-1');

    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const btn = findBtn(r1.value.tree, 'Sell A');
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    expect(host.activeIsolateCount).toBe(1);

    // Hibernate removes active QuickJS isolate WITHOUT tombstoning
    const cp = host.hibernate(identity);
    expect(cp).not.toBeNull();
    expect(host.activeIsolateCount).toBe(0);
    expect(host.isDisposed(identity)).toBe(false);

    // Wake up cleanly -> state ($22 / n=11) is preserved!
    const restored = host.restoreFromCheckpoint(cp!, prog);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.value.executionStats?.mode).toBe('snapshot_restored');
      expect(textDump(restored.value.tree)).toContain('$22');
    }

    // Permanent dispose writes tombstone and blocks restore
    expect(host.dispose(identity)).toBe(true);
    expect(host.isDisposed(identity)).toBe(true);
    const deadRestore = host.restoreFromCheckpoint(cp!, prog);
    expect(deadRestore.ok).toBe(false);
    if (!deadRestore.ok) expect(deadRestore.error.errorCode).toBe('MESSAGE_DISPOSED');
  });

  it('rolls back partial state on handler runtime exception and recovers cleanly (Scenario G)', async () => {
    const host = await makeHost();
    const { identity, prog } = compile(PHASE03_MESSAGES.runtimeError.source, 'err-g');

    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const incBtn = findBtn(r1.value.tree, 'Safe Increment');
    const r2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: incBtn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(textDump(r2.value.tree)).toContain('Safe Count: 2');

    // Handler mutates safeCount + 999 then throws -> MUST roll back to 2!
    const boomBtn = findBtn(r2.value.tree, 'Trigger Error');
    const rBoom = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: boomBtn.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(rBoom.ok).toBe(false);
    if (!rBoom.ok) {
      expect(rBoom.error.errorCode).toBe('RUNTIME_ERROR');
      expect(rBoom.error.preservedLastValid).toBe(true);
    }
    expect(host.getStateSnapshot(identity)).toEqual({ 'var:safeCount': 2 });

    // Recovery: next valid increment advances 2 -> 3 cleanly
    const rRecover = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: incBtn.events!.onClick,
      eventSequence: 3,
      dispatchedAt: Date.now(),
    });
    expect(rRecover.ok).toBe(true);
    if (rRecover.ok) expect(textDump(rRecover.value.tree)).toContain('Safe Count: 3');
  });

  it('isolates CPU timeout, OOM bomb, and stack overflow deterministically under production limits', async () => {
    const host = await makeHost();
    const { identity: healthyId, prog: healthyProg } = compile(PHASE03_MESSAGES.alpha.source, 'healthy-sib');
    expect(host.loadProgram(healthyProg).ok).toBe(true);

    // Timeout bomb — exact EXECUTION_TIMEOUT under production limits (16MB / 150ms)
    const timeoutProg = compile(PHASE03_MESSAGES.timeoutBomb.source, 'boom-cpu').prog;
    const tRes = host.loadProgram(timeoutProg);
    expect(tRes.ok).toBe(false);
    if (!tRes.ok) expect(tRes.error.errorCode).toBe('EXECUTION_TIMEOUT');

    // Memory bomb (exponential string doubling) — exact MEMORY_LIMIT_EXCEEDED under production limits (16MB / 150ms)
    const oomProg = compile(PHASE03_MESSAGES.memoryBomb.source, 'boom-oom').prog;
    const mRes = host.loadProgram(oomProg);
    expect(mRes.ok).toBe(false);
    if (!mRes.ok) expect(mRes.error.errorCode).toBe('MEMORY_LIMIT_EXCEEDED');

    // Deep recursion / stack overflow
    const recId = createStateIdentity({ conversationId: 'p03-test', messageId: 'boom-stack', stateNamespace: 'ns-1' });
    const recRes = host.evalRawForSecurityTest(recId, 'function f(){ return f() + 1; } f();', { stackSizeBytes: 64 * 1024 });
    expect(recRes.ok).toBe(false);

    // Healthy sibling stays 100% intact
    expect(host.isDisposed(healthyId)).toBe(false);
    expect(host.getStateSnapshot(healthyId)).toEqual({ 'var:n': 10 });
  });

  it('prevents event replay & stale async resource regression after checkpoint restore and hibernation', async () => {
    const host = await makeHost();
    const { identity, prog } = compile(PHASE03_MESSAGES.alpha.source, 'replay-guard');

    const r1 = host.loadProgram(prog);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    const btn = findBtn(r1.value.tree, 'Sell A');
    const rEvt1 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(rEvt1.ok).toBe(true);
    if (!rEvt1.ok) return;
    expect(textDump(rEvt1.value.tree)).toContain('$22');

    // Apply async resource v2 before hibernating
    const patchV2 = host.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      resourceId: 'banner',
      resourceVersion: 2,
      status: 'ready',
      data: { note: 'v2-data' },
    });
    expect(patchV2.ok).toBe(true);

    // Hibernate & restore (simulates both LRU wake-up and Worker crash recovery)
    const cp = host.hibernate(identity)!;
    expect(cp.lastEventSequence).toBe(1);
    expect(cp.resourceVersions).toEqual([{ resourceId: 'banner', version: 2, status: 'ready' }]);
    expect(cp.programCodeHash).toBe(prog.codeHash);

    // Tampered checkpoint hash / version MUST be rejected
    expect(host.restoreFromCheckpoint({ ...cp, lastEventSequence: 0 }, prog).ok).toBe(false);
    expect(host.restoreFromCheckpoint({ ...cp, programVersion: 99 }, prog).ok).toBe(false);
    expect(host.restoreFromCheckpoint({ ...cp, programCodeHash: 'bad-hash' }, prog).ok).toBe(false);

    // Valid restore succeeds preserving state ($22 / n=11)
    const restored = host.restoreFromCheckpoint(cp, prog);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(textDump(restored.value.tree)).toContain('$22');

    // Replaying eventSequence=1 MUST be rejected (state stays 11, NOT 12!)
    const replay = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error.errorCode).toBe('EVENT_SEQUENCE_REGRESSION');
    expect(host.getStateSnapshot(identity)).toEqual({ 'var:n': 11 });

    // Stale async resource v1 MUST be rejected after restore
    const staleRes = host.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      resourceId: 'banner',
      resourceVersion: 1,
      status: 'ready',
      data: { note: 'stale-v1' },
    });
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok) expect(staleRes.error.errorCode).toBe('STALE_ASYNC_RESOURCE');

    // New eventSequence=2 advances cleanly 11 -> 12 ($24)
    const freshBtn = findBtn(restored.value.tree, 'Sell A');
    const rEvt2 = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      eventId: freshBtn.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(rEvt2.ok).toBe(true);
    if (rEvt2.ok) expect(textDump(rEvt2.value.tree)).toContain('$24');
  });

  it('enforces maxEventsPerMessage cap in protocol validator', () => {
    const identity = createStateIdentity({ conversationId: 'cap', messageId: 'm-evt', stateNamespace: 'ns-1' });
    const tooMany = Array.from({ length: PROTOCOL_LIMITS.maxEventsPerMessage + 1 }, (_, i) => `v1:evt:${i}`);
    const check = validateRenderInstruction({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity,
      programVersion: 1,
      renderSequence: 1,
      tree: { id: 'root', component: 'Stack', props: {} },
      activeEventIds: tooMany,
      patches: [],
      reconcileStats: { totalNodes: 1, reusedNodes: 0, patchedNodes: 0, insertedNodes: 1, removedNodes: 0 },
      executionMs: 0,
      stateKeys: [],
      warnings: [],
    });
    expect(check.ok).toBe(false);
  });

  it('maintains a single canonical runtime implementation (reference/runtime shims only)', () => {
    for (const name of ['quickjsSandbox.ts', 'sandbox.worker.ts', 'workerClient.ts']) {
      const shim = fs.readFileSync(path.resolve(process.cwd(), 'reference/runtime', name), 'utf8');
      expect(shim).toContain(`../../runtime/${name}`);
      expect(shim.length).toBeLessThan(200);
    }
  });

  it('resets consecutiveRecoveryFailures on healthy restore (5x crash recovery) and enforces crash-loop cap on persistent failures', async () => {
    const client = new SandboxWorkerClient({ maxWorkers: 2, maxRecoveryRetries: 2 });
    const { identity, prog } = compile(PHASE03_MESSAGES.alpha.source, 'rec-5x');

    const internal = client as unknown as {
      slots: { interactive: { worker: { terminate: () => void } | null; generation: number; recovering: boolean; recoveryPromise: Promise<void> | null } };
      messages: Map<string, { identity: typeof identity; lane: 'interactive'; lastProgram: typeof prog; checkpoint: null; lastEventSequence: number; lastUsedAt: number; hibernated: boolean; consecutiveRecoveryFailures: number; totalCrashRecoveries: number }>;
      enqueue: (slot: unknown, priority: number, payload: { type: string }) => Promise<unknown>;
    };

    internal.slots.interactive.worker = { terminate: () => {} };
    internal.messages.set(
      JSON.stringify([null, identity.conversationId, identity.messageId, identity.instanceId, identity.stateNamespace]),
      {
        identity,
        lane: 'interactive',
        lastProgram: prog,
        checkpoint: null,
        lastEventSequence: 1,
        lastUsedAt: Date.now(),
        hibernated: false,
        consecutiveRecoveryFailures: 0,
        totalCrashRecoveries: 0,
      },
    );

    // 5 consecutive successful crash recoveries -> restoredMessages === 1 every time!
    internal.enqueue = async () => ({ restored: true });
    for (let i = 1; i <= 5; i++) {
      const res = await client.simulateWorkerCrash('interactive');
      expect(res.restoredMessages).toBe(1);
      expect(res.failedMessages).toBe(0);
    }

    // Persistent failure hits maxRecoveryRetries=2 and stops retrying cleanly (never fakes success)
    internal.enqueue = async () => {
      throw new Error('persistent crash');
    };
    const f1 = await client.simulateWorkerCrash('interactive');
    expect(f1.restoredMessages).toBe(0);
    expect(f1.failedMessages).toBe(1);

    const f2 = await client.simulateWorkerCrash('interactive');
    expect(f2.restoredMessages).toBe(0);
    expect(f2.failedMessages).toBe(1);

    let calledOnThird = false;
    internal.enqueue = async () => {
      calledOnThird = true;
      return { restored: true };
    };
    const f3 = await client.simulateWorkerCrash('interactive');
    expect(f3.restoredMessages).toBe(0);
    expect(f3.failedMessages).toBe(1);
    expect(calledOnThird).toBe(false);
    client.terminate();
  });
});
