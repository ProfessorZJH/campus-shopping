import { describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  type VNode,
} from '../protocol/index.ts';
import {
  BlockDeltaAssembler,
  compileCompleteSource,
  IncrementalCompilerSession,
} from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../reference/runtime/quickjsSandbox.ts';
import { splitIntoChunks } from '../server/index.ts';
import { PHASE02_STREAMING_EXAMPLES } from '../examples/streaming.ts';

function textDump(root: VNode): string {
  const out: string[] = [];
  const walk = (n: VNode) => {
    for (const k of ['text', 'label', 'value', 'title', 'hint'] as const) {
      if (n.props[k] !== undefined) out.push(String(n.props[k]));
    }
    n.children?.forEach(walk);
  };
  walk(root);
  return out.join(' | ');
}

function makeSyntaxBoundaryCuts(source: string): string[] {
  // Deliberately slice directly inside JSX tags, attributes, JS blocks, and UTF-8 words
  const cuts: string[] = [];
  const markers = ['<Stack', 'padding={', 'onClick={() => ', 'useState(', ':::', '商品', '```'];
  const points = new Set<number>([0, source.length]);
  for (const m of markers) {
    let idx = source.indexOf(m);
    if (idx !== -1) points.add(idx + Math.max(1, Math.floor(m.length / 2)));
  }
  const sorted = Array.from(points).sort((a, b) => a - b);
  for (let i = 0; i < sorted.length - 1; i++) {
    cuts.push(source.slice(sorted[i], sorted[i + 1]));
  }
  return cuts.filter(Boolean);
}

describe('Phase 02 Incremental Compiler', () => {
  it('handles UTF-8 CJK and Emoji split across raw byte chunks without corruption', () => {
    const id = createStateIdentity({ conversationId: 'utf8', messageId: 'm1', stateNamespace: 'ns1' });
    const session = new IncrementalCompilerSession(id);
    const source = '## 商品比较 🛒🔥\n\n中文与表情符号跨字节分片测试 🎉';
    const bytes = new TextEncoder().encode(source);

    // Push 1 byte at a time — guarantees splitting 3-byte CJK and 4-byte Emoji!
    let lastCode = '';
    for (let i = 0; i < bytes.length; i++) {
      const res = session.pushBytes(bytes.slice(i, i + 1), i === bytes.length - 1);
      lastCode = res.program.code;
    }
    expect(lastCode).toContain('商品比较 🛒🔥');
    expect(lastCode).toContain('中文与表情符号跨字节分片测试 🎉');
    expect(lastCode).not.toContain('\uFFFD');
    session.dispose();
  });

  it('auto-closes streaming JSX while keeping completed children visible and deferring half attributes/JS', () => {
    const id = createStateIdentity({ conversationId: 'stream', messageId: 'm-auto', stateNamespace: 'ns1' });
    const session = new IncrementalCompilerSession(id);

    const p1 = session.pushChunk('<Stack>\n  <Heading>商品比较</Heading>\n  <Grid columns={2}>', false);
    expect(p1.program.code).toContain('商品比较');
    expect(p1.program.stats.autoClosedTags).toBe(2);
    expect(p1.diagnostics.some((d) => d.code === 'AUTO_CLOSED_JSX' && d.recoverable)).toBe(true);

    // Half attribute must not crash or emit broken code
    const p2 = session.pushChunk('\n    <Button variant="prim', false);
    expect(p2.program.code).toContain('商品比较');
    expect(p2.diagnostics.some((d) => d.recoverable)).toBe(true);

    // Close attribute string, then unclosed JS block must never execute early
    const p3 = session.pushChunk('ary">Go</Button>\n  </Grid>\n</Stack>\n\n:::js\nconst [x, setX] = useState(', false);
    expect(p3.program.code).not.toContain('__useState("var:x"');
    expect(p3.diagnostics.some((d) => d.code === 'JS_INCOMPLETE_DEFERRED' && d.recoverable)).toBe(true);

    // Template literal split across chunks
    const p4 = session.pushChunk('42);\n:::\n\n<Text>{`Val=${x', false);
    expect(p4.program.code).not.toContain('Val=${x`');
    const p5 = session.pushChunk('}`}</Text>', true);
    expect(p5.program.code).toContain('Val=');
    session.dispose();
  });

  it('auto-closes unclosed Markdown code fences while streaming', () => {
    const id = createStateIdentity({ conversationId: 'md', messageId: 'm-fence', stateNamespace: 'ns1' });
    const session = new IncrementalCompilerSession(id);
    const p1 = session.pushChunk('## Note\n\n```ts\nconst a = 1;', false);
    expect(p1.diagnostics.some((d) => d.code === 'INCOMPLETE_CODE_FENCE' && d.recoverable)).toBe(true);
    const p2 = session.pushChunk('\n```', true);
    expect(p2.program.code).toContain('const a = 1;');
    session.dispose();
  });

  it('isolates errors, preserves last valid program, and enforces maxDepth', () => {
    const id = createStateIdentity({ conversationId: 'err', messageId: 'm-err', stateNamespace: 'ns1' });
    const session = new IncrementalCompilerSession(id);

    const good = session.pushChunk('## Safe\n\n<Text>All good</Text>\n\n', false);
    expect(good.preservedLastValid).toBe(false);
    expect(good.program.code).toContain('All good');

    // Append illegal JS after valid content -> MUST preserve last valid program!
    const bad = session.pushChunk(':::js\nconst x = eval("1");\n:::\n', true);
    expect(bad.preservedLastValid).toBe(true);
    expect(bad.program.code).toContain('All good');
    expect(bad.program.code).not.toContain('eval(');
    const secDiag = bad.diagnostics.find((d) => d.code === 'COMPILER_SECURITY_REJECT');
    expect(secDiag).toBeDefined();
    expect(secDiag?.recoverable).toBe(false);
    expect(secDiag?.start?.line).toBeGreaterThanOrEqual(4);
    session.dispose();

    // Enforce maxDepth
    const deepId = createStateIdentity({ conversationId: 'err', messageId: 'm-deep', stateNamespace: 'ns1' });
    const deepSession = new IncrementalCompilerSession(deepId, { maxDepth: 4 });
    expect(() =>
      deepSession.pushChunk('<Stack><Stack><Stack><Stack><Stack><Text>hi</Text></Stack></Stack></Stack></Stack></Stack>', true),
    ).toThrow(/MAX_DEPTH_EXCEEDED/);
    deepSession.dispose();
  });

  it('supports cancel, AbortSignal, dispose, and strict multi-tenant session isolation', () => {
    const ac = new AbortController();
    const idA = createStateIdentity({ tenantId: 'tenant-a', conversationId: 'c1', messageId: 'm1', stateNamespace: 'ns1' });
    const idB = createStateIdentity({ tenantId: 'tenant-b', conversationId: 'c1', messageId: 'm1', stateNamespace: 'ns1' });

    const sA = new IncrementalCompilerSession(idA, { signal: ac.signal });
    const sB = new IncrementalCompilerSession(idB);

    sA.pushChunk('## Tenant A Secret\n\n<Text>A-only</Text>\n\n', false);
    expect(() => sA.assertIdentity(idB)).toThrow(/MESSAGE_ISOLATION_VIOLATION/);
    const resB = sB.pushChunk('## Tenant B\n\n<Text>B-only</Text>', true);
    expect(resB.program.code).toContain('B-only');
    expect(resB.program.code).not.toContain('A-only');

    ac.abort();
    expect(sA.isCancelled).toBe(true);
    expect(() => sA.pushChunk('<Text>late</Text>', true)).toThrow(/SESSION_CANCELLED/);

    sA.dispose();
    sB.dispose();
    expect(sA.isDisposed).toBe(true);
    expect(() => sA.pushChunk('x', true)).toThrow(/MESSAGE_DISPOSED/);
  });

  it('produces equivalent QuickJS trees across once, single_char, random, model_style, and syntax_boundary_cut', async () => {
    const example = PHASE02_STREAMING_EXAMPLES[0]; // Bake sale
    const source = example.source.replace(example.barrierAfterMarker ?? '', '');
    const modes: Array<{ name: string; chunks: string[] }> = [
      { name: 'once', chunks: [source] },
      { name: 'single_char', chunks: splitIntoChunks(source, 'char', 1) },
      { name: 'random', chunks: splitIntoChunks(source, 'random', 15) },
      { name: 'model_style', chunks: splitIntoChunks(source, 'model', 24) },
      { name: 'syntax_boundary_cut', chunks: makeSyntaxBoundaryCuts(source) },
    ];

    const host = await QuickJsSandboxHost.create();
    const expectedTexts: string[] = [];

    try {
      for (const mode of modes) {
        const identity = createStateIdentity({
          conversationId: 'equiv',
          messageId: `msg-${mode.name}`,
          stateNamespace: `ns-${mode.name}`,
        });
        const session = new IncrementalCompilerSession(identity);
        const assembler = new BlockDeltaAssembler(identity);
        let assembledCode = '';
        let finalProg = null;
        for (let i = 0; i < mode.chunks.length; i++) {
          const isFinal = i === mode.chunks.length - 1;
          const res = session.pushChunk(mode.chunks[i], isFinal);
          const applied = assembler.apply(res.delta);
          expect(applied.status).not.toBe('rejected');
          expect(applied.status).not.toBe('gap_missing_base');
          if (applied.program) assembledCode = applied.program.code;
          finalProg = res.program;
        }
        expect(finalProg).not.toBeNull();
        // Delta assembler output matches full compiled ProgramUpdate byte-for-byte!
        expect(assembledCode).toBe(finalProg!.code);

        const loaded = host.loadProgram(finalProg!);
        expect(loaded.ok).toBe(true);
        if (loaded.ok) {
          expectedTexts.push(textDump(loaded.value.tree));
        }
        session.dispose();
      }
    } finally {
      host.disposeAll();
    }

    // All 5 chunking strategies yield identical semantic rendered output!
    expect(new Set(expectedTexts).size).toBe(1);
    expect(expectedTexts[0]).toContain('$20 raised');
    expect(expectedTexts[0]).toContain('Live Revenue Projection');
    expect(PROTOCOL_VERSION_TAG).toBe('genui-proto/1.0.0');
  });
});
