/**
 * Phase 05 reproducible streaming generation, coalescing, and transport benchmark.
 *
 * Uses the EXPLICIT `DeterministicMockStreamProvider` (`mock-test` — NOT live LLM!)
 * to fairly measure:
 * - Coalescing efficiency: uncoalesced (`coalesceMs=0`) vs coalesced (`coalesceMs=40`)
 * - Model first token, first visible text, first UI component, first compile, total time
 * - Compile count, coalesced chunk count, SSE wire bytes, peak RSS memory
 * - Reconnect replay latency after simulated mid-stream disconnect
 *
 * Writes `var/verify/genui-rebuild-phase05/phase05-benchmarks.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createStateIdentity } from '../protocol/index.ts';
import { startCompileServer } from '../server/index.ts';
import { GenerationClient } from '../server/generationClient.ts';

const handle = await startCompileServer(0, '127.0.0.1');
const client = new GenerationClient(handle.url);

async function runCase(label: string, mockScenario: string, mockFault: 'none' | 'burst' | 'slow' | 'mid_disconnect', coalesceMs: number) {
  const id = createStateIdentity({ conversationId: 'bench-p05', messageId: `b-${label}` });
  let doneSummary: Record<string, unknown> | null = null;
  let reconnects = 0;
  let programUpdates = 0;
  let sseBytesClient = 0;

  await client.runGeneration(
    {
      identity: id,
      prompt: `Benchmark ${label}`,
      providerMode: 'mock',
      mockScenario,
      mockFault,
      coalesceMs,
    },
    {
      onSourceChunk(chunk) {
        sseBytesClient += Buffer.byteLength(chunk, 'utf8');
      },
      onProgram() {
        programUpdates += 1;
      },
      onReconnect() {
        reconnects += 1;
      },
      onDone(summary) {
        doneSummary = summary as unknown as Record<string, unknown>;
      },
      onError(code, msg) {
        throw new Error(`${label} failed: ${code} ${msg}`);
      },
    },
  );

  const metrics = (doneSummary as { metrics?: Record<string, unknown> } | null)?.metrics ?? {};
  return {
    label,
    providerKind: 'mock-test',
    mockScenario,
    mockFault,
    coalesceMs,
    programUpdates,
    clientReconnects: reconnects,
    rawSourceBytesReceived: sseBytesClient,
    serverMetrics: metrics,
  };
}

try {
  const cases = [
    await runCase('dorm_normal_coalesced', 'dorm_budget', 'none', 40),
    await runCase('burst_uncoalesced', 'mixed_dual_calc', 'burst', 0),
    await runCase('burst_coalesced_40ms', 'mixed_dual_calc', 'burst', 40),
    await runCase('slow_stream', 'plain_qa', 'slow', 40),
    await runCase('mid_disconnect_resume', 'compound_interest', 'mid_disconnect', 40),
  ];

  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    providerNotice: 'All benchmark timings below are measured with the explicit DeterministicMockStreamProvider (mock-test), NOT a live external LLM.',
    liveLlmStatus: 'NOT_RUN (no authorized API key injected in environment)',
    cases,
  };

  const outDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase05');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'phase05-benchmarks.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
} finally {
  await handle.close();
}
