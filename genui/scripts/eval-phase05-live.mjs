/**
 * Phase 05 optional live LLM acceptance runner (Scenarios A–J).
 *
 * Security rule: ONLY reads explicitly injected shell environment variables
 * (`GENUI_LLM_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, or `LLM_API_KEY`).
 * Never reads external `.env` files, never prints secrets, and NEVER fabricates metrics.
 * Outputs honest `NOT_RUN` when no authorized credentials are injected.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createStateIdentity } from '../protocol/index.ts';
import { resolveLiveProviderConfig } from '../server/providers.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { BlockDeltaAssembler } from '../compiler/delta.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';

const PROMPTS = [
  { id: 'A', prompt: '帮我做一个宿舍开学采购预算计算器，预算可以调整，并实时显示剩余金额。' },
  { id: 'B', prompt: '对比三台笔记本电脑（示例数据），允许调节价格、性能、续航的权重。' },
  { id: 'C', prompt: '给我讲解二叉树，并生成一个可以交互操作的学习工具。' },
  { id: 'D', prompt: '帮我制作一个复利计算器，调整本金、年利率和投资时间后实时更新图表。' },
  { id: 'E', prompt: '生成一个包含动态字段的报名表，不同报名类型展示不同输入项。' },
  { id: 'F', prompt: '给我出五道Java并发题，允许修改答案，自动计分并解释错题。' },
  { id: 'G', prompt: '同一回答同时包含文本说明、两个独立计算器和一个联动图表。' },
  { id: 'H', prompt: '解释为什么增量编译能降低流式渲染开销？（普通问答即可）' },
  { id: 'I', prompt: '帮我做一个咖啡手冲比例计算器，可以调粉量和粉水比并显示分段注水时间表。' },
];

const liveCfg = resolveLiveProviderConfig();
const outDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase05');
fs.mkdirSync(outDir, { recursive: true });

if (!liveCfg) {
  const report = {
    status: 'NOT_RUN',
    reason: 'No authorized LLM API key injected in shell environment (GENUI_LLM_API_KEY / DEEPSEEK_API_KEY / OPENAI_API_KEY / LLM_API_KEY).',
    scenariosPlanned: PROMPTS.length,
    results: [],
    timestamp: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, 'live-llm-eval.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const service = new GenerationSessionService();
const sandbox = await QuickJsSandboxHost.create();
const results = [];

try {
  for (const item of PROMPTS) {
    const id = createStateIdentity({ conversationId: 'p05-live', messageId: `live-${item.id}` });
    const started = service.startSession({
      identity: id,
      prompt: item.prompt,
      providerMode: 'live',
      maxRepairAttempts: 1,
      timeoutMs: 45_000,
    });
    while (true) {
      await new Promise((r) => setTimeout(r, 250));
      const cur = service.getSummary(started.sessionId);
      if (!cur || ['COMPLETED', 'CANCELLED', 'FAILED'].includes(cur.status)) break;
    }
    const dbg = service.getSessionDebug(started.sessionId);
    const assembler = new BlockDeltaAssembler(id);
    void assembler;
    let renderOk = false;
    if (dbg?.rawSource) {
      const { compileCompleteSource } = await import('../compiler/index.ts');
      const compiled = compileCompleteSource({
        protocolVersion: 'genui-proto/1.0.0',
        identity: id,
        sourceId: `live-${item.id}`,
        revision: 1,
        format: 'genui-mdx/1.0',
        content: dbg.rawSource,
        completed: true,
      });
      const r = sandbox.loadProgram(compiled.program);
      renderOk = r.ok;
    }
    results.push({
      scenario: item.id,
      status: dbg?.summary.status,
      renderOk,
      provider: dbg?.summary.provider.name,
      model: dbg?.summary.provider.model,
      metrics: dbg?.summary.metrics,
      repairs: dbg?.summary.repairs,
      errorCode: dbg?.summary.errorCode,
    });
  }
} finally {
  sandbox.disposeAll();
  service.disposeAll();
}

const report = {
  status: results.every((r) => r.status === 'COMPLETED' && r.renderOk) ? 'PASS' : 'PARTIAL',
  provider: liveCfg.name,
  model: liveCfg.model,
  timestamp: new Date().toISOString(),
  results,
};
fs.writeFileSync(path.join(outDir, 'live-llm-eval.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
