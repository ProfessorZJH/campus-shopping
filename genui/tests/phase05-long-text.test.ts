import { afterEach, describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_LIMITS,
  PROTOCOL_VERSION_TAG,
  type ProgramUpdate,
  type VNode,
} from '../protocol/index.ts';
import type { ProviderIdentity } from '../generation/sessionProtocol.ts';
import { compileMarkdownBlock, splitSafeTextChunks } from '../reference/compiler/markdown.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';
import type { LlmProviderAdapter, LlmStreamCallInput, ProviderStreamEvent } from '../server/providers.ts';

function hasBrokenSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function collectText(node: VNode): string {
  const parts: string[] = [];
  if (typeof node.props.text === 'string') parts.push(node.props.text);
  if (Array.isArray(node.children)) {
    for (const c of node.children) parts.push(collectText(c));
  }
  return parts.join('');
}

function findButtonEventId(node: VNode): string | null {
  if (node.component === 'Button' && node.events?.onClick) return node.events.onClick;
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      const hit = findButtonEventId(c);
      if (hit) return hit;
    }
  }
  return null;
}

function makeStringOfLength(kind: 'zh' | 'en' | 'emoji', targetLen: number): string {
  if (kind === 'zh') {
    const unit = '校园智能导购长文本测试数据';
    return unit.repeat(Math.ceil(targetLen / unit.length)).slice(0, targetLen);
  }
  if (kind === 'en') {
    return 'A'.repeat(targetLen);
  }
  // Emoji surrogate pairs (2 UTF-16 code units each)
  const pairs = Math.floor(targetLen / 2);
  const tail = targetLen % 2 === 1 ? '!' : '';
  return '😀'.repeat(pairs) + tail;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForTerminal(service: GenerationSessionService, sessionId: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const s = service.getSummary(sessionId);
    if (s && ['COMPLETED', 'CANCELLED', 'FAILED'].includes(s.status)) return s;
    await waitMs(15);
  }
  throw new Error('session timeout');
}

class ScriptedProvider implements LlmProviderAdapter {
  readonly identity: ProviderIdentity = {
    kind: 'mock-test',
    name: 'mock-fault-injector',
    model: 'scripted/1.0',
    baseUrlRedacted: 'local://scripted',
    degradedReason: 'MOCK_TEST_PROVIDER_EXPLICITLY_SELECTED',
  };
  callCount = 0;
  private readonly script: (input: LlmStreamCallInput) => AsyncIterable<ProviderStreamEvent>;
  constructor(script: (input: LlmStreamCallInput) => AsyncIterable<ProviderStreamEvent>) {
    this.script = script;
  }
  streamChat(input: LlmStreamCallInput): AsyncIterable<ProviderStreamEvent> {
    this.callCount += 1;
    return this.script(input);
  }
}

function compileToProgram(id: ReturnType<typeof createStateIdentity>, source: string): ProgramUpdate {
  const compiler = new IncrementalCompilerSession(id);
  const res = compiler.pushChunk(source, true);
  compiler.dispose();
  const assembler = new BlockDeltaAssembler(id);
  const applied = assembler.apply(res.delta);
  if (applied.status !== 'applied' || !applied.program) {
    throw new Error(`Failed to assemble program: ${applied.status}`);
  }
  return applied.program;
}

describe('Phase 05 Long Markdown Text Safe Splitting & Protocol Integrity', () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('splits 4095, 4096, 4097, 5750, and 10000 chars losslessly across Chinese, English, and Emoji without breaking surrogate pairs', () => {
    for (const len of [4095, 4096, 4097, 5750, 10000]) {
      for (const kind of ['zh', 'en', 'emoji'] as const) {
        const input = makeStringOfLength(kind, len);
        expect(input.length).toBe(len);
        const chunks = splitSafeTextChunks(input, PROTOCOL_LIMITS.maxStringLen);
        if (len <= PROTOCOL_LIMITS.maxStringLen) {
          expect(chunks.length).toBe(1);
        } else {
          expect(chunks.length).toBeGreaterThanOrEqual(2);
        }
        expect(chunks.every((c) => c.length > 0 && c.length <= PROTOCOL_LIMITS.maxStringLen)).toBe(true);
        expect(chunks.every((c) => !hasBrokenSurrogate(c))).toBe(true);
        expect(chunks.join('')).toBe(input);
      }
    }
  });

  it('keeps protocol maxStringLen=4096 intact for explicit oversized JSX props and keeps security rejections', async () => {
    const id = createStateIdentity({ conversationId: 'proto-cap', messageId: 'm1' });
    const host = await QuickJsSandboxHost.create();
    try {
      const tooLongProg = compileToProgram(id, `<Text text={"${'X'.repeat(4097)}"} />`);
      const res = host.loadProgram(tooLongProg);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.errorCode).toBe('INVALID_PROP_VALUE');
      }
    } finally {
      host.disposeAll();
    }

    // Security rejection inside long interpolated Markdown must still throw!
    expect(() =>
      compileMarkdownBlock('sec-md', 'A'.repeat(4500) + '{eval("1")}'),
    ).toThrow(/COMPILER_SECURITY_REJECT/);
  });

  it('renders unsegmented 4095/4096/4097/5750/10000 char prose (zh/en/emoji) equivalently in QuickJS without INVALID_PROP_VALUE', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      for (const len of [4095, 4096, 4097, 5750, 10000]) {
        for (const kind of ['zh', 'en', 'emoji'] as const) {
          const text = makeStringOfLength(kind, len);
          const id = createStateIdentity({ conversationId: `lt-${len}-${kind}`, messageId: 'm1' });
          const prog = compileToProgram(id, text);
          const res = host.loadProgram(prog);
          expect(res.ok, `len=${len} kind=${kind}: ${res.ok ? '' : res.error.message}`).toBe(true);
          if (res.ok) {
            expect(collectText(res.value.tree)).toBe(text);
          }
        }
      }
    } finally {
      host.disposeAll();
    }
  });

  it('recovers the EXACT reviewer 230-chunk unsegmented session (~5750 chars) from BOTH afterSeq=0 and afterSeq=100 with clickable state 42->43', async () => {
    const header = [
      '## Long Stream Counter',
      '',
      ':::js',
      'const [count, setCount] = useState(42);',
      ':::',
      '',
      '<Row>',
      '  <Text>{"COUNT=" + count}</Text>',
      '  <Button onClick={() => setCount(count + 1)}>Increment</Button>',
      '</Row>',
      '',
    ].join('\n');
    const chunks = Array.from({ length: 230 }, (_, i) => `Seg-${String(i + 1).padStart(3, '0')}: long-no-break-ok `);
    const bodyText = chunks.join('').trim();
    expect(bodyText.length).toBeGreaterThan(5000);
    const expectedFull = header + chunks.join('');

    const provider = new ScriptedProvider(async function* () {
      yield { kind: 'content', text: header };
      for (const c of chunks) yield { kind: 'content', text: c };
      yield { kind: 'done', finishReason: 'stop' };
    });

    const service = new GenerationSessionService({ mockProvider: provider });
    const { server, cleanupAll } = createCompileServer({ generationService: service });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    closers.push(async () => {
      cleanupAll();
      await new Promise<void>((r) => server.close(() => r()));
    });

    const id = createStateIdentity({ conversationId: 'rev-long', messageId: 'm-230' });
    const started = service.startSession({
      identity: id,
      prompt: 'long unsegmented prose with counter',
      providerMode: 'mock',
      coalesceMs: 50,
    });
    const fin = await waitForTerminal(service, started.sessionId);
    expect(fin.status).toBe('COMPLETED');
    expect(provider.callCount).toBe(1);

    const refCompiler = new IncrementalCompilerSession(id);
    refCompiler.pushChunk(expectedFull, true);
    refCompiler.dispose();

    const recoveredTrees: string[] = [];
    for (const afterSeq of [0, 100]) {
      const client = new GenerationClient(url);
      let source = '';
      let finalProg: ProgramUpdate | null = null;
      let doneCount = 0;
      let errCount = 0;

      await client.streamSession(
        started.sessionId,
        id,
        {
          onSourceChunk(c) { source += c; },
          onSourceSync(full) { source = full; },
          onProgram(p) { finalProg = p; },
          onDone() { doneCount += 1; },
          onError() { errCount += 1; },
        },
        { startAfterSeq: afterSeq },
      );

      expect(errCount, `afterSeq=${afterSeq}`).toBe(0);
      expect(doneCount, `afterSeq=${afterSeq}`).toBe(1);
      expect(source, `afterSeq=${afterSeq}`).toBe(expectedFull);
      expect(finalProg).not.toBeNull();
      expect(provider.callCount).toBe(1);

      const host = await QuickJsSandboxHost.create();
      try {
        const applied = host.loadProgram(finalProg!);
        expect(applied.ok, `afterSeq=${afterSeq}: ${applied.ok ? '' : applied.error.message}`).toBe(true);
        if (!applied.ok) continue;

        const renderedText = collectText(applied.value.tree);
        expect(renderedText).toContain('COUNT=42');
        expect(renderedText).toContain(bodyText);
        recoveredTrees.push(renderedText);

        const eventId = findButtonEventId(applied.value.tree);
        expect(eventId).not.toBeNull();
        const clickRes = host.dispatchEvent({
          protocolVersion: PROTOCOL_VERSION_TAG,
          identity: id,
          programVersion: finalProg!.programVersion,
          eventId: eventId!,
          eventSequence: 1,
          dispatchedAt: Date.now(),
          payload: null,
        });
        expect(clickRes.ok).toBe(true);
        if (clickRes.ok) {
          expect(collectText(clickRes.value.tree)).toContain('COUNT=43');
        }
      } finally {
        host.disposeAll();
      }
    }
    expect(recoveredTrees[0]).toBe(recoveredTrees[1]);
  }, 20_000);
});
