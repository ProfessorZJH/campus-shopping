/**
 * Phase 01 optional live LLM verification entry.
 *
 * Security rule: ONLY reads explicitly injected shell environment variables
 * (`OPENAI_API_KEY` or `LLM_API_KEY`). Never prints secrets or reads `.env`
 * files from outside this package.
 */
import { createStateIdentity, CURRENT_PROTOCOL_VERSION, RESPONSE_FORMAT_VERSION } from '../protocol/index.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { QuickJsSandboxHost } from '../reference/runtime/quickjsSandbox.ts';

const apiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY;
const baseUrl = (process.env.OPENAI_BASE_URL || process.env.LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
const model = process.env.OPENAI_MODEL || process.env.LLM_MODEL || 'gpt-4o-mini';

if (!apiKey) {
  console.log(JSON.stringify({
    status: 'NOT_RUN',
    reason: 'No authorized OPENAI_API_KEY or LLM_API_KEY injected in current shell environment.',
  }, null, 2));
  process.exit(0);
}

const prompt = `Output ONLY valid genui-mdx/1.0 (Markdown + :::js ... ::: + JSX using Stack, Row, Heading, Text, Button, Metric, Slider, Alert).
Create a tiny bake sale counter starting at 10 cookies at $2 each with a "Sell a cookie" button and live raised total.`;

const res = await fetch(`${baseUrl}/chat/completions`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.2,
  }),
});

if (!res.ok) {
  console.error(JSON.stringify({ status: 'ERROR', httpStatus: res.status }));
  process.exit(1);
}

const data = await res.json();
const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
const identity = createStateIdentity({ conversationId: 'live-llm', messageId: 'msg-live-1' });
const program = compileResponseSource({
  protocolVersion: CURRENT_PROTOCOL_VERSION.tag,
  identity,
  sourceId: 'live-1',
  revision: 1,
  format: RESPONSE_FORMAT_VERSION,
  content,
  completed: true,
  metadata: { origin: 'live_llm', model, generatedAt: new Date().toISOString() },
});

const host = await QuickJsSandboxHost.create();
const renderRes = host.loadProgram(program);
host.disposeAll();

console.log(JSON.stringify({
  status: renderRes.ok ? 'PASS' : 'FAIL',
  model,
  compiledBlocks: program.stats.compiledBlocks,
  warnings: program.warnings,
  renderOk: renderRes.ok,
  error: renderRes.ok ? undefined : renderRes.error.errorCode,
}, null, 2));
