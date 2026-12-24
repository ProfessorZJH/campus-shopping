"""Phase 06 Real Chromium A/B/C Interactive Latency Benchmark.

Runs >= 5 warmup rounds + >= 30 formal rotated rounds (A/B/C, B/C/A, C/A/B)
against the real built Vue 3 app + QuickJS-NG WASM Worker inside Chromium,
separating:
  - sandboxExecMs (QuickJS internal execution)
  - workerCommMs (Worker IPC round-trip minus QuickJS exec)
  - reconcileMs (HostReconciler diff/patch apply)
  - domUpdateMs (Vue reactive update + nextTick)
  - browserInteractionMs (real Playwright click -> expected DOM output)
  - endToEndMs (load -> DOM ready -> click verified)

Writes raw samples + P50/P95/SD/95% CI stats to:
  `var/verify/genui-rebuild-phase-06/phase06-abc-browser-benchmarks.json`
"""

import argparse
import json
import math
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parent.parent
OUT_DIR = GENUI_DIR.parent / "var" / "verify" / "genui-rebuild-phase-06"
OUT_DIR.mkdir(parents=True, exist_ok=True)
PORT = 4199
BASE_URL = f"http://127.0.0.1:{PORT}"

T_CRIT_95 = {
    1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306,
    9: 2.262, 10: 2.228, 11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131,
    16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086, 21: 2.080, 22: 2.074,
    23: 2.069, 24: 2.064, 25: 2.060, 26: 2.056, 27: 2.052, 28: 2.048, 29: 2.045, 30: 2.042,
}


def summarize(vals):
    vals = [float(v) for v in vals if v is not None]
    if not vals:
        return {"count": 0, "p50": 0, "p95": 0, "mean": 0, "sd": 0, "ci95Low": 0, "ci95High": 0}
    s = sorted(vals)
    n = len(s)
    p50 = s[min(n - 1, max(0, math.ceil(0.50 * n) - 1))]
    p95 = s[min(n - 1, max(0, math.ceil(0.95 * n) - 1))]
    mean = sum(s) / n
    var = sum((x - mean) ** 2 for x in s) / (n - 1) if n > 1 else 0.0
    sd = math.sqrt(var)
    t = T_CRIT_95.get(n - 1, 2.021 if n - 1 <= 40 else 1.98 if n - 1 <= 120 else 1.96)
    margin = t * (sd / math.sqrt(n)) if n > 1 else 0.0
    return {
        "count": n,
        "p50": round(p50, 3),
        "p95": round(p95, 3),
        "mean": round(mean, 3),
        "sd": round(sd, 3),
        "ci95Low": round(mean - margin, 3),
        "ci95High": round(mean + margin, 3),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--warmups", type=int, default=5)
    parser.add_argument("--samples", type=int, default=30)
    args = parser.parse_args()

    # Reuse the real built Vue app via static server + real GenerationSessionService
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

const service = new GenerationSessionService({{
  mockProvider: {{
    identity: {{ kind: 'mock-test', name: 'mock-fault-injector', model: 'recorded-replay/1.0', baseUrlRedacted: 'local://replay' }},
    async *streamChat(input) {{
      const traceId = input.messages[input.messages.length - 1]?.content || '';
      const isBatch = input.prompt === 'batch' || traceId.startsWith('batch:');
      const realId = traceId.replace(/^batch:/, '');
      const realTrace = RECORDED_REPLAY_TRACES.find((t) => t.id === realId);
      if (!realTrace) throw new Error('unknown trace ' + traceId);
      if (isBatch) {{
        yield {{ kind: 'content', text: realTrace.source }};
      }} else {{
        for (let i = 0; i < realTrace.source.length; i += realTrace.chunkSize) {{
          yield {{ kind: 'content', text: realTrace.source.slice(i, i + realTrace.chunkSize) }};
          await new Promise((r) => setTimeout(r, 2));
        }}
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
  if (u.pathname === '/__bench/start') {{
    const mode = u.searchParams.get('mode') || 'C';
    const traceId = u.searchParams.get('traceId') || 'rec-budget-1000';
    const id = createStateIdentity({{ conversationId: 'p06-babc', messageId: mode + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) }});
    const s = service.startSession({{
      identity: id,
      prompt: mode === 'A' ? 'batch:' + traceId : traceId,
      providerMode: 'mock',
      coalesceMs: mode === 'A' ? 500 : mode === 'B' ? 0 : 35,
    }});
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
console.log('P06_BABC_READY');
"""
    harness_path = GENUI_DIR / "_p06_babc_harness.mjs"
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
            if "P06_BABC_READY" in line:
                ready = True
                break
            if proc.poll() is not None:
                raise RuntimeError(f"Harness exited: {proc.stderr.read()}")
        if not ready:
            raise RuntimeError("Harness timeout")

        import urllib.request
        rotation = [
            ["A_batch_coalesce", "B_stream_eager_flush", "C_stream_incremental_patch"],
            ["B_stream_eager_flush", "C_stream_incremental_patch", "A_batch_coalesce"],
            ["C_stream_incremental_patch", "A_batch_coalesce", "B_stream_eager_flush"],
        ]
        short_map = {
            "A_batch_coalesce": "A",
            "B_stream_eager_flush": "B",
            "C_stream_incremental_patch": "C",
        }
        raw_samples = []

        def run_one(variant: str):
            mode_code = short_map[variant]
            with urllib.request.urlopen(f"{BASE_URL}/__bench/start?mode={mode_code}&traceId=rec-budget-1000", timeout=5) as r:
                sid = json.loads(r.read().decode("utf-8"))["sessionId"]
            t0 = time.perf_counter()
            page.goto(f"{BASE_URL}/?view=chat&resumeSession={sid}&afterSeq=0", wait_until="domcontentloaded")
            page.get_by_test_id("turn-status").filter(has_text="COMPLETED").wait_for(timeout=15000)
            host_loc = page.locator(".genui-host").first
            plus_btn = host_loc.get_by_role("button", name="+", exact=True)
            plus_btn.wait_for(timeout=5000)
            c0 = time.perf_counter()
            plus_btn.click()
            host_loc.get_by_text("数量: 3").wait_for(timeout=5000)
            click_ms = (time.perf_counter() - c0) * 1000.0
            e2e_ms = (time.perf_counter() - t0) * 1000.0
            timings = host_loc.evaluate(
                """(el) => ({
                  sandboxExecMs: Number(el.getAttribute('data-genui-sandbox-ms') || 0),
                  workerRoundTripMs: Number(el.getAttribute('data-genui-worker-rt-ms') || 0),
                  workerCommMs: Number(el.getAttribute('data-genui-worker-comm-ms') || 0),
                  reconcileMs: Number(el.getAttribute('data-genui-reconcile-ms') || 0),
                  domUpdateMs: Number(el.getAttribute('data-genui-dom-ms') || 0),
                })"""
            )
            return {
                "variant": variant,
                "endToEndMs": round(e2e_ms, 3),
                "browserInteractionMs": round(click_ms, 3),
                **timings,
            }

        with sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 1280, "height": 900})

            for w in range(args.warmups):
                for v in rotation[w % len(rotation)]:
                    run_one(v)

            for r in range(args.samples):
                order_idx = r % len(rotation)
                for pos, v in enumerate(rotation[order_idx]):
                    sample = run_one(v)
                    raw_samples.append({"round": r + 1, "orderIndex": order_idx, "position": pos, **sample})

            browser.close()

        variants = ["A_batch_coalesce", "B_stream_eager_flush", "C_stream_incremental_patch"]
        summary_rows = []
        metrics = ["endToEndMs", "browserInteractionMs", "sandboxExecMs", "workerCommMs", "reconcileMs", "domUpdateMs"]
        for v in variants:
            s = [x for x in raw_samples if x["variant"] == v]
            summary_rows.append({
                "variant": v,
                "n": len(s),
                **{mk: summarize([x[mk] for x in s]) for mk in metrics},
            })

        report = {
            "phase": "phase-06",
            "mode": "recorded_replay",
            "experiment": "browser_coalesce_strategy_comparison",
            "scopeNotice": "SCOPE NOTICE: This Chromium experiment compares server-side SSE batching/coalescing strategies (batch vs coalesceMs=0 vs coalesceMs=35) on the SAME incremental compiler/patch renderer — it is NOT a comparison of three complete rendering architectures. Full A/B/C rendering architecture comparison is measured in phase06-abc-benchmarks.json.",
            "warmupRounds": args.warmups,
            "formalRounds": args.samples,
            "orderRotation": rotation,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "rows": summary_rows,
            "rawSamples": raw_samples,
        }
        out_path = OUT_DIR / "phase06-abc-browser-benchmarks.json"
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({**report, "rawSamples": f"[{len(raw_samples)} raw samples saved]"}, indent=2))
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
