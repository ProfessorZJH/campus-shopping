import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const testEntries = [
  'engine-compatibility.test.mjs',
  'semantic-evaluator.test.mjs',
];

const outfiles = [];
for (const file of testEntries) {
  const outfile = path.join(root, 'dist', file);
  await build({
    entryPoints: [path.join(root, 'tests', file)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    alias: {
      '@campus': path.resolve(root, '../../frontend/src'),
    },
  });
  outfiles.push(outfile);
}

execFileSync(process.execPath, ['--test', ...outfiles], { stdio: 'inherit' });
