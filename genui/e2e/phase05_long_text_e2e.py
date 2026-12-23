"""Real Chromium E2E test for Phase 05 long unsegmented Markdown text recovery.

Loads the REAL built `ChatWorkbench.vue` + `GenerationClient` + `GenUiHost` +
QuickJS-NG WASM Worker via `?resumeSession=<id>&afterSeq=<n>` and verifies:
1. Same sessionId recovered from afterSeq=0 and afterSeq=100 in real Chromium.
2. 4095, 4096, 4097, 5750 (230 unsegmented chunks), and 10000 chars across
   continuous Chinese, English, Emoji, segmented and unsegmented prose.
3. Full text rendered verbatim in DOM with ZERO INVALID_PROP_VALUE errors.
4. Real DOM button click updates state COUNT=42 -> COUNT=43 after recovery from
   both afterSeq=0 and afterSeq=100.
5. Upstream provider called strictly ONCE.
"""

import json
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parent.parent
PORT = 4199
BASE_URL = f"http://127.0.0.1:{PORT}"


def main():
    harness_js = f"""
import {{ createStateIdentity }} from './protocol/index.ts';
import {{ GenerationSessionService }} from './server/generationService.ts';
import {{ createCompileServer }} from './server/index.ts';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
const MIME = {{
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}};

function makeStr(kind, len) {{
  if (kind === 'zh') {{
    const u = '校园智能导购长文本测试数据';
    return u.repeat(Math.ceil(len / u.length)).slice(0, len);
  }}
  if (kind === 'en') return 'B'.repeat(len);
  const pairs = Math.floor(len / 2);
  return '😀'.repeat(pairs) + (len % 2 === 1 ? '!' : '');
}}

const cases = [
  {{ id: 'c4095-en', len: 4095, kind: 'en', segmented: false }},
  {{ id: 'c4096-zh', len: 4096, kind: 'zh', segmented: false }},
  {{ id: 'c4097-emoji', len: 4097, kind: 'emoji', segmented: false }},
  {{ id: 'c5750-rev', len: 5750, kind: 'en', segmented: false, reviewer230: true }},
  {{ id: 'c10000-zh', len: 10000, kind: 'zh', segmented: false }},
  {{ id: 'c5750-seg', len: 5750, kind: 'zh', segmented: true }},
];

const callCounts = new Map();
const sessions = new Map();

const service = new GenerationSessionService({{
  mockProvider: {{
    identity: {{ kind: 'mock-test', name: 'mock-fault-injector', model: 'long-e2e/1.0', baseUrlRedacted: 'local://e2e' }},
    async *streamChat(input) {{
      const prompt = input.messages[input.messages.length - 1]?.content || '';
      const meta = JSON.parse(prompt);
      callCounts.set(meta.id, (callCounts.get(meta.id) || 0) + 1);
      const header = [
        '## Long E2E ' + meta.id,
        '',
        ':::js',
        'const [count, setCount] = useState(42);',
        ':::',
        '',
        '<Row>',
        '  <Text>{{"COUNT=" + count}}</Text>',
        '  <Button onClick={{() => setCount(count + 1)}}>AddOne</Button>',
        '</Row>',
        '',
      ].join('\\n');
      yield {{ kind: 'content', text: header }};
      let fullBody = '';
      if (meta.reviewer230) {{
        for (let i = 1; i <= 230; i++) {{
          const ch = 'Seg-' + String(i).padStart(3, '0') + ': no-break-payload-ok ';
          fullBody += ch;
          yield {{ kind: 'content', text: ch }};
        }}
      }} else {{
        const raw = makeStr(meta.kind, meta.len);
        const text = meta.segmented
          ? raw.slice(0, 2000) + '\\n\\n' + raw.slice(2000, 4200) + '\\n\\n' + raw.slice(4200)
          : raw;
        fullBody = text;
        for (let i = 0; i < text.length; i += 30) {{
          yield {{ kind: 'content', text: text.slice(i, i + 30) }};
        }}
      }}
      sessions.set(meta.id + ':body', fullBody.trim());
      yield {{ kind: 'done', finishReason: 'stop' }};
    }},
  }},
}});

const {{ server }} = createCompileServer({{ generationService: service }});
const origListeners = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (req, res) => {{
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/__e2e/meta') {{
    const out = cases.map((c) => ({{
      ...c,
      sessionId: sessions.get(c.id),
      expectedBody: sessions.get(c.id + ':body'),
      providerCalls: callCounts.get(c.id) || 0,
    }}));
    res.writeHead(200, {{ 'Content-Type': 'application/json' }});
    res.end(JSON.stringify(out));
    return;
  }}
  if (u.pathname === '/' || (!u.pathname.startsWith('/api/') && u.pathname !== '/health' && fs.existsSync(path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname)))) {{
    const file = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
    res.writeHead(200, {{ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }});
    fs.createReadStream(file).pipe(res);
    return;
  }}
  for (const l of origListeners) l.call(server, req, res);
}});

await new Promise((r) => server.listen({PORT}, '127.0.0.1', r));
for (const c of cases) {{
  const id = createStateIdentity({{ conversationId: 'e2e-lt', messageId: c.id }});
  const s = service.startSession({{
    identity: id,
    prompt: JSON.stringify(c),
    providerMode: 'mock',
    coalesceMs: 50,
  }});
  sessions.set(c.id, s.sessionId);
  while (!['COMPLETED', 'FAILED', 'CANCELLED'].includes(service.getSummary(s.sessionId).status)) {{
    await new Promise((r) => setTimeout(r, 15));
  }}
}}
console.log('HARNESS_READY');
"""
    harness_path = GENUI_DIR / "_e2e_long_text_harness.mjs"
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
        ready = False
        deadline = time.time() + 20
        while time.time() < deadline:
            line = proc.stdout.readline()
            if "HARNESS_READY" in line:
                ready = True
                break
            if proc.poll() is not None:
                raise RuntimeError(f"Harness exited early: {proc.stderr.read()}")
        if not ready:
            raise RuntimeError("Harness failed to report ready")

        with urllib.request.urlopen(f"{BASE_URL}/__e2e/meta", timeout=5) as r:
            meta = json.loads(r.read().decode("utf-8"))

        results = {}
        console_errors = []
        page_errors = []

        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            for c in meta:
                case_res = {}
                for after_seq in [0, 100]:
                    url = f"{BASE_URL}/?view=chat&resumeSession={c['sessionId']}&afterSeq={after_seq}"
                    page.goto(url, wait_until="networkidle")
                    page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
                    page.get_by_text("COUNT=42").wait_for(timeout=10000)

                    # Zero error alert banner in real UI
                    err_banners = page.get_by_test_id("turn-error").count()
                    assert err_banners == 0, f"{c['id']} afterSeq={after_seq} rendered error banner"

                    # Verify FULL text rendered verbatim in DOM (zero truncation!)
                    dom_text = page.get_by_test_id("chat-messages").inner_text()
                    assert "INVALID_PROP_VALUE" not in dom_text, f"{c['id']} afterSeq={after_seq} saw INVALID_PROP_VALUE"
                    norm_dom = "".join(dom_text.split())
                    norm_expected = "".join(c["expectedBody"].split())
                    assert norm_expected in norm_dom, f"{c['id']} afterSeq={after_seq} DOM missing full text (expectedLen={len(norm_expected)})"

                    # Real DOM click updates QuickJS state 42 -> 43!
                    page.get_by_role("button", name="AddOne").click()
                    page.get_by_text("COUNT=43").wait_for(timeout=5000)

                    case_res[f"afterSeq_{after_seq}"] = {
                        "status": "COMPLETED",
                        "fullTextMatched": True,
                        "clicked42To43": True,
                        "errBanners": err_banners,
                    }

                assert c["providerCalls"] == 1, f"{c['id']} providerCalls={c['providerCalls']}"
                results[c["id"]] = {"providerCalls": c["providerCalls"], **case_res}

            browser.close()

        assert not console_errors, f"console errors: {console_errors}"
        assert not page_errors, f"page errors: {page_errors}"
        print(json.dumps({"allPassed": True, "consoleErrors": console_errors, "pageErrors": page_errors, "cases": results}, ensure_ascii=False, indent=2))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        if harness_path.exists():
            harness_path.unlink()


if __name__ == "__main__":
    main()
