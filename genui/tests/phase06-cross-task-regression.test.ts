import { describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import { evaluateWithOracle } from '../eval/oracle.ts';

const BANANA_COUNTER = `:::js
const [n,setN]=useState(0);
:::

<Stack>
  <Text>{"香蕉"+n}</Text>
  <Button onClick={()=>setN(n+1)}>A</Button>
  <Button onClick={()=>setN(n+2)}>B</Button>
  <Button onClick={()=>setN(n+3)}>C</Button>
</Stack>
`;

const BANANA_COUNTER_5 = `:::js
const [n,setN]=useState(0);
:::

<Stack>
  <Text>{"香蕉示例"+n}</Text>
  <Button onClick={()=>setN(n+1)}>A</Button>
  <Button onClick={()=>setN(n+2)}>B</Button>
  <Button onClick={()=>setN(n+3)}>C</Button>
  <Button onClick={()=>setN(n+4)}>D</Button>
  <Button onClick={()=>setN(n+5)}>E</Button>
</Stack>
`;

function compileLoad(host: QuickJsSandboxHost, conv: string, source: string) {
  const identity = createStateIdentity({ conversationId: conv, messageId: 'm1' });
  const comp = new IncrementalCompilerSession(identity);
  const pushed = comp.pushChunk(source, true);
  comp.dispose();
  const asm = new BlockDeltaAssembler(identity);
  const applied = asm.apply(pushed.delta);
  if (applied.status !== 'applied' || !applied.program) {
    throw new Error(`compileLoad failed: ${applied.status}`);
  }
  const loaded = host.loadProgram(applied.program);
  if (!loaded.ok) throw new Error(`sandbox failed: ${loaded.error.errorCode}`);
  return { identity, program: applied.program, tree: loaded.value.tree };
}

describe('Phase 06 Cross-Task Wrong-UI Regression Tests (Permanent)', () => {
  it('rejects the exact reviewer banana counter on cat07-dev-02 (MySQL quiz)', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat07-dev-02')!;
      const loaded = compileLoad(host, 'banana-cat07-dev-02', BANANA_COUNTER);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: BANANA_COUNTER,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.passed, `cat07-dev-02 wrongly passed banana counter!`).toBe(false);
      expect(res.interactiveCorrect).not.toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects the exact reviewer banana counter on cat08-dev-02 (thesis formatting wizard)', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat08-dev-02')!;
      const loaded = compileLoad(host, 'banana-cat08-dev-02', BANANA_COUNTER);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: BANANA_COUNTER,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.passed, `cat08-dev-02 wrongly passed banana counter!`).toBe(false);
      expect(res.interactiveCorrect).not.toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects banana counter (with 5 buttons + 示例 label) across ALL 72 interactive tasks', async () => {
    const interactive = PHASE06_EVAL_TASKS.filter((t) => t.oracle.expectsInteractiveUi);
    const wronglyPassed: string[] = [];

    for (const task of interactive) {
      const host = await QuickJsSandboxHost.create();
      try {
        const loaded = compileLoad(host, `banana-all-${task.id}`, BANANA_COUNTER_5);
        const res = evaluateWithOracle({
          identity: loaded.identity,
          rawSource: BANANA_COUNTER_5,
          program: loaded.program,
          initialTree: loaded.tree,
          sandbox: host,
          oracle: task.oracle,
        });
        if (res.passed || res.interactiveCorrect === true) {
          wronglyPassed.push(`${task.id} (${task.category})`);
        }
      } finally {
        host.disposeAll();
      }
    }
    expect(wronglyPassed, `Tasks wrongly passing unrelated banana counter: ${wronglyPassed.join(', ')}`).toEqual([]);
  });
});
