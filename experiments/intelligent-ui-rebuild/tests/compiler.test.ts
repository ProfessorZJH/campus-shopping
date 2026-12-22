import { describe, expect, it } from 'vitest';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { autoCloseJsx } from '../compiler/tokenizer.ts';

describe('Incremental Server-Side Compiler', () => {
  it('caches completed blocks and only recompiles newly arrived tail chunks', () => {
    const session = new IncrementalCompilerSession('msg-inc-1');

    const u1 = session.push(
      `## Title\n\n:::js\nconst [x, setX] = useState(10);\n:::\n\n<Slider id="s1" value={x} onChange={(v) => setX(v)} />\n`,
      false,
    );
    expect(u1.programVersion).toBe(1);
    expect(u1.cachedBlocks).toBe(0);
    expect(u1.recompiledBlocks).toBe(3); // heading + js + jsx
    expect(u1.code).toContain('__useState("var:x"');

    const u2 = session.push(
      `\n:::js\nconst doubled = x * 2;\n:::\n\n<Metric id="m1" label="Doubled" value={String(doubled)} />\n`,
      true,
    );
    expect(u2.programVersion).toBe(2);
    expect(u2.cachedBlocks).toBe(3); // all 3 previous blocks reused from cache!
    expect(u2.recompiledBlocks).toBe(2); // only 2 new blocks compiled!
    expect(u2.compiledBlocks).toBe(5);
    expect(u2.completed).toBe(true);
  });

  it('auto-closes open JSX start tags while streaming children', () => {
    const partial = `<Stack gap={12}><Heading level={2} text="Streaming" /><Row gap={8}><Badge label="Live" />`;
    const res = autoCloseJsx(partial);
    expect(res.usable).toBe(true);
    expect(res.autoClosedTags).toBe(2);
    expect(res.code).toBe(`${partial}</Row></Stack>`);

    const session = new IncrementalCompilerSession('msg-autoclose');
    const u1 = session.push(partial, false);
    expect(u1.autoClosedTags).toBe(2);
    expect(u1.code).toContain('__h("Stack"');
    expect(u1.code).toContain('__h("Badge"');
  });

  it('defers incomplete :::js logic blocks until closing ::: delimiter arrives', () => {
    const session = new IncrementalCompilerSession('msg-js-defer');
    const u1 = session.push(`## Header\n\n:::js\nconst [a, setA] = useState(`, false);
    expect(u1.warnings.some((w) => w.code === 'JS_BLOCK_PENDING')).toBe(true);
    expect(u1.code).toContain('__h("Heading"');

    const u2 = session.push(`42);\n:::\n\n<Text text={String(a)} />\n`, true);
    expect(u2.warnings.some((w) => w.code === 'JS_BLOCK_PENDING')).toBe(false);
    expect(u2.code).toContain('__useState("var:a"');
  });

  it('detects AsyncResource tags during compilation for early server pre-fetch', () => {
    const u = compileOnce(
      'msg-async',
      `<AsyncResource id="ar1" resourceId="dorm-tip" query="dorm-budget" label="Tips" />`,
    );
    expect(u.asyncResources).toHaveLength(1);
    expect(u.asyncResources[0]).toMatchObject({ resourceId: 'dorm-tip', query: 'dorm-budget' });
  });

  it('downgrades unknown JSX components cleanly without crashing', () => {
    const u = compileOnce('msg-unk', `<EvilWidget foo="bar" />`);
    expect(u.warnings.some((w) => w.code === 'UNKNOWN_COMPONENT_DOWNGRADED')).toBe(true);
    expect(u.code).toContain('__h("Alert"');
  });

  it('rejects forbidden syntax constructs at compile time (Layer 0 defense)', () => {
    expect(() => compileOnce('m1', `:::js\nimport fs from "fs";\n:::`)).toThrow(/COMPILER_SECURITY_REJECT/);
    expect(() => compileOnce('m2', `:::js\neval("1+1");\n:::`)).toThrow(/COMPILER_SECURITY_REJECT/);
    expect(() => compileOnce('m3', `:::js\nnew Function("return 1")();\n:::`)).toThrow(/COMPILER_SECURITY_REJECT/);
    expect(() => compileOnce('m4', `:::js\nconst o = {}; o.__proto__.x = 1;\n:::`)).toThrow(/COMPILER_SECURITY_REJECT/);
    expect(() => compileOnce('m5', `<Text innerHTML="<b>x</b>" />`)).toThrow(/COMPILER_SECURITY_REJECT/);
    // Markdown inline interpolation must also enforce Layer-0 AST security & prevent breakout injection
    expect(() => compileOnce('m6', `Hello {eval("1+1")}`)).toThrow(/COMPILER_SECURITY_REJECT/);
    expect(() => compileOnce('m7', `Hello {__proto__}`)).toThrow(/COMPILER_SECURITY_REJECT/);
    const breakout = compileOnce('m8', `Hello {1)); alert(1); (1}`);
    expect(breakout.code).not.toContain('__txt(1))');
  });
});
