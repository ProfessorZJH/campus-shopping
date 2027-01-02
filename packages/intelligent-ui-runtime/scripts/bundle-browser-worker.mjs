/**
 * Bundles the Browser Runtime Host + Dedicated Web Worker + local QuickJS-NG `.wasm` binary
 * for real browser (Playwright + Chromium) execution with ZERO external CDN dependencies.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, '..');
const requireCjs = createRequire(import.meta.url);

const browserOutDir = path.join(pkgRoot, 'dist', 'browser');
fs.mkdirSync(browserOutDir, { recursive: true });

// 1. Bundle Dedicated Web Worker (`runtime.worker.js`) omitting Node-only dynamic branches
await esbuild.build({
  entryPoints: [path.join(pkgRoot, 'src', 'worker', 'runtime.worker.ts')],
  outfile: path.join(browserOutDir, 'runtime.worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  sourcemap: true,
  external: ['node:module', 'node:fs', 'node:worker_threads', 'fs', 'path', 'crypto'],
});

// 2. Bundle Browser Main-Thread Runtime Host (`browserRuntimeHost.js`)
await esbuild.build({
  entryPoints: [path.join(pkgRoot, 'src', 'session', 'browserRuntimeHost.ts')],
  outfile: path.join(browserOutDir, 'browserRuntimeHost.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  sourcemap: true,
  external: ['node:module', 'node:fs', 'node:worker_threads', 'fs', 'path', 'crypto'],
});

// 3. Copy pinned local QuickJS-NG `emscripten-module.wasm` (`528,551` bytes) into `dist/browser/`
const wasmSrcPath = requireCjs.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm');
const wasmDestPath = path.join(browserOutDir, 'emscripten-module.wasm');
fs.copyFileSync(wasmSrcPath, wasmDestPath);

const stat = fs.statSync(wasmDestPath);
console.log(
  `[iui-runtime] Built browser ESM bundles & local QuickJS-NG WASM (${stat.size} bytes) -> dist/browser/`,
);
