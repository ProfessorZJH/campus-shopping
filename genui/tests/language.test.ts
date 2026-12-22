import { describe, expect, it } from 'vitest';
import {
  createStateIdentity,
  CURRENT_PROTOCOL_VERSION,
  RESPONSE_FORMAT_VERSION,
  type ResponseSource,
} from '../protocol/index.ts';
import { compileResponseSource, ReferenceCompilerSession } from '../reference/compiler/index.ts';
import { autoCloseJsx } from '../reference/compiler/tokenizer.ts';

function makeSource(content: string, completed = true): ResponseSource {
  return {
    protocolVersion: CURRENT_PROTOCOL_VERSION.tag as ResponseSource['protocolVersion'],
    identity: createStateIdentity({ conversationId: 'lang-test', messageId: 'm1', instanceId: 'i1' }),
    sourceId: 'src-1',
    revision: 1,
    format: RESPONSE_FORMAT_VERSION,
    content,
    completed,
  };
}

describe('Phase 01 Response Language (genui-mdx/1.0)', () => {
  it('supports mixed Markdown + :::js::: + lowercase JSX aliases and Bake sale interpolation', () => {
    const prog = compileResponseSource(
      makeSource(`## Bake sale

:::js
const [n, setN] = useState(10);
:::

\${n * 2} raised
<button onClick={() => setN(n + 1)}>Sell a cookie</button>`),
    );
    expect(prog.stats.declaredStateKeys).toContain('var:n');
    expect(prog.code).toContain('__useState("var:n"');
    expect(prog.code).toContain('"Button"');
    expect(prog.code).toContain('__txt(n*2)');
    expect(prog.code).not.toContain('eval(');
  });

  it('tracks model-authored local function components and wraps calls with __withScope', () => {
    const prog = compileResponseSource(
      makeSource(`:::js
const [count, setCount] = useState(1);
function ItemCard({ title }) {
  return <Row><Text>{title}</Text><Button onClick={() => setCount(count + 1)}>+</Button></Row>;
}
:::

<Stack>
  {["A", "B"].map((name) => <ItemCard key={name} title={name} />)}
</Stack>`),
    );
    expect(prog.stats.localComponents).toContain('ItemCard');
    expect(prog.code).toContain('__withScope(');
    expect(prog.code).toContain('ItemCard(');
  });

  it('preserves boundary spaces in mixed JSX text children', () => {
    const prog = compileResponseSource(
      makeSource(`:::js
const [n] = useState(5);
:::

<Text>Raised: {n * 2} USD</Text>`),
    );
    expect(prog.code).toContain('"Raised: "');
    expect(prog.code).toContain('" USD"');
  });

  it('auto-closes incomplete streaming JSX tags and caches completed blocks', () => {
    const closed = autoCloseJsx('<Stack gap={8}><Row><Text>hi');
    expect(closed.usable).toBe(true);
    expect(closed.autoClosedTags).toBe(3);
    expect(closed.code).toContain('</Text></Row></Stack>');

    const id = createStateIdentity({ conversationId: 'stream', messageId: 'm-stream' });
    const session = new ReferenceCompilerSession(id);
    const p1 = session.pushChunk('## Header\n\n:::js\nconst [x, setX] = useState(1);\n:::\n\n', false);
    const p2 = session.pushChunk('<Stack><Text>Val: {x}', false);
    const p3 = session.pushChunk('</Text></Stack>', true);

    expect(p1.programVersion).toBe(1);
    expect(p2.stats.cachedBlocks).toBe(1);
    expect(p2.stats.autoClosedTags).toBeGreaterThanOrEqual(2);
    expect(p3.stats.cachedBlocks).toBe(2);
    expect(p3.completed).toBe(true);
  });

  it('degrades plain Markdown gracefully with zero JS/JSX and neutralizes raw HTML', () => {
    const prog = compileResponseSource(
      makeSource(`## Plain Note

Simple paragraph with **bold**.

- Item one
- Item two

<script>alert('xss')</script>`),
    );
    expect(prog.stats.declaredStateKeys).toHaveLength(0);
    expect(prog.warnings).toHaveLength(0);
    expect(prog.code).toContain('"Heading"');
    expect(prog.code).toContain('"Text"');
    // Neutralized as plain text string, never emitted as executable code
    expect(prog.code).toContain('"<script>alert(\'xss\')</script>"');
  });

  it('rejects dangerous syntax and forbidden attributes at compile time', () => {
    const forbidden = [
      ':::js\nimport fs from "node:fs";\n:::',
      ':::js\nexport const x = 1;\n:::',
      ':::js\nconst r = eval("1+1");\n:::',
      ':::js\nconst f = new Function("return 1");\n:::',
      ':::js\nwith ({}) {}\n:::',
      ':::js\nconst o = {}; o.__proto__.polluted = 1;\n:::',
      '<Text innerHTML="<b>x</b>" />',
      '<Text dangerouslySetInnerHTML={{ __html: "x" }} />',
      '<Text style="color:red">bad</Text>',
    ];
    for (const bad of forbidden) {
      expect(() => compileResponseSource(makeSource(bad))).toThrow(/COMPILER_SECURITY_REJECT/);
    }
  });

  it('safely downgrades unknown JSX components to Warning Alert instead of crashing', () => {
    const prog = compileResponseSource(makeSource('<MysteryWidget foo="bar" />'));
    expect(prog.warnings.some((w) => w.code === 'UNKNOWN_COMPONENT_DOWNGRADED')).toBe(true);
    expect(prog.code).toContain('"Alert"');
  });
});
