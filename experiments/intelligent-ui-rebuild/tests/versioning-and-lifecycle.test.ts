import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { PROTOCOL_VERSION, type ProgramUpdate } from '../shared/protocol.ts';

describe('P0-01 — Monotonic Program Versioning, Atomic Commit, Tombstone Lifecycle & Concurrency', () => {
  let sandbox: QuickJsSandboxHost;

  beforeAll(async () => {
    sandbox = await QuickJsSandboxHost.create();
  });

  afterAll(() => {
    sandbox.disposeAll();
  });

  it('1. Blocks v1 -> v2 -> v1 version regression and prevents old v1 event reactivation', () => {
    const srcV1 = `:::js\nconst [n, setN] = useState(1);\n:::\n<Button id="b1" onClick={() => setN(n + 10)}>Old</Button>`;
    const srcV2 = `:::js\nconst [n, setN] = useState(1);\n:::\n<Text id="t1" text={String(n)} />`;

    const u1: ProgramUpdate = { ...compileOnce('p0-01-reg', srcV1), programVersion: 1 };
    const u2: ProgramUpdate = { ...compileOnce('p0-01-reg', srcV2), programVersion: 2 };

    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const v1EventId = r1.value.activeEventIds[0];

    const r2 = sandbox.loadProgram(u2);
    expect(r2.ok).toBe(true);
    expect(sandbox.getActiveVersion('p0-01-reg')).toBe(2);

    // Old v1 event rejected while at v2
    const stale1 = sandbox.dispatchEvent({
      messageId: 'p0-01-reg',
      programVersion: 1,
      eventId: v1EventId,
      payload: null,
    });
    expect(stale1.ok).toBe(false);
    if (!stale1.ok) expect(stale1.error.code).toBe('REVOKED_EVENT_VERSION');

    // Attempt to reload v1 -> MUST BE REJECTED with VERSION_REGRESSION before executing code
    const regAttempt = sandbox.loadProgram(u1);
    expect(regAttempt.ok).toBe(false);
    if (!regAttempt.ok) {
      expect(regAttempt.error.code).toBe('VERSION_REGRESSION');
      expect(regAttempt.error.preservedLastValid).toBe(true);
      expect(regAttempt.error.activeProgramVersion).toBe(2);
    }
    expect(sandbox.getActiveVersion('p0-01-reg')).toBe(2);

    // Retry v1 event after blocked regression -> STILL rejected!
    const stale2 = sandbox.dispatchEvent({
      messageId: 'p0-01-reg',
      programVersion: 1,
      eventId: v1EventId,
      payload: null,
    });
    expect(stale2.ok).toBe(false);
    if (!stale2.ok) expect(stale2.error.code).toBe('REVOKED_EVENT_VERSION');

    // State MUST remain untouched (1, never 11)
    expect(sandbox.getMessageState('p0-01-reg')).toEqual({ 'var:n': 1 });
  });

  it('2. Handles same-version identical payload idempotently without mutating state', () => {
    const src = `:::js\nconst [c, setC] = useState(0);\n:::\n<Button id="inc" onClick={() => setC(c + 1)}>{c}</Button>`;
    const u1: ProgramUpdate = { ...compileOnce('p0-01-idem', src), programVersion: 1 };

    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    // User clicks once -> c = 1
    const afterClick = sandbox.dispatchEvent({
      messageId: 'p0-01-idem',
      programVersion: 1,
      eventId: r1.value.activeEventIds[0],
      payload: null,
    });
    expect(afterClick.ok).toBe(true);
    expect(sandbox.getMessageState('p0-01-idem')).toEqual({ 'var:c': 1 });

    // Re-deliver identical v1 -> idempotent no-op, state stays 1
    const replay = sandbox.loadProgram(u1);
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.value.idempotentReplay).toBe(true);
      expect(replay.value.patches).toEqual([]);
      expect(replay.value.executionMs).toBe(0);
    }
    expect(sandbox.getMessageState('p0-01-idem')).toEqual({ 'var:c': 1 });
  });

  it('3. Rejects same-version different-content conflict without corrupting active state', () => {
    const u1a: ProgramUpdate = {
      ...compileOnce('p0-01-conflict', `:::js\nconst [x, setX] = useState(5);\n:::\n<Text text={String(x)} />`),
      programVersion: 1,
    };
    const u1b: ProgramUpdate = {
      ...compileOnce('p0-01-conflict', `:::js\nconst [x, setX] = useState(999);\n:::\n<Text text="tampered" />`),
      programVersion: 1,
    };

    expect(sandbox.loadProgram(u1a).ok).toBe(true);
    const conflict = sandbox.loadProgram(u1b);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('VERSION_CONTENT_CONFLICT');
      expect(conflict.error.preservedLastValid).toBe(true);
    }
    expect(sandbox.getMessageState('p0-01-conflict')).toEqual({ 'var:x': 5 });
  });

  it('4. Enforces explicit version-gap policies (allow_monotonic_with_warning vs strict_sequential)', () => {
    const u1: ProgramUpdate = { ...compileOnce('p0-01-gap-warn', `<Text text="v1" />`), programVersion: 1 };
    const u3: ProgramUpdate = { ...compileOnce('p0-01-gap-warn', `<Text text="v3" />`), programVersion: 3 };
    expect(sandbox.loadProgram(u1).ok).toBe(true);
    const jumped = sandbox.loadProgram(u3);
    expect(jumped.ok).toBe(true);
    if (jumped.ok) {
      expect(jumped.value.skippedVersions).toEqual([2]);
      expect(jumped.value.warnings.some((w) => w.includes('VERSION_GAP_SKIPPED'))).toBe(true);
    }

    const s1: ProgramUpdate = { ...compileOnce('p0-01-gap-strict', `<Text text="v1" />`), programVersion: 1 };
    const s3: ProgramUpdate = { ...compileOnce('p0-01-gap-strict', `<Text text="v3" />`), programVersion: 3 };
    expect(sandbox.loadProgram(s1, { versionGapPolicy: 'strict_sequential' }).ok).toBe(true);
    const rejectedGap = sandbox.loadProgram(s3, { versionGapPolicy: 'strict_sequential' });
    expect(rejectedGap.ok).toBe(false);
    if (!rejectedGap.ok) {
      expect(rejectedGap.error.code).toBe('VERSION_GAP_REJECTED');
      expect(rejectedGap.error.preservedLastValid).toBe(true);
    }
    expect(sandbox.getActiveVersion('p0-01-gap-strict')).toBe(1);
  });

  it('5. Validates protocolVersion, messageId, and positive integer programVersion strictly', () => {
    const base = compileOnce('p0-01-env', `<Text text="ok" />`);
    const badProto = sandbox.loadProgram({ ...base, protocolVersion: 'invalid-v0' as typeof PROTOCOL_VERSION });
    expect(badProto.ok).toBe(false);
    if (!badProto.ok) expect(badProto.error.code).toBe('INVALID_PROTOCOL_ENVELOPE');

    const badMsg = sandbox.loadProgram({ ...base, messageId: '../escape bad id' });
    expect(badMsg.ok).toBe(false);
    if (!badMsg.ok) expect(badMsg.error.code).toBe('INVALID_PROTOCOL_ENVELOPE');

    const badVer = sandbox.loadProgram({ ...base, programVersion: 0 });
    expect(badVer.ok).toBe(false);
    if (!badVer.ok) expect(badVer.error.code).toBe('INVALID_PROTOCOL_ENVELOPE');

    const floatVer = sandbox.loadProgram({ ...base, programVersion: 1.5 });
    expect(floatVer.ok).toBe(false);
    if (!floatVer.ok) expect(floatVer.error.code).toBe('INVALID_PROTOCOL_ENVELOPE');
  });

  it('6. Rejects stale/conflicting async resource versions and enforces minProgramVersion', () => {
    const src = `<AsyncResource id="ar" resourceId="tip-1" query="q" label="Tip" />`;
    const u1: ProgramUpdate = { ...compileOnce('p0-01-async', src), programVersion: 1 };
    expect(sandbox.loadProgram(u1).ok).toBe(true);

    // Requires minProgramVersion=2 while active is v1 -> rejected
    const earlyPatch = sandbox.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION,
      messageId: 'p0-01-async',
      resourceId: 'tip-1',
      resourceVersion: 1,
      minProgramVersion: 2,
      status: 'ready',
      data: { summary: 'too early' },
    });
    expect(earlyPatch.ok).toBe(false);
    if (!earlyPatch.ok) expect(earlyPatch.error.code).toBe('STALE_ASYNC_RESOURCE');

    // Apply resourceVersion=2 -> accepted
    const v2Patch = sandbox.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION,
      messageId: 'p0-01-async',
      resourceId: 'tip-1',
      resourceVersion: 2,
      minProgramVersion: 1,
      status: 'ready',
      data: { summary: 'fresh v2' },
    });
    expect(v2Patch.ok).toBe(true);

    // Late arrival of resourceVersion=1 -> rejected!
    const stalePatch = sandbox.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION,
      messageId: 'p0-01-async',
      resourceId: 'tip-1',
      resourceVersion: 1,
      minProgramVersion: 1,
      status: 'ready',
      data: { summary: 'stale v1' },
    });
    expect(stalePatch.ok).toBe(false);
    if (!stalePatch.ok) expect(stalePatch.error.code).toBe('STALE_ASYNC_RESOURCE');

    // Conflicting same resourceVersion=2 with different payload -> rejected!
    const conflictPatch = sandbox.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION,
      messageId: 'p0-01-async',
      resourceId: 'tip-1',
      resourceVersion: 2,
      minProgramVersion: 1,
      status: 'ready',
      data: { summary: 'tampered v2' },
    });
    expect(conflictPatch.ok).toBe(false);
    if (!conflictPatch.ok) expect(conflictPatch.error.code).toBe('STALE_ASYNC_RESOURCE');
  });

  it('7. Tombstones disposed messages so late program/event/async requests cannot resurrect state', () => {
    const src = `:::js\nconst [v, setV] = useState(42);\n:::\n<Button id="b" onClick={() => setV(v + 1)}>{v}</Button>`;
    const u1: ProgramUpdate = { ...compileOnce('p0-01-tomb', src), programVersion: 1 };
    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const evtId = r1.value.activeEventIds[0];

    expect(sandbox.disposeMessage('p0-01-tomb')).toBe(true);
    expect(sandbox.isMessageDisposed('p0-01-tomb')).toBe(true);

    // Late program v2 cannot resurrect disposed messageId
    const u2: ProgramUpdate = { ...compileOnce('p0-01-tomb', src), programVersion: 2 };
    const lateProg = sandbox.loadProgram(u2);
    expect(lateProg.ok).toBe(false);
    if (!lateProg.ok) expect(lateProg.error.code).toBe('MESSAGE_DISPOSED');

    // Late event rejected
    const lateEvt = sandbox.dispatchEvent({
      messageId: 'p0-01-tomb',
      programVersion: 1,
      eventId: evtId,
      payload: null,
    });
    expect(lateEvt.ok).toBe(false);
    if (!lateEvt.ok) expect(lateEvt.error.code).toBe('MESSAGE_DISPOSED');

    // Late async patch rejected
    const lateAsync = sandbox.patchAsyncResource({
      messageId: 'p0-01-tomb',
      resourceId: 'r1',
      resourceVersion: 1,
      status: 'ready',
      data: { summary: 'late' },
    });
    expect(lateAsync.ok).toBe(false);
    if (!lateAsync.ok) expect(lateAsync.error.code).toBe('MESSAGE_DISPOSED');

    // Fresh recreated conversation uses a new messageId with clean state & distinct instanceId
    const uNew: ProgramUpdate = { ...compileOnce('p0-01-tomb-new', src), programVersion: 1 };
    const rNew = sandbox.loadProgram(uNew);
    expect(rNew.ok).toBe(true);
    if (rNew.ok) {
      expect(rNew.value.instanceId).not.toBe(r1.value.instanceId);
    }
  });

  it('8. Preserves last valid user state & active handlers atomically when v2 update fails (runtime or host validation)', () => {
    const srcV1 = `:::js\nconst [budget, setBudget] = useState(100);\n:::\n<Slider id="s" value={budget} onChange={(v) => setBudget(v)} />`;
    const u1: ProgramUpdate = { ...compileOnce('p0-01-atomic', srcV1), programVersion: 1 };
    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const sliderEvt = r1.value.activeEventIds[0];

    // User changes budget to 250
    const afterUser = sandbox.dispatchEvent({
      messageId: 'p0-01-atomic',
      programVersion: 1,
      eventId: sliderEvt,
      payload: 250,
    });
    expect(afterUser.ok).toBe(true);
    expect(sandbox.getMessageState('p0-01-atomic')).toEqual({ 'var:budget': 250 });

    // v2 mutates state then throws runtime error -> MUST rollback atomically!
    const badRuntimeV2: ProgramUpdate = {
      ...compileOnce(
        'p0-01-atomic',
        `:::js\nconst [budget, setBudget] = useState(100);\nsetBudget(999);\nthrow new Error("v2 boom");\n:::\n<Text text="x" />`,
      ),
      programVersion: 2,
    };
    const r2Fail = sandbox.loadProgram(badRuntimeV2);
    expect(r2Fail.ok).toBe(false);
    if (!r2Fail.ok) {
      expect(r2Fail.error.code).toBe('RUNTIME_ERROR');
      expect(r2Fail.error.preservedLastValid).toBe(true);
    }
    expect(sandbox.getActiveVersion('p0-01-atomic')).toBe(1);
    expect(sandbox.getMessageState('p0-01-atomic')).toEqual({ 'var:budget': 250 });

    // v2 returns invalid tree rejected by host validator -> MUST abort staged commit & preserve v1!
    const badTreeV2: ProgramUpdate = {
      ...u1,
      programVersion: 2,
      code: `function __program(__rt){ var s=__rt.__useState("var:budget", ()=>100); s[1](888); return { id:"root", component:"EvilInjected", props:{} }; } __program;`,
    };
    const r2HostFail = sandbox.loadProgram(badTreeV2);
    expect(r2HostFail.ok).toBe(false);
    if (!r2HostFail.ok) {
      expect(r2HostFail.error.code).toBe('UNKNOWN_COMPONENT');
      expect(r2HostFail.error.preservedLastValid).toBe(true);
    }
    expect(sandbox.getActiveVersion('p0-01-atomic')).toBe(1);
    expect(sandbox.getMessageState('p0-01-atomic')).toEqual({ 'var:budget': 250 });

    // v1 slider event STILL works seamlessly after both failed v2 attempts!
    const afterRecovery = sandbox.dispatchEvent({
      messageId: 'p0-01-atomic',
      programVersion: 1,
      eventId: sliderEvt,
      payload: 300,
    });
    expect(afterRecovery.ok).toBe(true);
    expect(sandbox.getMessageState('p0-01-atomic')).toEqual({ 'var:budget': 300 });
  });

  it('9. Handles rapid sequential interactions interleaved with monotonic program upgrades cleanly', () => {
    const mk = (ver: number, extra: string): ProgramUpdate => ({
      ...compileOnce(
        'p0-01-rapid',
        `:::js\nconst [n, setN] = useState(0);\n:::\n<Stack><Button id="inc" onClick={() => setN(n + 1)}>{n}</Button>${extra}</Stack>`,
      ),
      programVersion: ver,
    });

    let cur = sandbox.loadProgram(mk(1, ''));
    expect(cur.ok).toBe(true);
    if (!cur.ok) return;

    for (let step = 1; step <= 10; step++) {
      // Fire 3 rapid interactions on current version
      for (let k = 0; k < 3; k++) {
        cur = sandbox.dispatchEvent({
          messageId: 'p0-01-rapid',
          programVersion: cur.value.programVersion,
          eventId: cur.value.activeEventIds[0],
          payload: null,
        });
        expect(cur.ok).toBe(true);
        if (!cur.ok) return;
      }
      // Upgrade to next version
      const upgraded = sandbox.loadProgram(mk(step + 1, `<Metric id="m" label="v${step + 1}" value={String(n * 2)} />`));
      expect(upgraded.ok).toBe(true);
      if (!upgraded.ok) return;
      cur = upgraded;
    }

    // 10 rounds * 3 clicks = 30 preserved across 11 versions!
    expect(sandbox.getActiveVersion('p0-01-rapid')).toBe(11);
    expect(sandbox.getMessageState('p0-01-rapid')).toEqual({ 'var:n': 30 });
  });

  it('10. Isolates parallel updates across multiple concurrent messages cleanly', () => {
    const ids = ['par-A', 'par-B', 'par-C'];
    const events: Record<string, string> = {};

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const u1: ProgramUpdate = {
        ...compileOnce(id, `:::js\nconst [v, setV] = useState(${(i + 1) * 10});\n:::\n<Button id="b" onClick={() => setV(v + ${i + 1})}>{v}</Button>`),
        programVersion: 1,
      };
      const r = sandbox.loadProgram(u1);
      expect(r.ok).toBe(true);
      if (r.ok) events[id] = r.value.activeEventIds[0];
    }

    // Interleave events & upgrades across A, B, C; terminate B via timeout; verify A and C unaffected
    expect(sandbox.dispatchEvent({ messageId: 'par-A', programVersion: 1, eventId: events['par-A'], payload: null }).ok).toBe(true);
    expect(sandbox.dispatchEvent({ messageId: 'par-C', programVersion: 1, eventId: events['par-C'], payload: null }).ok).toBe(true);

    const crashB = sandbox.loadProgram(
      { ...compileOnce('par-B', `:::js\nwhile(true){}\n:::\n<Text text="x" />`), programVersion: 2 },
      { cpuBudgetMs: 40 },
    );
    expect(crashB.ok).toBe(false);
    if (!crashB.ok) {
      expect(crashB.error.code).toBe('EXECUTION_TIMEOUT');
      expect(crashB.error.preservedLastValid).toBe(false);
    }
    expect(sandbox.isMessageDisposed('par-B')).toBe(true);

    // A and C continue upgrading & executing unaffected
    expect(sandbox.getMessageState('par-A')).toEqual({ 'var:v': 11 });
    expect(sandbox.getMessageState('par-C')).toEqual({ 'var:v': 33 });
    expect(sandbox.dispatchEvent({ messageId: 'par-A', programVersion: 1, eventId: events['par-A'], payload: null }).ok).toBe(true);
    expect(sandbox.getMessageState('par-A')).toEqual({ 'var:v': 12 });
  });

  it('11. Keeps host lifecycle bridge completely off globalThis and caps huge version jumps against DoS', () => {
    const probe = sandbox.evalRawForSecurityTest(
      'p0-01-bridge-hidden',
      `({ hasHost: typeof globalThis.__IUI_HOST__, hasCap: typeof globalThis.__hostInvokeCapability })`,
    );
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.value).toEqual({ hasHost: 'undefined', hasCap: 'undefined' });
    }

    // Huge version jump (1,000,000,000) must NOT hang/OOM host and must cap skippedVersions list <= 64
    const t0 = Date.now();
    const u1: ProgramUpdate = { ...compileOnce('p0-01-huge-gap', `<Text text="v1" />`), programVersion: 1 };
    const uHuge: ProgramUpdate = { ...compileOnce('p0-01-huge-gap', `<Text text="v1e9" />`), programVersion: 1_000_000_000 };
    expect(sandbox.loadProgram(u1).ok).toBe(true);
    const jumped = sandbox.loadProgram(uHuge);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(500);
    expect(jumped.ok).toBe(true);
    if (jumped.ok) {
      expect(jumped.value.skippedVersions?.length).toBeLessThanOrEqual(64);
      expect(jumped.value.warnings.some((w) => w.includes('skipped 999999998 version(s)'))).toBe(true);
    }
  });
});
