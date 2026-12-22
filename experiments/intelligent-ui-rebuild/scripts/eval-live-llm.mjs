/**
 * Section 11: Real OpenAI-compatible LLM Evaluation Harness (20 Natural-Language Tasks).
 *
 * STRICT HONESTY POLICY:
 * - Never fabricates model outputs or substitutes fixed templates.
 * - Requires explicit OPENAI_API_KEY (+ optional OPENAI_BASE_URL, OPENAI_MODEL).
 * - When credentials are absent, writes a structured NOT_RUN report to var/verify/ and exits 0.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const OUT_DIR = path.join(REPO_ROOT, 'var', 'verify', 'genui-rebuild-phase00');

export const LIVE_EVAL_TASKS_20 = [
  { id: 'T01', category: 'core', prompt: '创建一个 0 到 10 的计数器，支持 +1、-1、重置并在边界自动禁用按钮。' },
  { id: 'T02', category: 'campus', prompt: '设计宿舍 4 人开学采购预算计算器，包含台灯、收纳箱、抽纸数量增减与人均费用计算。' },
  { id: 'T03', category: 'campus', prompt: '设计三款耳机（模拟样本）按价格、续航、舒适度权重实时打分并重新排序的工具。' },
  { id: 'T04', category: 'form', prompt: '创建校园服务申请动态表单，切换报修/研讨室/设备借用时展示不同字段与实时校验。' },
  { id: 'T05', category: 'math', prompt: '做一个聚餐 AA 分摊工具，支持增删成员，处理 0 人与负数边界并按分精确配平。' },
  { id: 'T06', category: 'science', prompt: '创建一个摄氏/华氏/开尔文温度实时换算工具。' },
  { id: 'T07', category: 'study', prompt: '设计期末复习番茄钟规划器，支持调节轮次、专注时长、休息时长并计算专注占比。' },
  { id: 'T08', category: 'study', prompt: '设计 4 门课程的加权 GPA 计算器，拖动每门课成绩实时计算 4.0 绩点。' },
  { id: 'T09', category: 'finance', prompt: '创建一个等额本息分期月供计算器，支持零利率边界处理。' },
  { id: 'T10', category: 'campus', prompt: '设计宿舍电费分摊与阶梯电价估算器，区分空调开启天数。' },
  { id: 'T11', category: 'health', prompt: '创建一个 BMI 与每日饮水目标估算工具，根据身高体重实时给出区间提示。' },
  { id: 'T12', category: 'travel', prompt: '设计返校车票预算对比器，对比高铁/普快/拼车的时间与费用权重。' },
  { id: 'T13', category: 'data', prompt: '创建一个 5 公里跑步最近 6 次配速对比分析仪，展示最优与均值。' },
  { id: 'T14', category: 'cooking', prompt: '做一个贝果食谱缩放器，将 3 个贝果的配方按数量动态缩放面粉、水、盐克数。' },
  { id: 'T15', category: 'time', prompt: '做一个跨时区（北京/伦敦/旧金山）共同清醒时间计算器，支持拖动本地小时。' },
  { id: 'T16', category: 'wms', prompt: '设计仓库补货安全库存估算工具，根据日均销量、提前期与波动系数计算再订货点。' },
  { id: 'T17', category: 'b2b', prompt: '创建一个 B2B 阶梯批发毛利测算器，根据采购量、单价与运费实时计算净利率。' },
  { id: 'T18', category: 'cs', prompt: '设计一个简单客服工单优先级评分表，按紧急度与影响面动态计算 SLA 等级。' },
  { id: 'T19', category: 'math', prompt: '创建一个二次函数 y=ax^2+bx+c 判别式与根的实时计算与性质提示器。' },
  { id: 'T20', category: 'quiz', prompt: '设计一个 3 题交互式数据结构小测验，即时统计得分与错题提示。' },
];

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const apiKey = process.env.OPENAI_API_KEY || '';
  const baseUrl = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

  const outPath = path.join(OUT_DIR, 'live-llm-eval.json');

  if (!apiKey) {
    const notRunReport = {
      status: 'NOT_RUN',
      reason: 'OPENAI_API_KEY is not configured in environment. Per project rules, no paid credentials are used without authorization and no synthetic outputs are substituted as real model outputs.',
      generatedAt: new Date().toISOString(),
      configuredBaseUrl: baseUrl,
      configuredModel: model,
      taskCount: LIVE_EVAL_TASKS_20.length,
      tasks: LIVE_EVAL_TASKS_20.map((t) => ({ id: t.id, category: t.category, status: 'NOT_RUN' })),
      howToRun: 'OPENAI_API_KEY=<key> OPENAI_BASE_URL=<url> OPENAI_MODEL=<model> npm run eval:live',
    };
    fs.writeFileSync(outPath, JSON.stringify(notRunReport, null, 2), 'utf8');
    console.log(JSON.stringify(notRunReport, null, 2));
    return;
  }

  // Real OpenAI-compatible execution path (only executed when explicitly authorized via env)
  const { compileOnce } = await import('../compiler/index.ts');
  const { QuickJsSandboxHost } = await import('../runtime/quickjsSandbox.ts');
  const sandbox = await QuickJsSandboxHost.create();

  const systemPrompt = [
    'Generate an interactive UI using iui-mdx-v1 format: Markdown + :::js ... ::: logic blocks (using useState) + JSX using ONLY components: Stack, Row, Grid, Text, Heading, Button, Slider, Input, Select, Checkbox, Metric, Progress, Badge, BarChart, Divider, Alert.',
    'Do not output raw HTML, scripts, imports, or explanations outside the iui-mdx-v1 document.',
  ].join('\n');

  const results = [];
  for (const task of LIVE_EVAL_TASKS_20) {
    const t0 = Date.now();
    try {
      const resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: task.prompt },
          ],
        }),
      });
      if (!resp.ok) {
        results.push({ id: task.id, status: 'HTTP_ERROR', httpStatus: resp.status, latencyMs: Date.now() - t0 });
        continue;
      }
      const json = await resp.json();
      const content = json.choices?.[0]?.message?.content || '';
      const compiled = compileOnce(`live-${task.id}`, content);
      const rendered = sandbox.loadProgram(compiled);
      sandbox.disposeMessage(`live-${task.id}`);
      results.push({
        id: task.id,
        category: task.category,
        status: rendered.ok ? 'FIRST_PASS_SUCCESS' : 'SANDBOX_ERROR',
        compileWarnings: compiled.warnings.length,
        activeEvents: rendered.ok ? rendered.value.activeEventIds.length : 0,
        usage: json.usage || null,
        latencyMs: Date.now() - t0,
        error: rendered.ok ? null : rendered.error.code,
      });
    } catch (err) {
      results.push({
        id: task.id,
        category: task.category,
        status: 'COMPILE_OR_FETCH_FAIL',
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  sandbox.disposeAll();

  const summary = {
    status: 'COMPLETED',
    generatedAt: new Date().toISOString(),
    model,
    taskCount: results.length,
    firstPassSuccessCount: results.filter((r) => r.status === 'FIRST_PASS_SUCCESS').length,
    results,
  };
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(JSON.stringify({ status: summary.status, firstPassSuccessCount: summary.firstPassSuccessCount, taskCount: summary.taskCount }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
