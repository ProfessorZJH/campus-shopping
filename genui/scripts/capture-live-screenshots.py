"""Captures real Chromium screenshots of 3 captured REAL deepseek-chat `dev` outputs.

Explicitly renders saved real-model `dev` outputs (NOT held_out!) through the
real built Vue 3 app + QuickJS Worker so PR reviewers can visually inspect real
generated UIs alongside the raw JSON evidence.
"""

import json
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parent.parent
LIVE_DEV = GENUI_DIR.parent / "var" / "verify" / "genui-rebuild-phase-06" / "phase06-live-dev-34.json"
SHOT_DIR = GENUI_DIR.parent / "docs" / "architecture" / "genui-rebuild-phase-06" / "screenshots-live"
SHOT_DIR.mkdir(parents=True, exist_ok=True)
PORT = 4197
BASE_URL = f"http://127.0.0.1:{PORT}"
TARGETS = [
    ("cat01-dev-01", "01-live-deepseek-budget-calc.png"),
    ("cat02-dev-01", "02-live-deepseek-laptop-weights.png"),
    ("cat08-dev-02", "03-live-deepseek-thesis-checklist.png"),
]


def main():
    data = json.loads(LIVE_DEV.read_text(encoding="utf-8"))
    sources = {r["taskId"]: r.get("generatedSource", "") for r in data["results"]}
    tmp_src = GENUI_DIR / "_live_shot_sources.json"
    tmp_src.write_text(json.dumps({k: sources.get(k, "") for k, _ in TARGETS}, ensure_ascii=False), encoding="utf-8")

    harness_js = f"""
import fs from 'node:fs';
import path from 'node:path';
import {{ createStateIdentity }} from './protocol/index.ts';
import {{ GenerationSessionService }} from './server/generationService.ts';
import {{ createCompileServer }} from './server/index.ts';

const sources = JSON.parse(fs.readFileSync('_live_shot_sources.json', 'utf8'));
const distDir = path.resolve('dist');
const MIME = {{
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}};

const service = new GenerationSessionService({{
  mockProvider: {{
    identity: {{ kind: 'mock-test', name: 'mock-fault-injector', model: 'captured-deepseek-chat', baseUrlRedacted: 'local://captured-live' }},
    async *streamChat(input) {{
      const tid = input.messages[input.messages.length - 1]?.content || '';
      const src = sources[tid] || '';
      for (let i = 0; i < src.length; i += 64) {{
        yield {{ kind: 'content', text: src.slice(i, i + 64) }};
      }}
      yield {{ kind: 'done', finishReason: 'stop' }};
    }},
  }},
}});

const {{ server }} = createCompileServer({{ generationService: service }});
const orig = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (req, res) => {{
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/__shot/start') {{
    const tid = u.searchParams.get('taskId') || '';
    const id = createStateIdentity({{ conversationId: 'live-shot', messageId: tid + '-' + Date.now() }});
    const s = service.startSession({{ identity: id, prompt: tid, providerMode: 'mock', coalesceMs: 35 }});
    res.writeHead(200, {{ 'Content-Type': 'application/json' }});
    res.end(JSON.stringify({{ sessionId: s.sessionId }}));
    return;
  }}
  if (u.pathname === '/' || (!u.pathname.startsWith('/api/') && u.pathname !== '/health' && fs.existsSync(path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname)))) {{
    const file = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
    res.writeHead(200, {{ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }});
    fs.createReadStream(file).pipe(res);
    return;
  }}
  for (const l of orig) l.call(server, req, res);
}});

await new Promise((r) => server.listen({PORT}, '127.0.0.1', r));
console.log('SHOT_READY');
"""
    harness_path = GENUI_DIR / "_live_shot_harness.mjs"
    harness_path.write_text(harness_js, encoding="utf-8")
    proc = subprocess.Popen(
        ["node", "--experimental-strip-types", str(harness_path)],
        cwd=str(GENUI_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )

    try:
        deadline = time.time() + 20
        while time.time() < deadline:
            line = proc.stdout.readline()
            if "SHOT_READY" in line:
                break
            if proc.poll() is not None:
                raise RuntimeError(proc.stderr.read())

        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            for tid, fname in TARGETS:
                with urllib.request.urlopen(f"{BASE_URL}/__shot/start?taskId={tid}", timeout=5) as r:
                    sid = json.loads(r.read().decode("utf-8"))["sessionId"]
                page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
                page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
                time.sleep(0.4)
                page.screenshot(path=str(SHOT_DIR / fname), full_page=True)
                print(f"Captured {fname}")
            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        if harness_path.exists():
            harness_path.unlink()
        if tmp_src.exists():
            tmp_src.unlink()


if __name__ == "__main__":
    main()
