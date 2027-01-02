import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');
const runtimePkgJson = path.resolve(pkgRoot, '../intelligent-ui-runtime/package.json');
const requireFromRuntime = createRequire(runtimePkgJson);
const esbuild = requireFromRuntime('esbuild');

const outDir = path.join(pkgRoot, 'dist', 'browser');
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(pkgRoot, 'src', 'index.ts')],
  outfile: path.join(outDir, 'reconciler.browser.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  sourcemap: true,
  alias: {
    '@campus-shopping/intelligent-ui-compiler': path.resolve(
      pkgRoot,
      '../intelligent-ui-compiler/dist/src/identity/stateIdentity.js',
    ),
    '@campus-shopping/intelligent-ui-runtime': path.resolve(
      pkgRoot,
      '../intelligent-ui-runtime/dist/src/protocol/runtimeProtocol.js',
    ),
  },
});

const bytes = fs.statSync(path.join(outDir, 'reconciler.browser.js')).size;
console.log(`[iui-reconciler] Built zero-DOM browser ESM bundle (${bytes} bytes) -> dist/browser/reconciler.browser.js`);
