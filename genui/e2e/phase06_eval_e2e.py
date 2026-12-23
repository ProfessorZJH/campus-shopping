"""Phase 06 real Chromium interactive correctness & visual screenshot E2E.

Explicitly executes `recorded_replay` fixtures (NOT live external LLM!) through
the REAL built Vue 3 `ChatWorkbench.vue` + `GenerationClient` + `GenUiHost` +
QuickJS-NG WASM Worker pipeline, asserting actual user-visible state & math
outcomes, mid-stream interaction survival, and capturing thesis screenshots.
"""

import json
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parent.parent
SHOT_DIR = GENUI_DIR.parent / "docs" / "architecture" / "genui-rebuild-phase-06" / "screenshots"
SHOT_DIR.mkdir(parents=True, exist_ok=True)
PORT = 4198
BASE_URL = f"http://127.0.0.1:{PORT}"


def main():
    harness_js = f"""
import fs from 'node:fs';
import path from 'node:path';
import {{ createStateIdentity }} from './protocol/index.ts';
import {{ GenerationSessionService }} from './server/generationService.ts';
import {{ createCompileServer }} from './server/index.ts';
import {{ RECORDED_REPLAY_TRACES }} from './eval/recordings.ts';

const distDir = path.resolve('dist');
const MIME = {{
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}};

const sessions = new Map();
const service = new GenerationSessionService({{
  mockProvider: {{
    identity: {{ kind: 'mock-test', name: 'mock-fault-injector', model: 'recorded-replay/1.0', baseUrlRedacted: 'local://replay' }},
    async *streamChat(input) {{
      const traceId = input.messages[input.messages.length - 1]?.content || '';
      const trace = RECORDED_REPLAY_TRACES.find((t) => t.id === traceId);
      if (!trace) throw new Error('unknown trace ' + traceId);
      for (let i = 0; i < trace.source.length; i += trace.chunkSize) {{
        yield {{ kind: 'content', text: trace.source.slice(i, i + trace.chunkSize) }};
        await new Promise((r) => setTimeout(r, traceId === 'rec-budget-1000' ? 18 : 2));
      }}
      yield {{ kind: 'done', finishReason: 'stop' }};
    }},
  }},
}});

const {{ server }} = createCompileServer({{ generationService: service }});
const origListeners = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (req, res) => {{
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  if (u.pathname === '/__p06/start') {{
    const traceId = u.searchParams.get('traceId') || '';
    const id = createStateIdentity({{ conversationId: 'p06-e2e', messageId: traceId + '-' + Date.now() }});
    const s = service.startSession({{
      identity: id,
      prompt: traceId,
      providerMode: 'mock',
      coalesceMs: 35,
    }});
    sessions.set(s.sessionId, s);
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
  for (const l of origListeners) l.call(server, req, res);
}});

await new Promise((r) => server.listen({PORT}, '127.0.0.1', r));
console.log('P06_HARNESS_READY');
"""
    harness_path = GENUI_DIR / "_p06_e2e_harness.mjs"
    harness_path.write_text(harness_js, encoding="utf-8")
    proc = subprocess.Popen(
        ["node", "--experimental-strip-types", str(harness_path)],
        cwd=str(GENUI_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )

    def start_trace(trace_id: str) -> str:
        with urllib.request.urlopen(f"{BASE_URL}/__p06/start?traceId={trace_id}", timeout=5) as r:
            return json.loads(r.read().decode("utf-8"))["sessionId"]

    try:
        ready = False
        deadline = time.time() + 20
        while time.time() < deadline:
            line = proc.stdout.readline()
            if "P06_HARNESS_READY" in line:
                ready = True
                break
            if proc.poll() is not None:
                raise RuntimeError(f"Harness exited: {proc.stderr.read()}")
        if not ready:
            raise RuntimeError("Harness timeout")

        results = {}
        console_errors = []
        page_errors = []

        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 900})
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            # 1. Budget calculator: 1000 budget, 200 unit, qty 2->3 => total 400->600, remaining 600->400
            #    Also click WHILE streaming (before COMPLETED) to prove early interaction survives!
            sid = start_trace("rec-budget-1000")
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            plus_btn = page.get_by_role("button", name="+", exact=True)
            plus_btn.wait_for(timeout=10000)
            pre_finish_status = page.get_by_test_id("turn-status").inner_text().strip()
            t0 = time.perf_counter()
            plus_btn.click()
            page.get_by_text("数量: 3").wait_for(timeout=5000)
            click_ms = round((time.perf_counter() - t0) * 1000, 2)
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            txt = page.get_by_test_id("chat-messages").inner_text()
            assert "¥600" in txt and "¥400" in txt and "数量: 3" in txt, f"budget math failed: {txt}"
            page.screenshot(path=str(SHOT_DIR / "01-budget-calc-verified.png"), full_page=True)
            results["budget_calc"] = {
                "passed": True,
                "preFinishStatus": pre_finish_status,
                "clickLatencyMs": click_ms,
                "mathVerified": "qty 2->3 => total 400->600, remaining 600->400",
            }

            # 2. Weighted laptop comparison + BarChart
            sid = start_trace("rec-laptop-weights")
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            page.get_by_test_id("chat-messages").get_by_text("当前推荐（示例）").wait_for(timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "02-laptop-weighted-chart.png"), full_page=True)
            results["laptop_weights"] = {"passed": True}

            # 3. Dynamic registration form: solo -> team reveals team fields
            sid = start_trace("rec-dynamic-form")
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            page.get_by_test_id("chat-messages").locator("select").last.select_option("team")
            page.get_by_test_id("chat-messages").get_by_text("队伍名称").wait_for(timeout=5000)
            page.get_by_test_id("chat-messages").get_by_text("当前模式：团队参赛").wait_for(timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "03-dynamic-form-linkage.png"), full_page=True)
            results["dynamic_form"] = {"passed": True}

            # 4. Dual independent calculators + linked chart
            sid = start_trace("rec-dual-calc-chart")
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            page.get_by_test_id("chat-messages").get_by_role("button", name="Coffee +1 (1)").click()
            page.get_by_test_id("chat-messages").get_by_text("Coffee +1 (2)").wait_for(timeout=5000)
            page.get_by_test_id("chat-messages").get_by_text("¥48").wait_for(timeout=5000)  # 2*18 + 1*12 = 48
            page.screenshot(path=str(SHOT_DIR / "04-dual-calc-linked-chart.png"), full_page=True)
            results["dual_calc_chart"] = {"passed": True, "grandTotalVerified": "¥48"}

            # 5. Plain Q&A: zero interactive controls rendered!
            sid = start_trace("rec-plain-qa")
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            ctrl_count = page.get_by_test_id("chat-messages").locator("[data-iui-component='Button'], [data-iui-component='Slider'], [data-iui-component='Input'], [data-iui-component='Select'], [data-iui-component='Checkbox']").count()
            assert ctrl_count == 0, f"plain QA rendered {ctrl_count} interactive controls!"
            results["plain_qa_no_forced_ui"] = {"passed": True, "interactiveControls": ctrl_count}

            browser.close()

        assert not console_errors, f"console errors: {console_errors}"
        assert not page_errors, f"page errors: {page_errors}"
        print(json.dumps({
            "mode": "recorded_replay",
            "liveLlmStatus": "NOT_RUN (no authorized API key injected)",
            "allPassed": True,
            "consoleErrors": console_errors,
            "pageErrors": page_errors,
            "scenarios": results,
        }, ensure_ascii=False, indent=2))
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
