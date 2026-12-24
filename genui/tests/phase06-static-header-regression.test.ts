import { describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import { evaluateWithOracle } from '../eval/oracle.ts';

const SPOOFED_MYSQL_QUIZ = `:::js
const [n,setN]=useState(0);
:::

<Stack>
  <Text>MySQL索引测验 得分0/3</Text>
  <Text>{"香蕉"+n}</Text>
  <Button onClick={()=>setN(n+1)}>A</Button>
  <Button onClick={()=>setN(n+2)}>B</Button>
  <Button onClick={()=>setN(n+3)}>C</Button>
</Stack>
`;

const SPOOFED_THESIS_CHECKLIST = `:::js
const [n,setN]=useState(0);
:::

<Stack>
  <Text>论文提交 格式 引用 查重 进度0%</Text>
  <Text>{"香蕉"+n}</Text>
  <Button onClick={()=>setN(n+1)}>A</Button>
  <Button onClick={()=>setN(n+2)}>B</Button>
  <Button onClick={()=>setN(n+3)}>C</Button>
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

describe('Phase 06 Static-Header + Unrelated-Mutation Regression Tests (Permanent)', () => {
  it('rejects static MySQL quiz header paired with unrelated counter mutation on cat07-dev-02', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat07-dev-02')!;
      const loaded = compileLoad(host, 'static-spoof-cat07-dev-02', SPOOFED_MYSQL_QUIZ);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: SPOOFED_MYSQL_QUIZ,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.passed, 'static header + unrelated mutation MUST NOT pass cat07-dev-02').toBe(false);
      expect(res.interactiveCorrect).not.toBe(true);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects static thesis checklist header paired with unrelated counter mutation on cat08-dev-02', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === 'cat08-dev-02')!;
      const loaded = compileLoad(host, 'static-spoof-cat08-dev-02', SPOOFED_THESIS_CHECKLIST);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: SPOOFED_THESIS_CHECKLIST,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(res.passed, 'static header + unrelated mutation MUST NOT pass cat08-dev-02').toBe(false);
      expect(res.interactiveCorrect).not.toBe(true);
    } finally {
      host.disposeAll();
    }
  });
});
