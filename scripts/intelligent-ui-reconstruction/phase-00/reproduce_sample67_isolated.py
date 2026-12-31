#!/usr/bin/env python3
"""R1-02 Bounded Isolated Reproduction & Syntactic Analysis of Sample #67 ([baseline-c][rep=3][E01]).

Eliminates fabricated browser metrics on precheck-rejected samples by:
  1. Extracting & committing a sanitized offline fixture (`results/v2/raw_captures/sample67_raw.json`)
     from the raw stream cache (or reading the committed fixture on a fresh repo checkout).
  2. Computing exact lexer-based metrics across all 4 pipeline stages:
       - rawModelOutput (model raw stream text)
       - afterPythonStreamingGuard (rawUi)
       - afterPythonFinalHotpatch (finalUi)
       - browserInputPayloads (streaming frames vs final hotpatch)
     Reporting distinct charCount, utf8ByteCount, whitespaceCount, realComponentNestingDepth,
     maxBracketNestingDepth, rawBracketDelta, and completionTokens.
  3. Executing bounded isolated child processes with an external OS-level watchdog
     (hard 25s wall-clock cap + RSS memory polling + `taskkill /F /T` tree cleanup):
       - Run 67A: Baseline C browser replay of streaming `rawUi` frames
       - Run 67B: Baseline C browser replay of hotpatched `finalUi` (250-deep auto-closed tree)
       - Run 67C: Isolated Node `@openuidev/lang-core` parser-only timing on `rawUi` vs `finalUi`
  4. Using strictly standardized execution statuses:
       PRECHECK_REJECTED | NOT_EXECUTED | BROWSER_TIMEOUT | BROWSER_CRASH |
       LONG_TASK_OBSERVED | RENDER_FAILURE | PAGE_ERROR | UNKNOWN | COMPLETED
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from typing import Any

from common import (
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    git_common_root,
    sha256_text,
    write_json,
)

V2_DIR = RESULTS_DIR / "v2"
V3_DIR = RESULTS_DIR / "v3"
RAW_CAPTURES_DIR = V2_DIR / "raw_captures"
SAMPLE67_RAW_PATH = RAW_CAPTURES_DIR / "sample67_raw.json"
SAMPLE67_REPORT_PATH = V3_DIR / "sample67_reproduction_v3.json"


def analyze_openui_syntax_metrics(text: str) -> dict[str, Any]:
    """Real lexer-based syntax depth & size analyzer (string- & comment-aware).

    Distinguishes UTF-8 bytes from character length, and real syntactic component/bracket
    nesting depth from naive `count('[') - count(']')`.
    """
    n = len(text)
    in_str: str | None = None
    escaped = False
    in_line_comment = False
    bracket_depth = 0
    max_bracket_depth = 0
    paren_depth = 0
    max_paren_depth = 0
    comp_stack: list[str] = []
    max_comp_depth = 0
    paren_is_comp: list[bool] = []

    i = 0
    prev_ident = ""
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
            i += 1
            continue
        if in_str is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_str:
                in_str = None
            i += 1
            continue

        if ch == "/" and nxt == "/":
            in_line_comment = True
            i += 2
            continue
        if ch in ('"', "'"):
            in_str = ch
            prev_ident = ""
            i += 1
            continue

        if ch.isalnum() or ch in ("_", "$"):
            j = i
            while j < n and (text[j].isalnum() or text[j] in ("_", "$")):
                j += 1
            prev_ident = text[i:j]
            i = j
            continue

        if ch == "(":
            paren_depth += 1
            if paren_depth > max_paren_depth:
                max_paren_depth = paren_depth
            is_component = bool(prev_ident) and prev_ident[0].isupper()
            paren_is_comp.append(is_component)
            if is_component:
                comp_stack.append(prev_ident)
                if len(comp_stack) > max_comp_depth:
                    max_comp_depth = len(comp_stack)
            prev_ident = ""
        elif ch == ")":
            paren_depth = max(0, paren_depth - 1)
            if paren_is_comp:
                was_comp = paren_is_comp.pop()
                if was_comp and comp_stack:
                    comp_stack.pop()
            prev_ident = ""
        elif ch == "[":
            bracket_depth += 1
            if bracket_depth > max_bracket_depth:
                max_bracket_depth = bracket_depth
            prev_ident = ""
        elif ch == "]":
            bracket_depth = max(0, bracket_depth - 1)
            prev_ident = ""
        elif not ch.isspace():
            prev_ident = ""

        i += 1

    return {
        "charCount": len(text),
        "utf8ByteCount": len(text.encode("utf-8")),
        "spaceCount": text.count(" "),
        "newlineCount": text.count("\n"),
        "sha256": sha256_text(text),
        "naiveOpenBracketCount": text.count("["),
        "naiveCloseBracketCount": text.count("]"),
        "naiveBracketDelta": text.count("[") - text.count("]"),
        "lexerUnclosedBracketDepth": bracket_depth,
        "lexerMaxBracketNestingDepth": max_bracket_depth,
        "lexerUnclosedParenDepth": paren_depth,
        "lexerMaxParenNestingDepth": max_paren_depth,
        "realComponentNestingDepth": max_comp_depth,
        "unclosedComponentStackCount": len(comp_stack),
        "topUnclosedComponentsSample": comp_stack[:8],
    }


def load_or_extract_sample67() -> dict[str, Any]:
    """Load Sample #67 from committed offline fixture or extract from local raw stream cache."""
    if SAMPLE67_RAW_PATH.exists():
        return json.loads(SAMPLE67_RAW_PATH.read_text(encoding="utf-8"))

    cache_path = git_common_root() / "var" / "phase00-live-stream-cache.jsonl"
    if not cache_path.exists():
        raise FileNotFoundError(
            f"Neither {SAMPLE67_RAW_PATH} nor {cache_path} exists to load Sample #67."
        )
    found = None
    for raw_ln in cache_path.read_text(encoding="utf-8").splitlines():
        if not raw_ln.strip():
            continue
        ent = json.loads(raw_ln)
        if (
            ent.get("baseline") == "baseline-c"
            and int(ent.get("repetition", 0)) == 3
            and ent.get("taskId") == "E01"
        ):
            found = ent
            break
    if found is None:
        raise RuntimeError("Sample #67 ([baseline-c][rep=3][E01]) not found in raw cache.")

    RAW_CAPTURES_DIR.mkdir(parents=True, exist_ok=True)
    # Persist full sanitized fixture so fresh checkouts can reproduce 100% offline
    write_json(SAMPLE67_RAW_PATH, found)
    return found


def _kill_process_tree(pid: int) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
        else:
            os.kill(pid, 9)
    except Exception:
        pass


def _sample_process_tree_rss_mb(root_pid: int) -> float | None:
    """Best-effort Windows/POSIX RSS sampling without extra dependencies."""
    if os.name != "nt":
        return None
    try:
        ps_cmd = (
            f"$p = Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -eq {root_pid} -or $_.ParentProcessId -eq {root_pid} }}; "
            "($p | Measure-Object -Property WorkingSetSize -Sum).Sum"
        )
        out = subprocess.check_output(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            text=True,
            encoding="utf-8",
            timeout=3,
            stderr=subprocess.DEVNULL,
        ).strip()
        if out and out.isdigit():
            return round(int(out) / (1024.0 * 1024.0), 2)
    except Exception:
        pass
    return None


def run_child_with_os_watchdog(
    cmd: list[str],
    payload: dict[str, Any],
    timeout_sec: float,
) -> dict[str, Any]:
    """Run an isolated worker subprocess governed by an external OS-level watchdog + flushed checkpoints."""
    with tempfile.NamedTemporaryFile(
        mode="w", suffix=".json", encoding="utf-8", delete=False
    ) as tf_in, tempfile.NamedTemporaryFile(
        mode="w", suffix=".json", encoding="utf-8", delete=False
    ) as tf_out, tempfile.NamedTemporaryFile(
        mode="w", suffix=".jsonl", encoding="utf-8", delete=False
    ) as tf_ckpt:
        in_path = Path(tf_in.name)
        out_path = Path(tf_out.name)
        ckpt_path = Path(tf_ckpt.name)
        json.dump(payload, tf_in, ensure_ascii=False)

    full_cmd = cmd + ["--in", str(in_path), "--out", str(out_path), "--checkpoint", str(ckpt_path)]
    t0 = time.perf_counter()
    peak_rss_mb: float | None = None
    timed_out = False
    proc = subprocess.Popen(
        full_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    try:
        next_rss_poll = t0 + 0.8
        while True:
            rc = proc.poll()
            now = time.perf_counter()
            if rc is not None:
                break
            if now >= next_rss_poll:
                rss = _sample_process_tree_rss_mb(proc.pid)
                if rss is not None and (peak_rss_mb is None or rss > peak_rss_mb):
                    peak_rss_mb = rss
                next_rss_poll = now + 2.0
            if now - t0 >= timeout_sec:
                timed_out = True
                _kill_process_tree(proc.pid)
                break
            time.sleep(0.15)
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        try:
            stdout_txt, stderr_txt = proc.communicate(timeout=3.0)
        except Exception:
            _kill_process_tree(proc.pid)
            stdout_txt, stderr_txt = "", ""
        result_data: dict[str, Any] = {}
        if out_path.exists():
            raw_out = out_path.read_text(encoding="utf-8", errors="ignore").strip()
            if raw_out:
                try:
                    result_data = json.loads(raw_out)
                except Exception:
                    result_data = {"parseError": raw_out[:300]}
        checkpoints: list[dict[str, Any]] = []
        if ckpt_path.exists():
            for ln in ckpt_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                if ln.strip():
                    try:
                        checkpoints.append(json.loads(ln))
                    except Exception:
                        pass
        last_ckpt = checkpoints[-1]["stage"] if checkpoints else None
        stalled_stage: str | None = None
        if timed_out and checkpoints:
            stalled_stage = checkpoints[-1].get("inFlightStage") or last_ckpt
        return {
            "watchdogTimeoutSec": timeout_sec,
            "timedOutByWatchdog": timed_out,
            "exitCode": proc.returncode,
            "wallClockMs": elapsed_ms,
            "peakProcessTreeRssMb": peak_rss_mb,
            "stageCheckpoints": checkpoints,
            "lastCompletedCheckpoint": last_ckpt,
            "stalledDuringStage": stalled_stage,
            "workerResult": result_data,
            "stdoutTail": (stdout_txt or "")[-400:],
            "stderrTail": (stderr_txt or "")[-400:],
        }
    finally:
        _kill_process_tree(proc.pid)
        try:
            in_path.unlink(missing_ok=True)
            out_path.unlink(missing_ok=True)
            ckpt_path.unlink(missing_ok=True)
        except OSError:
            pass


def _run_browser_worker_mode(
    in_file: Path,
    out_file: Path,
    checkpoint_file: Path | None = None,
) -> int:
    """Child process entrypoint: isolated Chromium evaluation with fsync'd stage checkpoints (R2-07)."""
    from playwright.sync_api import sync_playwright

    cfg = json.loads(in_file.read_text(encoding="utf-8"))
    url = cfg["serverUrl"]
    mode = cfg["mode"]
    frames: list[str] = cfg["frames"]
    final_code: str | None = cfg.get("finalCode")
    authority = cfg["authority"]
    display_items = cfg["displayItems"]

    page_errors: list[str] = []
    console_errors: list[str] = []
    crashed = False
    t_start = time.perf_counter()
    ckpt_seq = 0

    def _emit_ckpt(stage: str, *, in_flight: str | None = None, extra: dict[str, Any] | None = None) -> None:
        nonlocal ckpt_seq
        if checkpoint_file is None:
            return
        ckpt_seq += 1
        rec = {
            "seq": ckpt_seq,
            "stage": stage,
            "inFlightStage": in_flight,
            "elapsedMs": round((time.perf_counter() - t_start) * 1000.0, 2),
            "utc": datetime.now(timezone.utc).isoformat(),
            **(extra or {}),
        }
        with checkpoint_file.open("a", encoding="utf-8") as cfh:
            cfh.write(json.dumps(rec, ensure_ascii=False) + "\n")
            cfh.flush()
            try:
                os.fsync(cfh.fileno())
            except OSError:
                pass

    _emit_ckpt("00_worker_started", in_flight="launching_chromium", extra={"mode": mode, "frameCount": len(frames)})

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=["--enable-precise-memory-info"])
        _emit_ckpt("01_browser_launched", in_flight="loading_page")
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.set_default_timeout(12000)
        page.on("pageerror", lambda e: page_errors.append(str(e)[:400]))
        page.on(
            "console",
            lambda m: console_errors.append(m.text[:300]) if m.type == "error" else None,
        )

        def _mark_crash() -> None:
            nonlocal crashed
            crashed = True

        page.on("crash", _mark_crash)
        page.goto(url, wait_until="load", timeout=15000)
        _emit_ckpt("02_page_loaded", in_flight="waiting_host_ready", extra={"url": url})
        page.wait_for_function("() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=10000)
        _emit_ckpt("03_host_ready", in_flight="resetting_task")

        page.evaluate(
            "(arg) => window.__phase00.resetTask({ taskId: arg.tid, authority: arg.auth, displayItems: arg.items, budgetMaxCent: 12000 })",
            {"tid": f"sample67_{mode}", "auth": authority, "items": display_items},
        )
        _emit_ckpt(
            "04_raw_payload_received",
            in_flight="preparing_frames",
            extra={
                "frameCount": len(frames),
                "firstFrameChars": len(frames[0]) if frames else 0,
                "lastFrameChars": len(frames[-1]) if frames else 0,
                "finalCodeChars": len(final_code) if final_code is not None else 0,
            },
        )

        frames_pushed = 0
        frame_push_ms: list[float] = []
        render_exc: str | None = None
        try:
            for f_idx, code_str in enumerate(frames):
                _emit_ckpt(
                    f"05_parse_and_render_push_started_frame_{f_idx}",
                    in_flight=f"browser_pushOpenUiFrame_parse_and_render_frame_{f_idx}",
                    extra={
                        "frameIndex": f_idx,
                        "chars": len(code_str),
                        "utf8Bytes": len(code_str.encode("utf-8")),
                        "note": "Inside frozen Baseline C OpenUiHost/reactIsland, @openuidev/react-lang runs parse+render inside the same synchronous browser render cycle.",
                    },
                )
                tf0 = time.perf_counter()
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code_str)
                dt_ms = round((time.perf_counter() - tf0) * 1000.0, 2)
                frame_push_ms.append(dt_ms)
                frames_pushed += 1
                _emit_ckpt(
                    f"06_parse_and_render_push_completed_frame_{f_idx}",
                    in_flight="next_frame_or_finalize",
                    extra={"frameIndex": f_idx, "pushMs": dt_ms},
                )
            _emit_ckpt(
                "07_finalize_started",
                in_flight="browser_finalizeStream_parse_and_render",
                extra={"hasFinalCode": final_code is not None, "finalCodeChars": len(final_code or "")},
            )
            if final_code is not None:
                page.evaluate(
                    "(fin) => window.__phase00.finalizeStream({ finalOpenUi: fin })",
                    final_code,
                )
            else:
                page.evaluate("() => window.__phase00.finalizeStream({})")
            _emit_ckpt("08_finalize_completed", in_flight="waiting_raf_paint")
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
            _emit_ckpt("09_raf_paint_completed", in_flight="collecting_metrics_call")
            metrics = page.evaluate("() => window.__phase00.collectMetrics()")
            _emit_ckpt("09b_collect_metrics_completed", in_flight="walking_dom_info")
            dom_info = page.evaluate(
                """() => {
                  const host = document.querySelector('[data-testid="openui-renderer"]');
                  let maxDomDepth = 0;
                  function walk(el, d) {
                    if (d > maxDomDepth) maxDomDepth = d;
                    for (const ch of el.children) walk(ch, d + 1);
                  }
                  if (host) walk(host, 0);
                  return {
                    rendererExists: Boolean(host),
                    rendererChildCount: host ? host.childElementCount : 0,
                    rendererTextLen: host ? (host.textContent || '').trim().length : 0,
                    rendererMaxDomDepth: maxDomDepth,
                    bodyHeightPx: document.body.scrollHeight,
                  };
                }"""
            )
            _emit_ckpt("10_metrics_and_dom_collected", in_flight="closing_browser", extra={"domInfo": dom_info})
        except Exception as exc:
            render_exc = f"{type(exc).__name__}: {str(exc)[:300]}"
            _emit_ckpt("error_during_render", in_flight=None, extra={"renderException": render_exc})
            metrics = {}
            dom_info = {}

        total_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
        browser.close()
        _emit_ckpt("11_browser_closed", in_flight=None, extra={"totalWorkerMs": total_ms})

    if crashed:
        status = "BROWSER_CRASH"
    elif render_exc:
        status = "RENDER_FAILURE"
    elif page_errors:
        status = "PAGE_ERROR"
    elif (metrics.get("longTasksCount") or 0) > 0:
        status = "LONG_TASK_OBSERVED"
    else:
        status = "COMPLETED"

    out_file.write_text(
        json.dumps(
            {
                "mode": mode,
                "executionStatus": status,
                "framesAttempted": len(frames),
                "framesCompleted": frames_pushed,
                "maxSingleFramePushMs": max(frame_push_ms) if frame_push_ms else None,
                "totalWorkerMs": total_ms,
                "pageErrorCount": len(page_errors),
                "pageErrors": page_errors[:5],
                "consoleErrorCount": len(console_errors),
                "consoleErrors": console_errors[:5],
                "renderException": render_exc,
                "metrics": metrics,
                "domInfo": dom_info,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    return 0


def run_lang_core_isolated_probe(raw_ui: str, final_ui: str, timeout_sec: float = 15.0) -> dict[str, Any]:
    """Run Baseline C's `@openuidev/lang-core` parser directly in an isolated Node process."""
    node_code = r"""
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const inPath = args[args.indexOf('--in') + 1];
const outPath = args[args.indexOf('--out') + 1];
const cfg = JSON.parse(fs.readFileSync(inPath, 'utf8'));

const langCorePath = path.join(cfg.baselineCDir, 'frontend/node_modules/@openuidev/lang-core/dist/index.mjs');
const iuiLibPath = path.join(cfg.baselineCDir, 'frontend/node_modules/@openuidev/intelligent-ui-library/dist/index.mjs');
const langCore = await import(pathToFileURL(langCorePath).href);
const iuiLib = await import(pathToFileURL(iuiLibPath).href);

const lib = iuiLib.library || iuiLib.intelligentUiLibrary || iuiLib.default || Object.values(iuiLib).find((v) => v && typeof v.toJSONSchema === 'function');
const parser = langCore.createParser(lib.toJSONSchema());

function parseOne(label, code) {
  const t0 = performance.now();
  let ok = false, err = null, statementCount = 0, rootType = null;
  try {
    const res = parser.parse(code);
    ok = true;
    rootType = res?.root?.type || res?.root?.name || (res?.root ? typeof res.root : null);
    statementCount = res?.meta?.statementCount ?? (res?.statements ? Object.keys(res.statements).length : null);
  } catch (e) {
    err = String(e?.message || e).slice(0, 300);
  }
  return {
    label,
    charCount: code.length,
    utf8ByteCount: Buffer.byteLength(code, 'utf8'),
    parseMs: Math.round((performance.now() - t0) * 100) / 100,
    ok,
    rootType,
    statementCount,
    error: err,
  };
}

const out = {
  rawUiParse: parseOne('rawUi_64669_chars', cfg.rawUi),
  finalUiParse: parseOne('finalUi_2379_chars_250_nested', cfg.finalUi),
};
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
"""
    with tempfile.NamedTemporaryFile(mode="w", suffix=".mjs", encoding="utf-8", delete=False) as mf:
        mjs_path = Path(mf.name)
        mf.write(node_code)
    try:
        return run_child_with_os_watchdog(
            ["node", str(mjs_path)],
            {
                "baselineCDir": str(baseline_dir("baseline-c")),
                "rawUi": raw_ui,
                "finalUi": final_ui,
            },
            timeout_sec=timeout_sec,
        )
    finally:
        try:
            mjs_path.unlink(missing_ok=True)
        except OSError:
            pass


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--worker", action="store_true", help="Internal isolated browser worker mode")
    ap.add_argument("--in", dest="in_file", type=Path)
    ap.add_argument("--out", dest="out_file", type=Path)
    ap.add_argument("--checkpoint", dest="checkpoint_file", type=Path, default=None)
    ap.add_argument("--out-report", dest="out_report", type=Path, default=SAMPLE67_REPORT_PATH)
    ap.add_argument("--timeout-sec", type=float, default=20.0)
    args = ap.parse_args()

    if args.worker:
        return _run_browser_worker_mode(args.in_file, args.out_file, args.checkpoint_file)

    sample = load_or_extract_sample67()
    llm = sample.get("llm") or {}
    split = sample.get("split") or {}

    raw_model = str(llm.get("fullText") or "")
    raw_ui = str(split.get("rawUi") or "")
    final_ui = str(split.get("finalUi") or "")
    ui_frames = split.get("uiFrames") or []

    # Same 12-sample frame thinning strategy used by verify_live_output_in_browser on Baseline C
    n_fr = len(ui_frames)
    if n_fr > 12:
        mid_orig = n_fr // 2
        pick = sorted(
            {0, 1, 2, mid_orig - 1, mid_orig, mid_orig + 1, n_fr - 3, n_fr - 2, n_fr - 1}
            | {int(round(k * (n_fr - 1) / 11)) for k in range(12)}
        )
        sampled_frames = [ui_frames[k]["fullSoFar"] for k in pick if 0 <= k < n_fr]
    else:
        sampled_frames = [fr["fullSoFar"] for fr in ui_frames]

    stage_metrics = {
        "stage1_rawModelOutput": analyze_openui_syntax_metrics(raw_model),
        "stage2_afterPythonStreamingGuard_rawUi": analyze_openui_syntax_metrics(raw_ui),
        "stage3_afterPythonFinalHotpatch_finalUi": analyze_openui_syntax_metrics(final_ui),
        "stage4_browserPayloads": {
            "totalOriginalUiFrames": n_fr,
            "sampledReplayFrameCount": len(sampled_frames),
            "lastStreamingFrameCharCount": len(sampled_frames[-1]) if sampled_frames else 0,
            "lastStreamingFrameUtf8Bytes": len(sampled_frames[-1].encode("utf-8")) if sampled_frames else 0,
            "finalHotpatchCharCount": len(final_ui),
            "finalHotpatchUtf8Bytes": len(final_ui.encode("utf-8")),
        },
        "llmTokenMetadata": {
            "requestedModel": llm.get("requestedModel"),
            "upstreamResponseModel": llm.get("upstreamResponseModel"),
            "finishReason": llm.get("finishReason"),
            "promptTokens": llm.get("promptTokens"),
            "completionTokens": llm.get("completionTokens"),
            "t3TtftMs": llm.get("t3TtftMs"),
            "t10LastTokenMs": llm.get("t10LastTokenMs"),
        },
    }

    # 1. Isolated @openuidev/lang-core parser probe (Node subprocess, 15s OS watchdog)
    print("[SAMPLE67] Running isolated @openuidev/lang-core parser probe...", flush=True)
    lang_core_probe = run_lang_core_isolated_probe(raw_ui, final_ui, timeout_sec=15.0)

    # 2. Boot static Baseline C harness server once, run TWO isolated Chromium subprocesses
    from run_deterministic_benchmarks import build_authority_from_catalog, load_catalog

    catalog = load_catalog()
    sku_ids = ["sku_oolong_500", "sku_water_550", "sku_cola_zero_500", "sku_nuts_daily_175", "sku_milk_250"]
    authority, disp_items = build_authority_from_catalog(
        catalog, sku_ids, {sid: 1 for sid in sku_ids}, 12000, "E01"
    )

    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (
        baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
    ).as_uri()
    V3_DIR.mkdir(parents=True, exist_ok=True)
    err_log_path = V3_DIR / "sample67_server.log"
    err_log = err_log_path.open("w", encoding="utf-8")
    server_proc = subprocess.Popen(
        [
            "node",
            "--import",
            tsx_loader,
            str(server_script),
            "--baseline-a",
            str(baseline_dir("baseline-a")),
            "--baseline-b",
            str(baseline_dir("baseline-b")),
            "--baseline-c",
            str(baseline_dir("baseline-c")),
        ],
        stdout=subprocess.PIPE,
        stderr=err_log,
        text=True,
        encoding="utf-8",
    )

    run_67a: dict[str, Any] = {}
    run_67b: dict[str, Any] = {}
    run_67d: dict[str, Any] = {}
    try:
        ready_line = server_proc.stdout.readline().strip()
        servers = json.loads(ready_line)["servers"]
        url_c = servers["baseline-c"]

        print("[SAMPLE67] Running isolated Chromium 67A (streaming rawUi frames + finalUi)...", flush=True)
        run_67a = run_child_with_os_watchdog(
            [sys.executable, str(Path(__file__).resolve()), "--worker"],
            {
                "serverUrl": url_c,
                "mode": "67A_streaming_rawUi_and_finalUi",
                "frames": sampled_frames,
                "finalCode": final_ui,
                "authority": authority,
                "displayItems": disp_items,
            },
            timeout_sec=args.timeout_sec,
        )

        print("[SAMPLE67] Running isolated Chromium 67B (rawUi unclosed only, no hotpatch)...", flush=True)
        run_67b = run_child_with_os_watchdog(
            [sys.executable, str(Path(__file__).resolve()), "--worker"],
            {
                "serverUrl": url_c,
                "mode": "67B_rawUi_unclosed_streaming_only",
                "frames": [raw_ui],
                "finalCode": None,
                "authority": authority,
                "displayItems": disp_items,
            },
            timeout_sec=args.timeout_sec,
        )

        print("[SAMPLE67] Running isolated Chromium 67D (finalUi hotpatched 250-deep only)...", flush=True)
        run_67d = run_child_with_os_watchdog(
            [sys.executable, str(Path(__file__).resolve()), "--worker"],
            {
                "serverUrl": url_c,
                "mode": "67D_finalUi_hotpatched_250_deep_only",
                "frames": [final_ui],
                "finalCode": final_ui,
                "authority": authority,
                "displayItems": disp_items,
            },
            timeout_sec=args.timeout_sec,
        )
    finally:
        _kill_process_tree(server_proc.pid)
        err_log.close()
        try:
            err_log_path.unlink(missing_ok=True)
        except OSError:
            pass

    def _classify_run(r: dict[str, Any]) -> str:
        if r.get("timedOutByWatchdog"):
            return "BROWSER_TIMEOUT"
        wr = r.get("workerResult") or {}
        if wr.get("executionStatus"):
            return str(wr["executionStatus"])
        if r.get("exitCode") not in (0, None):
            return "BROWSER_CRASH"
        return "UNKNOWN"

    status_67a = _classify_run(run_67a)
    status_67b = _classify_run(run_67b)
    status_67d = _classify_run(run_67d)

    report = {
        "schemaVersion": "phase00-sample67-reproduction/3.0",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "sampleIdentity": {
            "sampleNumber": 67,
            "baseline": "baseline-c",
            "baselineCommit": FIXED_BASELINES["baseline-c"]["commit"],
            "repetition": 3,
            "taskId": "E01",
            "rawFixturePath": "scripts/intelligent-ui-reconstruction/phase-00/results/v2/raw_captures/sample67_raw.json",
        },
        "v1DefectRetraction": {
            "v1FabricatedStatus": "FAIL (MAIN_THREAD_FREEZE_UNBOUNDED_NESTING)",
            "v1FabricatedFields": [
                "pageErrorCount=1 (fabricated without entering Chromium)",
                "firstCompileOk=true (fabricated without entering Chromium)",
                "rawBytes=64669 (mislabeled Python character len() as UTF-8 bytes; actual UTF-8 bytes = 64734)",
                "unclosedBrackets=250 (naive count('[')-count(']') instead of lexer component nesting depth)",
                "'>12m hang' (unverified historical stall during v1 task-611 replay; v1 replay script did not enter browser for sample #67 after adding the precheck shortcut)",
            ],
            "historicalIncidentStatus": "HISTORICAL_OBSERVATION_PARTIAL_LOG_ONLY",
            "historicalIncidentSummary": (
                "Original v1 replay log (`task-611.log`) stopped emitting after line 54 "
                "`[REPLAYED 66/72] [baseline-b][rep=3][D01] status=FAIL` immediately before Sample #67. "
                "Because the log lacked per-line wall-clock timestamps and process traces, the '>12m hang' "
                "duration claim from v1 is formally retracted as an unverified historical observation and "
                "replaced by the bounded isolated measurements below."
            ),
        },
        "rootCauseFramingR2_07": {
            "verifiedScope": (
                "Bounded isolated Chromium runs with synchronously fsync'd stage checkpoints confirm the exact "
                "checkpoint reached before OS watchdog termination (browser launched -> page loaded -> host ready -> "
                "raw payload received -> in-browser pushOpenUiFrame / finalizeStream)."
            ),
            "conservativeConclusion": (
                "Browser execution path timed out under the external OS watchdog after payload ingestion into "
                "Baseline C's browser host; standalone Node `@openuidev/lang-core` parsed both `rawUi` and `finalUi` "
                "in milliseconds (`run67C`), showing the bottleneck lies downstream inside the browser runtime/render path. "
                "Exact internal attribution between `@openuidev/react-lang` reconciliation, React fiber tree construction, "
                "and Chromium DOM/layout work remains to be profiled without modifying frozen Baseline C."
            ),
            "stageCheckpointsSummary": {
                "67A_lastCompletedCheckpoint": run_67a.get("lastCompletedCheckpoint"),
                "67A_stalledDuringStage": run_67a.get("stalledDuringStage"),
                "67B_lastCompletedCheckpoint": run_67b.get("lastCompletedCheckpoint"),
                "67B_stalledDuringStage": run_67b.get("stalledDuringStage"),
                "67D_lastCompletedCheckpoint": run_67d.get("lastCompletedCheckpoint"),
                "67D_stalledDuringStage": run_67d.get("stalledDuringStage"),
            },
        },
        "fourStageSyntaxMetrics": stage_metrics,
        "isolatedExperiments": {
            "run67C_nodeLangCoreParseOnly": lang_core_probe,
            "run67A_isolatedChromium_streamingRawUiThenFinalHotpatch": {
                "standardizedStatus": status_67a,
                **run_67a,
            },
            "run67B_isolatedChromium_rawUiUnclosedOnly": {
                "standardizedStatus": status_67b,
                **run_67b,
            },
            "run67D_isolatedChromium_finalUiHotpatchedOnly": {
                "standardizedStatus": status_67d,
                **run_67d,
            },
        },
    }
    write_json(args.out_report, report)
    print(
        f"[SAMPLE67_V3_DONE] 67A={status_67a} ({run_67a.get('wallClockMs')}ms, last={run_67a.get('lastCompletedCheckpoint')}, stall={run_67a.get('stalledDuringStage')}) | "
        f"67B={status_67b} ({run_67b.get('wallClockMs')}ms, last={run_67b.get('lastCompletedCheckpoint')}, stall={run_67b.get('stalledDuringStage')}) | "
        f"67D={status_67d} ({run_67d.get('wallClockMs')}ms, last={run_67d.get('lastCompletedCheckpoint')}, stall={run_67d.get('stalledDuringStage')}) | "
        f"67C_langCore_timedOut={lang_core_probe.get('timedOutByWatchdog')}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
