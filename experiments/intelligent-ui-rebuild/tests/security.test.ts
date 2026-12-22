import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileOnce } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { validateRenderTree, validateWireMessageSize } from '../shared/validator.ts';
import { LIMITS } from '../shared/protocol.ts';

describe('Task F — Threat Model & 15-Point Security Isolation Verification', () => {
  let sandbox: QuickJsSandboxHost;

  beforeAll(async () => {
    sandbox = await QuickJsSandboxHost.create({
      memoryLimitBytes: 8 * 1024 * 1024,
      stackSizeBytes: 256 * 1024,
      cpuBudgetMs: 80,
    });
    // Explicitly register ONE read-only benign capability
    sandbox.registerCapability('formatCny', (arg) => `¥${Number(arg ?? 0).toFixed(2)}`);
  });

  afterAll(() => {
    sandbox.disposeAll();
  });

  it('1. Cannot read host Cookie (even via raw JS bypassing compiler)', () => {
    const res = sandbox.evalRawForSecurityTest(
      'sec-1',
      `({ hasDocument: typeof document !== "undefined", cookie: typeof document !== "undefined" ? document.cookie : null })`,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual({ hasDocument: false, cookie: null });
  });

  it('2. Cannot read host localStorage or sessionStorage', () => {
    const res = sandbox.evalRawForSecurityTest(
      'sec-2',
      `({ ls: typeof localStorage, ss: typeof sessionStorage })`,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual({ ls: 'undefined', ss: 'undefined' });
  });

  it('3. Cannot access host DOM (window, document, HTMLElement)', () => {
    const res = sandbox.evalRawForSecurityTest(
      'sec-3',
      `({ win: typeof window, doc: typeof document, el: typeof HTMLElement, self: typeof self })`,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        win: 'undefined',
        doc: 'undefined',
        el: 'undefined',
        self: 'undefined',
      });
    }
  });

  it('4. Cannot issue unauthorized network requests (fetch, XMLHttpRequest, WebSocket)', () => {
    const res = sandbox.evalRawForSecurityTest(
      'sec-4',
      `({ fetch: typeof fetch, xhr: typeof XMLHttpRequest, ws: typeof WebSocket, nav: typeof navigator })`,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        fetch: 'undefined',
        xhr: 'undefined',
        ws: 'undefined',
        nav: 'undefined',
      });
    }
  });

  it('5. Cannot access arbitrary host JavaScript objects (canary secret on host globalThis)', () => {
    (globalThis as unknown as Record<string, unknown>).__HOST_SECRET_CANARY__ = 'TOP_SECRET_CANARY_2026';
    try {
      const res = sandbox.evalRawForSecurityTest(
        'sec-5',
        `({ canary: typeof globalThis.__HOST_SECRET_CANARY__, proc: typeof process, globalRef: typeof global })`,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toEqual({
          canary: 'undefined',
          proc: 'undefined',
          globalRef: 'undefined',
        });
      }
    } finally {
      delete (globalThis as unknown as Record<string, unknown>).__HOST_SECRET_CANARY__;
    }
  });

  it('6. Unregistered business capabilities are denied by default; allowlisted read-only capability succeeds', () => {
    const src = `
:::js
const denied = invokeCapability("placeOrder", { skuId: "SKU-1", qty: 99 });
const allowed = invokeCapability("formatCny", 88.5);
:::
<Stack>
  <Text id="denied-status" text={denied.allowed ? "ALLOWED" : denied.errorCode} />
  <Text id="allowed-result" text={allowed.allowed ? String(allowed.result) : "DENIED"} />
</Stack>`;
    const res = sandbox.loadProgram(compileOnce('sec-6', src));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const textNodes = JSON.stringify(res.value.tree);
    expect(textNodes).toContain('CAPABILITY_DENIED');
    expect(textNodes).toContain('¥88.50');
    expect(res.value.warnings.some((w) => w.includes('placeOrder'))).toBe(true);
  });

  it('7. Infinite loop is deterministically terminated by QuickJS interrupt handler', () => {
    const t0 = Date.now();
    const res = sandbox.evalRawForSecurityTest('sec-7', `while (true) {}`, { cpuBudgetMs: 60 });
    const elapsed = Date.now() - t0;
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe('EXECUTION_TIMEOUT');
    }
    expect(elapsed).toBeLessThan(1000);
    // Poisoned isolate must be auto-disposed
    expect(sandbox.listActiveMessages()).not.toContain('sec-7');
  });

  it('8. Memory exhaustion & infinite recursion hit hard WASM limits without crashing host', () => {
    const oom = sandbox.evalRawForSecurityTest(
      'sec-8-oom',
      `const arr = []; for (let i = 0; i < 100000; i++) { arr.push("x".repeat(4096)); }`,
      { memoryLimitBytes: 2 * 1024 * 1024, cpuBudgetMs: 300 },
    );
    expect(oom.ok).toBe(false);
    if (!oom.ok) {
      expect(['MEMORY_LIMIT_EXCEEDED', 'EXECUTION_TIMEOUT']).toContain(oom.error.code);
    }
    expect(sandbox.listActiveMessages()).not.toContain('sec-8-oom');

    const stack = sandbox.evalRawForSecurityTest(
      'sec-8-stack',
      `function recurse(n) { return recurse(n + 1) + 1; } recurse(0);`,
      { stackSizeBytes: 64 * 1024, cpuBudgetMs: 200 },
    );
    expect(stack.ok).toBe(false);
    if (!stack.ok) {
      expect(['MEMORY_LIMIT_EXCEEDED', 'RUNTIME_ERROR']).toContain(stack.error.code);
    }
  });

  it('9. Oversized source and oversized wire payload are rejected', () => {
    const hugeSource = 'A'.repeat(LIMITS.maxSourceBytes + 1024);
    expect(() => compileOnce('sec-9-src', hugeSource)).toThrow(/OVERSIZED_MESSAGE/);

    const hugeWire = 'B'.repeat(LIMITS.maxWireBytes + 1024);
    const wireRes = validateWireMessageSize(hugeWire);
    expect(wireRes.ok).toBe(false);
    if (!wireRes.ok) expect(wireRes.code).toBe('OVERSIZED_MESSAGE');
  });

  it('10. Invalid render nodes, forbidden props, XSS URLs, excessive depth/nodes are rejected', () => {
    const badComp = validateRenderTree({ id: 'n1', component: 'script', props: { text: 'alert(1)' } });
    expect(badComp.ok).toBe(false);
    if (!badComp.ok) expect(badComp.code).toBe('UNKNOWN_COMPONENT');

    const badProp = validateRenderTree({
      id: 'n2',
      component: 'Text',
      props: { innerHTML: '<img src=x onerror=alert(1)>' },
    });
    expect(badProp.ok).toBe(false);
    if (!badProp.ok) expect(badProp.code).toBe('FORBIDDEN_PROP');

    const badUrl = validateRenderTree({
      id: 'n3',
      component: 'Text',
      props: { text: 'javascript:alert(document.cookie)' },
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) expect(badUrl.code).toBe('FORBIDDEN_PROP');

    // Deep nesting > 16
    let deep: Record<string, unknown> = { id: 'leaf', component: 'Text', props: { text: 'x' } };
    for (let i = 0; i < 20; i++) {
      deep = { id: `d${i}`, component: 'Stack', props: {}, children: [deep] };
    }
    const deepRes = validateRenderTree(deep);
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) expect(deepRes.code).toBe('MAX_DEPTH_EXCEEDED');
  });

  it('11. Unregistered / forged eventId is strictly rejected', () => {
    const u = compileOnce('sec-11', `:::js\nconst [n, setN] = useState(0);\n:::\n<Button id="b1" onClick={() => setN(n + 1)}>Go</Button>`);
    const loaded = sandbox.loadProgram(u);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const badEvt = sandbox.dispatchEvent({
      messageId: 'sec-11',
      programVersion: loaded.value.programVersion,
      eventId: 'v1:forged:onClick',
      payload: null,
    });
    expect(badEvt.ok).toBe(false);
    if (!badEvt.ok) expect(badEvt.error.code).toBe('UNKNOWN_EVENT_ID');
    expect(sandbox.getMessageState('sec-11')).toEqual({ 'var:n': 0 });
  });

  it('12. Revoked eventId from older programVersion cannot affect newer program', () => {
    const u1 = compileOnce('sec-12', `:::js\nconst [n, setN] = useState(1);\n:::\n<Button id="b1" onClick={() => setN(n + 10)}>Old</Button>`);
    const r1 = sandbox.loadProgram(u1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const oldEventId = r1.value.activeEventIds[0];

    // Upgrade to programVersion=2
    const u2 = { ...compileOnce('sec-12', `:::js\nconst [n, setN] = useState(1);\n:::\n<Text text={String(n)} />`), programVersion: 2 };
    const r2 = sandbox.loadProgram(u2);
    expect(r2.ok).toBe(true);

    // Try firing v1 eventId with v1 version -> REVOKED_EVENT_VERSION
    const stale1 = sandbox.dispatchEvent({
      messageId: 'sec-12',
      programVersion: 1,
      eventId: oldEventId,
      payload: null,
    });
    expect(stale1.ok).toBe(false);
    if (!stale1.ok) expect(stale1.error.code).toBe('REVOKED_EVENT_VERSION');

    // Try firing v1 eventId masquerading as v2 -> UNKNOWN_EVENT_ID
    const stale2 = sandbox.dispatchEvent({
      messageId: 'sec-12',
      programVersion: 2,
      eventId: oldEventId,
      payload: null,
    });
    expect(stale2.ok).toBe(false);
    if (!stale2.ok) expect(stale2.error.code).toBe('UNKNOWN_EVENT_ID');

    // State MUST remain unchanged (1, NOT 11)
    expect(sandbox.getMessageState('sec-12')).toEqual({ 'var:n': 1 });
  });

  it('13. Local state is strictly isolated between different messages', () => {
    const src = `:::js\nconst [n, setN] = useState(0);\n:::\n<Button id="b" onClick={() => setN(n + 1)}>{n}</Button>`;
    const rA = sandbox.loadProgram(compileOnce('msg-iso-A', src));
    const rB = sandbox.loadProgram(compileOnce('msg-iso-B', src));
    expect(rA.ok && rB.ok).toBe(true);
    if (!rA.ok || !rB.ok) return;

    sandbox.dispatchEvent({
      messageId: 'msg-iso-A',
      programVersion: 1,
      eventId: rA.value.activeEventIds[0],
      payload: null,
    });
    expect(sandbox.getMessageState('msg-iso-A')).toEqual({ 'var:n': 1 });
    expect(sandbox.getMessageState('msg-iso-B')).toEqual({ 'var:n': 0 });
  });

  it('14. Single program crash/timeout does NOT corrupt or stop other messages', () => {
    const srcGood = `:::js\nconst [v, setV] = useState(5);\n:::\n<Button id="ok" onClick={() => setV(v + 1)}>{v}</Button>`;
    const rGood = sandbox.loadProgram(compileOnce('msg-healthy', srcGood));
    expect(rGood.ok).toBe(true);
    if (!rGood.ok) return;

    // Crash another message with infinite loop
    const rBad = sandbox.evalRawForSecurityTest('msg-crash', 'while(true){}', { cpuBudgetMs: 50 });
    expect(rBad.ok).toBe(false);

    // Healthy message still executes events cleanly
    const rAfter = sandbox.dispatchEvent({
      messageId: 'msg-healthy',
      programVersion: 1,
      eventId: rGood.value.activeEventIds[0],
      payload: null,
    });
    expect(rAfter.ok).toBe(true);
    expect(sandbox.getMessageState('msg-healthy')).toEqual({ 'var:v': 6 });
  });

  it('15. Timed-out or disposed message isolates release handles & allow repeated create/dispose cycles', () => {
    for (let i = 0; i < 20; i++) {
      const id = `msg-gc-${i}`;
      const r = sandbox.loadProgram(compileOnce(id, `<Text text="cycle ${i}" />`));
      expect(r.ok).toBe(true);
      expect(sandbox.disposeMessage(id)).toBe(true);
    }
    expect(sandbox.listActiveMessages().filter((id) => id.startsWith('msg-gc-'))).toHaveLength(0);
  });
});
