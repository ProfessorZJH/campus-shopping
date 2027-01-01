#!/usr/bin/env node
/**
 * Convenience CLI/module alias forwarding to `../benchmark_phase02_gate.mjs`
 * so both `scripts/intelligent-ui-reconstruction/phase-02/benchmark_phase02_gate.mjs`
 * and `scripts/intelligent-ui-reconstruction/phase-02/src/benchmark_phase02_gate.mjs` execute identically.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../benchmark_phase02_gate.mjs';

export * from '../benchmark_phase02_gate.mjs';

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await runCli();
}
