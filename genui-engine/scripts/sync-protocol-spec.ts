import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProtocolSpec } from '../protocol/catalog.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ENGINE_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(ENGINE_ROOT, '..');

const TARGET_FILES = [
  resolve(ENGINE_ROOT, 'protocol/spec.json'),
  resolve(REPO_ROOT, 'ai-service/app/iui_protocol_spec.json'),
] as const;

function serializeSpec(): string {
  return `${JSON.stringify(buildProtocolSpec(), null, 2)}\n`;
}

function main(): void {
  const checkOnly = process.argv.includes('--check');
  const expected = serializeSpec();
  const drifted: string[] = [];

  for (const targetPath of TARGET_FILES) {
    if (checkOnly) {
      if (!existsSync(targetPath)) {
        drifted.push(`${targetPath} (missing)`);
        continue;
      }
      const actual = readFileSync(targetPath, 'utf8');
      if (actual !== expected) {
        drifted.push(`${targetPath} (out of sync with genui-engine/protocol/catalog.ts)`);
      }
    } else {
      writeFileSync(targetPath, expected, 'utf8');
      console.log(`[spec:generate] wrote ${targetPath}`);
    }
  }

  if (checkOnly) {
    if (drifted.length > 0) {
      console.error('[spec:check] FAILED: protocol spec artifacts drifted:');
      for (const item of drifted) {
        console.error(`  - ${item}`);
      }
      console.error('Run `npm run spec:generate --prefix genui-engine` to resync.');
      process.exit(1);
    }
    console.log(`[spec:check] OK (${TARGET_FILES.length} spec files match catalog.ts)`);
  }
}

main();
