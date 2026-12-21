import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outfile = path.join(root, 'dist', 'engine-compatibility.test.mjs');

await build({
  entryPoints: [path.join(root, 'tests', 'engine-compatibility.test.mjs')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  alias: {
    '@campus': path.resolve(root, '../../frontend/src'),
  },
});

execFileSync(process.execPath, ['--test', outfile], { stdio: 'inherit' });
