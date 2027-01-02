/**
 * Local Zero-CDN Loopback HTTP Server for Phase 04 Real Playwright + Chromium + Vue 3 Acceptance
 * & Browser Rendering / Long-Task Benchmarks.
 *
 * Serves:
 *   - `/harness/*`           -> Phase 04 Vue 3 + Native UI Patch test harness
 *   - `/vendor/vue.esm.js`   -> Real `vue@3.5.45` (`frontend/node_modules/vue/dist/vue.esm-browser.js`)
 *   - `/dist/runtime/*`      -> `packages/intelligent-ui-runtime/dist/browser/*` (Host, Worker, 528,551B WASM)
 *   - `/dist/reconciler/*`   -> `packages/intelligent-ui-reconciler/dist/browser/*` (`reconciler.browser.js`)
 *   - `POST /api/compile`    -> Real Phase 02 `createCompilerSession` streaming/chunked MDX compilation
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import { PHASE04_SCRIPTS_DIR, REPO_ROOT } from './environmentMeta.mjs';

export function resolveChromiumLaunchOptions(chromiumBrowserType) {
  const envExe = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (envExe && fs.existsSync(envExe)) {
    return { headless: true, executablePath: envExe };
  }
  try {
    const defaultExe = chromiumBrowserType.executablePath();
    if (defaultExe && fs.existsSync(defaultExe)) {
      return { headless: true };
    }
  } catch {
    // Fall through to standard OS ms-playwright cache discovery
  }

  const candidateRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'ms-playwright') : null,
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ].filter((p) => Boolean(p) && fs.existsSync(p));

  const subPaths = [
    path.join('chrome-win64', 'chrome.exe'),
    path.join('chrome-win', 'chrome.exe'),
    path.join('chrome-linux64', 'chrome'),
    path.join('chrome-linux', 'chrome'),
  ];

  for (const root of candidateRoots) {
    const dirs = fs
      .readdirSync(root)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const sub of subPaths) {
        const full = path.join(root, dir, sub);
        if (fs.existsSync(full)) {
          return { headless: true, executablePath: full };
        }
      }
    }
  }

  return { headless: true };
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

function serveStaticFile(res, baseDir, relPath) {
  const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(baseDir, safeRel);
  if (!fullPath.startsWith(path.resolve(baseDir)) || !fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': 'no-store',
  });
  res.end(fs.readFileSync(fullPath));
}

export async function startPhase04BrowserServer(port = 0) {
  const registry = loadFrozenComponentRegistry();
  const harnessDir = path.join(PHASE04_SCRIPTS_DIR, 'harness');
  const runtimeDistDir = path.join(REPO_ROOT, 'packages', 'intelligent-ui-runtime', 'dist', 'browser');
  const reconcilerDistDir = path.join(REPO_ROOT, 'packages', 'intelligent-ui-reconciler', 'dist', 'browser');
  const vueBrowserPath = path.join(
    REPO_ROOT,
    'frontend',
    'node_modules',
    'vue',
    'dist',
    'vue.esm-browser.js',
  );

  if (!fs.existsSync(vueBrowserPath)) {
    throw new Error(`Missing local Vue 3 browser ESM runtime at ${vueBrowserPath}`);
  }

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/harness/index.html')) {
      serveStaticFile(res, harnessDir, 'index.html');
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/harness/')) {
      serveStaticFile(res, harnessDir, pathname.slice('/harness/'.length));
      return;
    }
    if (req.method === 'GET' && pathname === '/vendor/vue.esm.js') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(vueBrowserPath));
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/dist/runtime/')) {
      serveStaticFile(res, runtimeDistDir, pathname.slice('/dist/runtime/'.length));
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/dist/reconciler/')) {
      serveStaticFile(res, reconcilerDistDir, pathname.slice('/dist/reconciler/'.length));
      return;
    }

    if (req.method === 'POST' && pathname === '/api/compile') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const {
            sessionId,
            conversationId = 'conv-browser',
            messageId,
            tenantId = 'tenant-campus',
            instanceId = 'doc',
            mdxChunks,
            mdxSource,
            finalizeStream = true,
          } = body;

          const compiler = createCompilerSession(
            {
              sessionId,
              conversationId,
              messageId,
              tenantId,
              instanceId,
            },
            registry,
          );
          const encoder = new TextEncoder();
          const envelopes = [];
          const inputChunks = Array.isArray(mdxChunks) ? mdxChunks : [String(mdxSource ?? '')];

          for (const strChunk of inputChunks) {
            const delta = compiler.pushBytes(encoder.encode(strChunk));
            if (delta.envelope) {
              envelopes.push(delta.envelope);
            }
          }
          if (finalizeStream) {
            const fin = compiler.finish('EOF_NORMAL');
            if (fin.envelope) {
              envelopes.push(fin.envelope);
            }
          }
          const manifest = compiler.exportProgramSnapshot();
          const astDiagnostics = compiler.exportAstSnapshot().diagnostics;
          compiler.dispose();

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, envelopes, manifest, astDiagnostics }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    baseUrl: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
