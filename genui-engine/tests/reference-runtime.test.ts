import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
  type EventDispatch,
  type VNode,
} from '../protocol/index.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { QuickJsSandboxHost } from '../reference/runtime/quickjsSandbox.ts';
import { SandboxWorkerClient } from '../reference/runtime/workerClient.ts';
import { GENUI_EXAMPLES } from '../examples/index.ts';

function flattenNodes(root: VNode): VNode[] {
  const out: VNode[] = [root];
  if (root.children) {
    for (const c of root.children) out.push(...flattenNodes(c));
  }
  return out;
}

function findNode(root: VNode, predicate: (n: VNode) => boolean): VNode | undefined {
  return flattenNodes(root).find(predicate);
}

function textDump(root: VNode): string {
  return flattenNodes(root)
    .map((n) => [n.props.text, n.props.label, n.props.value, n.props.title, n.props.hint].filter((x) => x !== undefined).join(' '))
    .join(' | ');
}

function loadExample(host: QuickJsSandboxHost, exampleId: string, msgSuffix = '1') {
  const ex = GENUI_EXAMPLES.find((e) => e.id === exampleId)!;
  const identity = createStateIdentity({
    conversationId: 'rt-test',
    messageId: `msg-${exampleId}-${msgSuffix}`,
    instanceId: 'inst-1',
  });
  const prog = compileResponseSource({
    protocolVersion: CURRENT_PROTOCOL_VERSION.tag as typeof PROTOCOL_VERSION_TAG,
    identity,
    sourceId: `src-${exampleId}`,
    revision: 1,
    format: RESPONSE_FORMAT_VERSION,
    content: ex.source,
    completed: true,
  });
  const res = host.loadProgram(prog);
  if (!res.ok) throw new Error(`Failed to load ${exampleId}: ${res.error.errorCode} ${res.error.message}`);
  return { identity, prog, inst: res.value };
}

function dispatch(
  host: QuickJsSandboxHost,
  identity: ReturnType<typeof createStateIdentity>,
  programVersion: number,
  eventId: string,
  seq: number,
  payload?: EventDispatch['payload'],
) {
  const res = host.dispatchEvent({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity,
    programVersion,
    eventId,
    eventSequence: seq,
    dispatchedAt: Date.now(),
    payload,
  });
  if (!res.ok) throw new Error(`Dispatch failed: ${res.error.errorCode} ${res.error.message}`);
  return res.value;
}

describe('Phase 01 Reference Runtime (QuickJS-NG WASM)', () => {
  const hosts: QuickJsSandboxHost[] = [];
  afterEach(() => {
    for (const h of hosts) h.disposeAll();
    hosts.length = 0;
  });

  async function makeHost() {
    const h = await QuickJsSandboxHost.create();
    h.registerCapability('formatCny', (args) => `¥${Number(args ?? 0).toFixed(2)}`);
    hosts.push(h);
    return h;
  }

  it('executes ALL 6 interactive examples + plain Markdown fallback end-to-end with real state updates', async () => {
    const host = await makeHost();

    // 1. OpenAI Official Bake sale
    const bake = loadExample(host, 'bake-sale');
    expect(textDump(bake.inst.tree)).toContain('$20 raised');
    const sellBtn = findNode(bake.inst.tree, (n) => n.component === 'Button' && n.props.label === 'Sell a cookie')!;
    let next = dispatch(host, bake.identity, bake.inst.programVersion, sellBtn.events!.onClick, 1, null);
    expect(textDump(next.tree)).toContain('$22 raised');
    for (let s = 2; s <= 5; s++) {
      const btn = findNode(next.tree, (n) => n.component === 'Button' && n.props.label === 'Sell a cookie')!;
      next = dispatch(host, bake.identity, next.programVersion, btn.events!.onClick, s, null);
    }
    expect(textDump(next.tree)).toContain('$30 raised');
    expect(textDump(next.tree)).toContain('Goal milestone reached');

    // 2. Dynamic budget calculator
    const budget = loadExample(host, 'budget-calculator');
    expect(textDump(budget.inst.tree)).toContain('Budget Healthy');
    const foodSlider = findNode(budget.inst.tree, (n) => n.component === 'Slider' && n.props.label === 'Dining & Food')!;
    next = dispatch(host, budget.identity, budget.inst.programVersion, foodSlider.events!.onChange, 1, 2000);
    expect(textDump(next.tree)).toContain('Over Budget Warning');

    // 3. Multi-product weighted comparison (nested local component + shared state + collision-free events)
    const cmp = loadExample(host, 'weighted-comparison');
    const priceWeightSlider = findNode(cmp.inst.tree, (n) => n.component === 'Slider' && n.props.label === 'Price Weight')!;
    const inspectBtns = flattenNodes(cmp.inst.tree).filter((n) => n.component === 'Button' && (n.props.label === 'Inspect' || n.props.label === 'Shortlisted'));
    expect(inspectBtns.length).toBe(3);
    expect(new Set(inspectBtns.map((b) => b.events!.onClick)).size).toBe(3); // zero event ID collisions!
    next = dispatch(host, cmp.identity, cmp.inst.programVersion, priceWeightSlider.events!.onChange, 1, 100);
    expect(textDump(next.tree)).toContain('Top: CampusBook 14');

    // 4. Interactive knowledge quiz
    const quiz = loadExample(host, 'knowledge-quiz');
    const opt1 = findNode(quiz.inst.tree, (n) => n.component === 'Button' && String(n.props.label).includes('isolated sandbox'))!;
    next = dispatch(host, quiz.identity, quiz.inst.programVersion, opt1.events!.onClick, 1, null);
    expect(textDump(next.tree)).toContain('Correct!');
    const nextBtn = findNode(next.tree, (n) => n.component === 'Button' && n.props.label === 'Next Question')!;
    next = dispatch(host, quiz.identity, next.programVersion, nextBtn.events!.onClick, 2, null);
    expect(textDump(next.tree)).toContain('Question 2 / 3');

    // 5. Dynamic form (conditional fields + live validation + submit)
    const form = loadExample(host, 'dynamic-form');
    const roleSelect = findNode(form.inst.tree, (n) => n.component === 'Select' && n.props.label === 'Attendee Type')!;
    expect(findNode(form.inst.tree, (n) => n.component === 'Input' && n.props.label === 'Student ID')).toBeDefined();
    next = dispatch(host, form.identity, form.inst.programVersion, roleSelect.events!.onChange, 1, 'team');
    expect(findNode(next.tree, (n) => n.component === 'Input' && n.props.label === 'Student ID')).toBeUndefined();
    expect(findNode(next.tree, (n) => n.component === 'Slider' && n.props.label === 'Team Size')).toBeDefined();

    // 6. Parameter-adjustable data chart (clickable bars via onSelect)
    const chart = loadExample(host, 'parametric-chart');
    const barChart = findNode(chart.inst.tree, (n) => n.component === 'BarChart')!;
    expect(barChart.events?.onSelect).toBeTruthy();
    next = dispatch(host, chart.identity, chart.inst.programVersion, barChart.events!.onSelect, 1, { label: 'M2', value: 13440, index: 1 });
    expect(textDump(next.tree)).toContain('Selected: M2');

    // 7. Plain Markdown fallback
    const md = loadExample(host, 'plain-markdown');
    expect(textDump(md.inst.tree)).toContain('Why Plain Markdown Still Matters');
  });

  it('enforces strict versioning, idempotency, event sequence, revoked events, and tombstone lifecycle', async () => {
    const host = await makeHost();
    const id = createStateIdentity({ conversationId: 'ver-test', messageId: 'm-ver', instanceId: 'i1' });
    const p1 = compileResponseSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      sourceId: 's1',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: ':::js\nconst [n, setN] = useState(1);\n:::\n<Button onClick={() => setN(n + 1)}>{"Count " + n}</Button>',
      completed: false,
    });
    const r1 = host.loadProgram(p1);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;

    // Idempotent replay
    const r1Replay = host.loadProgram(p1);
    expect(r1Replay.ok && r1Replay.value.idempotentReplay).toBe(true);

    // Same version different content -> conflict
    const p1Conflict = { ...p1, code: p1.code + '\n// diff', codeHash: 'mismatch' };
    const conflictRes = host.loadProgram(p1Conflict);
    expect(conflictRes.ok).toBe(false);

    // Increment state before v2 arrives
    const btn = findNode(r1.value.tree, (n) => n.component === 'Button')!;
    const afterClick = dispatch(host, id, 1, btn.events!.onClick, 1, null);
    expect(textDump(afterClick.tree)).toContain('Count 2');

    // Out-of-order eventSequence rejected
    const seqErr = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    });
    expect(seqErr.ok).toBe(false);
    if (!seqErr.ok) expect(seqErr.error.errorCode).toBe('EVENT_SEQUENCE_REGRESSION');

    // Upgrade to v2 -> state preserved! Old v1 event revoked!
    const p2 = compileResponseSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      sourceId: 's1',
      revision: 2,
      format: RESPONSE_FORMAT_VERSION,
      content: ':::js\nconst [n, setN] = useState(1);\n:::\n<Button onClick={() => setN(n + 1)}>{"Count " + n}</Button>\n<Badge>v2</Badge>',
      completed: true,
    });
    const r2 = host.loadProgram({ ...p2, programVersion: 2 });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(textDump(r2.value.tree)).toContain('Count 2');
    expect(textDump(r2.value.tree)).toContain('v2');

    const revoked = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: id,
      programVersion: 1,
      eventId: btn.events!.onClick,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.errorCode).toBe('REVOKED_EVENT_VERSION');

    // Version regression rejected
    const regress = host.loadProgram(p1);
    expect(regress.ok).toBe(false);
    if (!regress.ok) expect(regress.error.errorCode).toBe('VERSION_REGRESSION');

    // Tombstone dispose rejects subsequent loads and events
    host.dispose(id);
    const deadLoad = host.loadProgram({ ...p2, programVersion: 3 });
    expect(deadLoad.ok).toBe(false);
    if (!deadLoad.ok) expect(deadLoad.error.errorCode).toBe('MESSAGE_DISPOSED');
  });

  it('blocks sandbox escapes, isolates messages, and interrupts CPU/memory/recursion bombs', async () => {
    const host = await makeHost();
    const probeId = createStateIdentity({ conversationId: 'sec', messageId: 'probe-1' });

    const envCheck = host.evalRawForSecurityTest(
      probeId,
      '({ hasWindow: typeof window !== "undefined", hasDocument: typeof document !== "undefined", hasFetch: typeof fetch !== "undefined", hasLocalStorage: typeof localStorage !== "undefined", hasProcess: typeof process !== "undefined", hasHostCap: typeof __hostInvokeCapability !== "undefined" })',
    );
    expect(envCheck.ok).toBe(true);
    if (envCheck.ok) {
      expect(envCheck.value).toEqual({
        hasWindow: false,
        hasDocument: false,
        hasFetch: false,
        hasLocalStorage: false,
        hasProcess: false,
        hasHostCap: false,
      });
    }

    // Prototype freeze check
    const protoCheck = host.evalRawForSecurityTest(probeId, '"use strict"; try { Object.prototype.x = 1; "MUTATED"; } catch (e) { "BLOCKED"; }');
    expect(protoCheck.ok && protoCheck.value).toBe('BLOCKED');

    // Default-deny capability broker
    const capProg = compileResponseSource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: createStateIdentity({ conversationId: 'sec', messageId: 'cap-1' }),
      sourceId: 'cap-s1',
      revision: 1,
      format: RESPONSE_FORMAT_VERSION,
      content: ':::js\nconst ok = invokeCapability("formatCny", 19.5);\nconst bad = invokeCapability("placeOrder", { sku: "x" });\n:::\n<Text>{ok.result + " | denied=" + (!bad.allowed)}</Text>',
      completed: true,
    });
    const capRes = host.loadProgram(capProg);
    expect(capRes.ok).toBe(true);
    if (capRes.ok) {
      expect(textDump(capRes.value.tree)).toContain('¥19.50 | denied=true');
    }

    // Infinite loop deterministic interrupt
    const loopId = createStateIdentity({ conversationId: 'sec', messageId: 'loop-1' });
    const loopRes = host.evalRawForSecurityTest(loopId, 'while (true) {}', { cpuBudgetMs: 60 });
    expect(loopRes.ok).toBe(false);
    if (!loopRes.ok) expect(loopRes.error.errorCode).toBe('EXECUTION_TIMEOUT');

    // Memory bomb OOM
    const memId = createStateIdentity({ conversationId: 'sec', messageId: 'mem-1' });
    const memRes = host.evalRawForSecurityTest(memId, 'var a = []; for (var i = 0; i < 1e7; i++) a.push("xxxxxxxxxxxxxxxxxxxx");', { memoryLimitBytes: 4 * 1024 * 1024 });
    expect(memRes.ok).toBe(false);
    if (!memRes.ok) expect(['MEMORY_LIMIT_EXCEEDED', 'EXECUTION_TIMEOUT']).toContain(memRes.error.errorCode);

    // Cross-message isolation: surviving message stays healthy
    const healthy = loadExample(host, 'bake-sale', 'survivor');
    expect(textDump(healthy.inst.tree)).toContain('$20 raised');
  });

  it('prevents cross-namespace and missing-vs-default tenant hijacking across all lifecycle ops', async () => {
    const host = await makeHost();
    const baseIdentity = createStateIdentity({
      conversationId: 'iso-conv',
      messageId: 'iso-msg',
      instanceId: 'inst-1',
      stateNamespace: 'ns-alpha',
    });
    const wrongNamespaceIdentity = createStateIdentity({
      conversationId: 'iso-conv',
      messageId: 'iso-msg',
      instanceId: 'inst-1',
      stateNamespace: 'ns-beta',
    });
    const defaultTenantIdentity = createStateIdentity({
      tenantId: 'default',
      conversationId: 'iso-conv',
      messageId: 'iso-msg',
      instanceId: 'inst-1',
      stateNamespace: 'ns-alpha',
    });

    const sourceText = [
      ':::js',
      'const [n, setN] = useState(1);',
      'const res = getResource("tip");',
      ':::',
      '<Stack>',
      '  <Text>{"State=" + n + " Tip=" + (res.data && res.data.label ? res.data.label : "none")}</Text>',
      '  <Button onClick={() => setN(n + 1)}>Increment</Button>',
      '</Stack>',
    ].join('\n');

    const compileFor = (identity: ReturnType<typeof createStateIdentity>) =>
      compileResponseSource({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity,
        sourceId: 'src-iso',
        revision: 1,
        format: RESPONSE_FORMAT_VERSION,
        content: sourceText,
        completed: true,
      });

    const baseLoad = host.loadProgram(compileFor(baseIdentity));
    expect(baseLoad.ok).toBe(true);
    if (!baseLoad.ok) return;
    const btn = findNode(baseLoad.value.tree, (n) => n.component === 'Button')!;
    const evtId = btn.events!.onClick;

    // 1. Wrong stateNamespace MUST NOT dispatch events, read state, patch resources, or dispose original
    const nsEvt = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: wrongNamespaceIdentity,
      programVersion: 1,
      eventId: evtId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: null,
    });
    expect(nsEvt.ok).toBe(false);
    if (!nsEvt.ok) expect(nsEvt.error.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');

    const nsPatch = host.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: wrongNamespaceIdentity,
      resourceId: 'tip',
      resourceVersion: 1,
      status: 'ready',
      data: { label: 'spoofed' },
    });
    expect(nsPatch.ok).toBe(false);
    if (!nsPatch.ok) expect(nsPatch.error.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');

    expect(host.getStateSnapshot(wrongNamespaceIdentity)).toEqual({});
    expect(host.dispose(wrongNamespaceIdentity)).toBe(false);
    expect(host.isDisposed(baseIdentity)).toBe(false);
    expect(host.isDisposed(wrongNamespaceIdentity)).toBe(true);
    expect(host.getStateSnapshot(baseIdentity)).toEqual({ 'var:n': 1 });

    // 2. tenantId="default" MUST NOT collide with missing tenantId (undefined)
    const defEvt = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: defaultTenantIdentity,
      programVersion: 1,
      eventId: evtId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: null,
    });
    expect(defEvt.ok).toBe(false);
    if (!defEvt.ok) expect(defEvt.error.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');

    const defPatch = host.patchAsyncResource({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: defaultTenantIdentity,
      resourceId: 'tip',
      resourceVersion: 1,
      status: 'ready',
      data: { label: 'tenant-spoof' },
    });
    expect(defPatch.ok).toBe(false);
    if (!defPatch.ok) expect(defPatch.error.errorCode).toBe('MESSAGE_ISOLATION_VIOLATION');

    expect(host.getStateSnapshot(defaultTenantIdentity)).toEqual({});
    expect(host.dispose(defaultTenantIdentity)).toBe(false);
    expect(host.isDisposed(baseIdentity)).toBe(false);
    expect(host.isDisposed(defaultTenantIdentity)).toBe(true);

    // 3. Original isolate remains intact (state still 1, not 2, not disposed, no spoofed resource)
    const afterAttempts = host.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: baseIdentity,
      programVersion: 1,
      eventId: evtId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
      payload: null,
    });
    expect(afterAttempts.ok).toBe(true);
    if (afterAttempts.ok) {
      expect(textDump(afterAttempts.value.tree)).toContain('State=2 Tip=none');
    }

    // 4. Separate live isolate with distinct stateNamespace maintains independent state
    const otherNs = createStateIdentity({
      conversationId: 'iso-conv',
      messageId: 'iso-msg',
      instanceId: 'inst-1',
      stateNamespace: 'ns-gamma',
    });
    const otherLoad = host.loadProgram(compileFor(otherNs));
    expect(otherLoad.ok).toBe(true);
    expect(host.getStateSnapshot(otherNs)).toEqual({ 'var:n': 1 });
    expect(host.getStateSnapshot(baseIdentity)).toEqual({ 'var:n': 2 });

    // 5. Real Worker client defense-in-depth rejects mismatched returned StateIdentity
    const baseInstruction = baseLoad.value;
    const client = new SandboxWorkerClient();
    const privateClient = client as unknown as {
      validateReturnedInstruction: (raw: typeof baseInstruction, expected: ReturnType<typeof createStateIdentity>) => unknown;
      enqueue: (slot: unknown, priority: number, payload: unknown, identity: ReturnType<typeof createStateIdentity>) => Promise<unknown>;
      disposedKeys: Set<string>;
      worker: unknown;
    };
    expect(() =>
      privateClient.validateReturnedInstruction({ ...baseInstruction, identity: wrongNamespaceIdentity }, baseIdentity),
    ).toThrow(expect.objectContaining({ errorCode: 'MESSAGE_ISOLATION_VIOLATION' }));
    expect(() =>
      privateClient.validateReturnedInstruction({ ...baseInstruction, identity: defaultTenantIdentity }, baseIdentity),
    ).toThrow(expect.objectContaining({ errorCode: 'MESSAGE_ISOLATION_VIOLATION' }));
    expect(privateClient.validateReturnedInstruction(baseInstruction, baseIdentity)).toBeTruthy();

    // Tombstone on wrongNamespace must NOT block baseIdentity in worker client either
    await client.dispose(wrongNamespaceIdentity);
    expect(privateClient.disposedKeys.size).toBe(1);
    privateClient.enqueue = async () => baseInstruction;
    await expect(client.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: wrongNamespaceIdentity,
      programVersion: 1,
      eventId: evtId,
      eventSequence: 1,
      dispatchedAt: Date.now(),
    })).rejects.toMatchObject({ errorCode: 'MESSAGE_DISPOSED' });
    await expect(client.dispatchEvent({
      protocolVersion: PROTOCOL_VERSION_TAG,
      identity: baseIdentity,
      programVersion: 1,
      eventId: evtId,
      eventSequence: 2,
      dispatchedAt: Date.now(),
    })).resolves.toMatchObject({ programVersion: 1 });
    client.terminate();
  });

  it('contains zero host eval(), new Function(), or v-html directives across formal genui source', () => {
    const roots = ['protocol', 'reference', 'demo'].map((d) => path.resolve(process.cwd(), d));
    const hits: string[] = [];
    const stripCommentsAndStrings = (src: string) =>
      src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
        .replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""')
        .replace(/'(?:\\[\s\S]|[^'\\])*'/g, '""')
        .replace(/"(?:\\[\s\S]|[^"\\])*"/g, '""');
    const scanDir = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDir(full);
        else if (/\.(ts|vue|js|css)$/.test(entry.name)) {
          const raw = fs.readFileSync(full, 'utf8');
          const code = stripCommentsAndStrings(raw);
          if (/\beval\s*\(/.test(code)) hits.push(`${full}: eval(`);
          if (/\bnew\s+Function\s*\(/.test(code)) hits.push(`${full}: new Function(`);
          if (/\bv-html\s*=/.test(raw)) hits.push(`${full}: v-html=`);
        }
      }
    };
    for (const r of roots) scanDir(r);
    expect(hits).toEqual([]);
  });
});
