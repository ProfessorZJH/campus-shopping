/**
 * Local Loopback HTTP Server for Phase 03 Real-Browser Playwright Acceptance & Benchmarks.
 *
 * Bridges:
 * - Real Phase 02 Incremental Compiler (`@campus-shopping/intelligent-ui-compiler`) -> JSON `BlockPatchEnvelope`s
 * - Local same-origin Browser ESM bundles + `emscripten-module.wasm` (`528,551` bytes, zero CDN!)
 * - Thin zero-business-logic acceptance HTML/JS host (`/harness/index.html`)
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Cross-platform Playwright Chromium launcher helper (zero hardcoded user paths).
 * Uses Playwright's default `chromium.executablePath()` when present (e.g. Linux CI),
 * or falls back to `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` / newest installed `ms-playwright/chromium-*`.
 */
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

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PHASE03_SCRIPTS_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(PHASE03_SCRIPTS_DIR, '..', '..', '..');
export const RUNTIME_BROWSER_DIST_DIR = path.join(
  REPO_ROOT,
  'packages',
  'intelligent-ui-runtime',
  'dist',
  'browser',
);
export const HANDOVER_SAMPLES_DIR = path.join(
  REPO_ROOT,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-02',
  'handover-samples',
);

const utf8Enc = new TextEncoder();
const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

export async function startThinBrowserHostServer(port = 0) {
  const registry = loadFrozenComponentRegistry();

  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/compile-envelopes') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const session = createCompilerSession(
              {
                sessionId: body.sessionId,
                messageId: body.messageId,
                conversationId: body.conversationId ?? `conv_${body.messageId}`,
                tenantId: body.tenantId ?? null,
              },
              registry,
            );
            const rawBytes = utf8Enc.encode(String(body.rawSource ?? ''));
            const step = Math.max(1, Number(body.chunkSize) || 64);
            const envelopes = [];
            for (let i = 0; i < rawBytes.byteLength; i += step) {
              const slice = rawBytes.subarray(i, Math.min(rawBytes.byteLength, i + step));
              const delta = session.pushBytes(slice);
              if (delta.envelope) envelopes.push(delta.envelope);
            }
            const fin = session.finish('EOF_NORMAL');
            if (fin.envelope) envelopes.push(fin.envelope);
            const manifest = session.exportProgramSnapshot();
            session.dispose();

            const payload = JSON.stringify({ envelopes, manifest });
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
            });
            res.end(payload);
          } catch (compileErr) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(
              JSON.stringify({
                error: compileErr instanceof Error ? compileErr.message : String(compileErr),
              }),
            );
          }
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/handover-sample') {
        const file = path.basename(url.searchParams.get('file') || '');
        const fullPath = path.join(HANDOVER_SAMPLES_DIR, file);
        if (!file.endsWith('.json') || !fs.existsSync(fullPath)) {
          res.writeHead(404);
          res.end('Sample not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(fs.readFileSync(fullPath));
        return;
      }

      let targetFile = null;
      if (url.pathname === '/' || url.pathname === '/harness/index.html') {
        targetFile = path.join(PHASE03_SCRIPTS_DIR, 'harness', 'index.html');
      } else if (url.pathname.startsWith('/harness/')) {
        const rel = path.basename(url.pathname);
        targetFile = path.join(PHASE03_SCRIPTS_DIR, 'harness', rel);
      } else if (url.pathname.startsWith('/dist/browser/')) {
        const rel = path.basename(url.pathname);
        targetFile = path.join(RUNTIME_BROWSER_DIST_DIR, rel);
      }

      if (!targetFile || !fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(targetFile);
      res.writeHead(200, {
        'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(fs.readFileSync(targetFile));
    } catch (err) {
      res.writeHead(500);
      res.end(err instanceof Error ? err.message : 'Server error');
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    baseUrl: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}
