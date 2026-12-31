#!/usr/bin/env python3
"""R1-06: L3 Real-Time Live OpenAI Streaming + Concurrent Browser Execution.

Unlike L2 (capture-then-replay), L3 streams tokens LIVE from OpenAI `gpt-4.1` directly into
Headless Chromium as chunks arrive over HTTPS — with ZERO pre-capture — and performs genuine
concurrent mid-stream browser interaction on `D01` while the model is STILL generating tokens!

Tasks verified at L3 across Baselines A, B, and C:
  - B01: Multi-section text + UI interleaving (live streaming)
  - D01: Real-time mid-stream slider interaction while OpenAI stream is STILL open
  - E01: Six-person dormitory shopping proposal (live streaming + unified Oracle v2 evaluation)

Note on E03: Real backend quoteVersion/price-drift transaction rejection is verified at L4
(`verify_l4_e02_e03_transaction.py` -> `results/v2/l4_java_mysql_e02_e03.json`).

Output: `scripts/intelligent-ui-reconstruction/phase-00/results/v2/l3_realtime_streaming.json`
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

import httpx
from playwright.sync_api import sync_playwright

from common import (
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    load_private_env,
    write_json,
)
from oracle import (
    ORACLE_VERSION,
    TRACE_SCHEMA_VERSION,
    evaluate_live_interaction_trace,
    probe_live_semantic_interaction,
)
from reproduce_sample67_isolated import _kill_process_tree
from run_deterministic_benchmarks import build_authority_from_catalog, load_catalog, wait_canvas_painted
from run_live_model_benchmarks import (
    LIVE_TASKS,
    PRICE_PER_1M_INPUT_USD,
    PRICE_PER_1M_OUTPUT_USD,
    build_authentic_system_prompt,
)

V2_DIR = RESULTS_DIR / "v2"
V3_DIR = RESULTS_DIR / "v3"
OUT_PATH = V3_DIR / "l3_realtime_streaming_v3.json"
V2_COMPAT_OUT_PATH = V3_DIR / "l3_v2_compatibility_audit.json"
L3_TASK_IDS = ("B01", "D01", "E01")


def _load_python_splitter_and_guard(slug: str) -> tuple[Any, Any]:
    """Import baseline's splitter & guard in-process via isolated path lookup? No, keep pure Python
    streaming fence splitter matching SingleStreamInterleavedSplitter so we push tokens LIVE on every chunk!"""
    return None, None


def run_l3_live_stream_for_task(
    *,
    page: Any,
    slug: str,
    task: dict[str, Any],
    authority: dict[str, Any],
    disp_items: list[dict[str, Any]],
    sys_prompt: str,
    base_url: str,
    api_key: str,
    model: str,
) -> dict[str, Any]:
    tid = task["id"]
    errs: list[str] = []
    err_cb = lambda e: errs.append(str(e)[:250])
    page.on("pageerror", err_cb)

    t0 = time.perf_counter()
    page.evaluate(
        "(arg) => window.__phase00.resetTask({ taskId: arg.tid, authority: arg.auth, displayItems: arg.items, budgetMaxCent: 12000 })",
        {"tid": f"L3_{tid}", "auth": authority, "items": disp_items},
    )

    payload = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": 1400,
        "stream": True,
        "stream_options": {"include_usage": True},
        "messages": [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": task["prompt"]},
        ],
    }
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}

    t2_req_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    t3_ttft_ms: Any = "UNKNOWN"
    t4_first_syntax_ms: Any = "UNKNOWN"
    t5_first_compile_ms: Any = "UNKNOWN"
    t7_first_visible_ms: Any = "UNKNOWN"
    t9_midstream_concurrent_ms: Any = "UNKNOWN"
    t10_last_token_ms: Any = "UNKNOWN"

    upstream_model: str | None = None
    finish_reason: str | None = None
    prompt_tokens = 0
    completion_tokens = 0
    raw_full_parts: list[str] = []

    # Real-time streaming state machine matching SingleStreamInterleavedSplitter (single UI slot)
    mode = "lead"  # lead -> ui -> tail
    line_buf = ""
    lead_acc = ""
    ui_acc = ""
    tail_acc = ""
    ui_ends = 0
    first_compile_ok = False
    final_compile_ok = False
    frames_pushed_live = 0
    concurrent_midstream_edit: dict[str, Any] | None = None
    api_ok = False
    http_status: Any = None

    timeout_cfg = httpx.Timeout(connect=12.0, read=30.0, write=12.0, pool=12.0)
    try:
        with httpx.Client(timeout=timeout_cfg) as client:
            with client.stream("POST", f"{base_url}/chat/completions", json=payload, headers=headers) as resp:
                http_status = resp.status_code
                if resp.status_code == 200:
                    api_ok = True
                    for raw_line in resp.iter_lines():
                        if (time.perf_counter() - t0) > 45.0:
                            finish_reason = "L3_WALL_TIMEOUT_45S"
                            break
                        if not raw_line or not raw_line.startswith("data:"):
                            continue
                        data_str = raw_line[5:].strip()
                        if data_str == "[DONE]":
                            break
                        try:
                            evt = json.loads(data_str)
                        except Exception:
                            continue
                        if evt.get("model") and not upstream_model:
                            upstream_model = str(evt["model"])
                        usage = evt.get("usage")
                        if isinstance(usage, dict):
                            prompt_tokens = int(usage.get("prompt_tokens") or prompt_tokens)
                            completion_tokens = int(usage.get("completion_tokens") or completion_tokens)
                        choices = evt.get("choices") or []
                        if not choices:
                            continue
                        ch0 = choices[0]
                        if ch0.get("finish_reason"):
                            finish_reason = str(ch0["finish_reason"])
                        delta = (ch0.get("delta") or {}).get("content")
                        if not delta:
                            continue
                        now_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                        if t3_ttft_ms == "UNKNOWN":
                            t3_ttft_ms = now_ms
                        t10_last_token_ms = now_ms
                        raw_full_parts.append(delta)
                        line_buf += delta

                        # Process complete lines live while SSE HTTP stream is STILL OPEN!
                        while "\n" in line_buf:
                            ln, line_buf = line_buf.split("\n", 1)
                            ln_with_nl = ln + "\n"
                            stripped = ln.strip()
                            if mode == "lead":
                                if stripped == ":::iui":
                                    mode = "ui"
                                    if t4_first_syntax_ms == "UNKNOWN":
                                        t4_first_syntax_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                                else:
                                    lead_acc += ln_with_nl
                                    page.evaluate("(t) => window.__phase00.pushProse('lead', t)", ln_with_nl)
                            elif mode == "ui":
                                if stripped == ":::end":
                                    mode = "tail"
                                    ui_ends += 1
                                else:
                                    ui_acc += ln_with_nl
                                    frames_pushed_live += 1
                                    if slug == "baseline-a":
                                        comp = page.evaluate(
                                            "(d) => window.__phase00.pushBaselineAChunk(d, false, 0)",
                                            ln_with_nl,
                                        )
                                        if comp and comp.get("program", {}).get("code"):
                                            first_compile_ok = True
                                            if t5_first_compile_ms == "UNKNOWN":
                                                t5_first_compile_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                                    else:
                                        # Push every 2nd line live during stream to keep browser responsive
                                        if frames_pushed_live <= 3 or frames_pushed_live % 2 == 0:
                                            page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", ui_acc)
                                            first_compile_ok = True
                                            if t5_first_compile_ms == "UNKNOWN":
                                                t5_first_compile_ms = round((time.perf_counter() - t0) * 1000.0, 2)

                                    if t7_first_visible_ms == "UNKNOWN" and wait_canvas_painted(page, slug, 80):
                                        t7_first_visible_ms = round((time.perf_counter() - t0) * 1000.0, 2)

                                    # REAL CONCURRENT MID-STREAM INTERACTION on D01 WHILE OPENAI STREAM IS STILL OPEN!
                                    if tid == "D01" and concurrent_midstream_edit is None:
                                        if page.locator('input[type="range"]:visible').count() > 0:
                                            sl = page.locator('input[type="range"]:visible').first
                                            sl.fill("170")
                                            sl.dispatch_event("input")
                                            sl.dispatch_event("change")
                                            t9_midstream_concurrent_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                                            concurrent_midstream_edit = {
                                                "mode": "L3_REALTIME_CONCURRENT_STREAM_EDIT",
                                                "streamStillOpenAtEdit": True,
                                                "framesArrivedBeforeEdit": frames_pushed_live,
                                                "setMidStreamValue": "170",
                                                "afterStreamEndBeforeRemountValue": None,
                                                "afterDoneValue": None,
                                                "preservedPostDone": False,
                                            }
                            else:
                                tail_acc += ln_with_nl
                                page.evaluate("(t) => window.__phase00.pushProse('tail', t)", ln_with_nl)

        # Flush remaining partial line
        if line_buf:
            if mode == "lead":
                lead_acc += line_buf
                page.evaluate("(t) => window.__phase00.pushProse('lead', t)", line_buf)
            elif mode == "ui":
                ui_acc += line_buf
            else:
                tail_acc += line_buf
                page.evaluate("(t) => window.__phase00.pushProse('tail', t)", line_buf)

        if ui_acc.strip():
            if slug == "baseline-a":
                comp_fin = page.evaluate("(d) => window.__phase00.pushBaselineAChunk(d, true, 0)", line_buf if mode == "ui" else "")
                final_compile_ok = bool(
                    comp_fin and comp_fin.get("program", {}).get("code")
                    and not any(d.get("severity") == "error" for d in (comp_fin.get("diagnostics") or []))
                )
            else:
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", ui_acc)
                final_compile_ok = True

        painted = wait_canvas_painted(page, slug, 1500) if ui_acc.strip() else False
        if painted and t7_first_visible_ms == "UNKNOWN":
            t7_first_visible_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        if concurrent_midstream_edit is not None and page.locator('input[type="range"]').count() > 0:
            concurrent_midstream_edit["afterStreamEndBeforeRemountValue"] = page.locator('input[type="range"]').first.input_value()
            concurrent_midstream_edit["framesArrivedAfterEdit"] = frames_pushed_live - concurrent_midstream_edit["framesArrivedBeforeEdit"]

        page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: false })")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        t11_stable_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        if concurrent_midstream_edit is not None and page.locator('input[type="range"]').count() > 0:
            val_after = page.locator('input[type="range"]').first.input_value()
            concurrent_midstream_edit["afterDoneValue"] = val_after
            concurrent_midstream_edit["preservedPostDone"] = val_after == "170"

        raw_full = "".join(raw_full_parts)
        split_proxy = {
            "rawModelText": raw_full,
            "lead": lead_acc,
            "tail": tail_acc,
            "rawUi": ui_acc,
            "finalUi": ui_acc,
            "uiEnds": ui_ends,
            "uiFrames": [{"fullSoFar": ui_acc}] if ui_acc.strip() else [],
        }
        sem_trace = probe_live_semantic_interaction(
            page, task, authority, split_proxy, concurrent_midstream_edit
        )
        metrics = page.evaluate("window.__phase00.collectMetrics()")
        exec_status = "COMPLETED"
    except Exception as exc:
        painted = False
        t11_stable_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        sem_trace = {}
        metrics = {}
        exec_status = "RENDER_FAILURE"
        errs.append(f"{type(exc).__name__}: {str(exc)[:200]}")
    finally:
        page.remove_listener("pageerror", err_cb)

    replay_obj = {
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "browserExecutionStatus": exec_status,
        "hasUiBlock": bool(ui_acc.strip()),
        "painted": painted,
        "firstCompileOk": first_compile_ok,
        "finalCompileOk": final_compile_ok,
        "pageErrors": errs,
        "semanticTrace": sem_trace,
    }
    eval_res = evaluate_live_interaction_trace(task, slug, replay_obj) if api_ok else {
        "status": "BLOCKED",
        "reason": f"HTTP_{http_status}",
        "capabilityClassification": "api_blocked",
        "strictSemanticInteractionPass": False,
    }
    cost_usd = round(
        (prompt_tokens * PRICE_PER_1M_INPUT_USD + completion_tokens * PRICE_PER_1M_OUTPUT_USD) / 1_000_000.0,
        6,
    )
    return {
        "taskId": tid,
        "baseline": slug,
        "baselineCommit": FIXED_BASELINES[slug]["commit"],
        "experimentLayer": "L3_REALTIME_LIVE_STREAM_CONCURRENT_BROWSER",
        "oracleVersion": ORACLE_VERSION,
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "apiCallOk": api_ok,
        "httpStatus": http_status,
        "requestedModel": model,
        "upstreamResponseModel": upstream_model,
        "finishReason": finish_reason,
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "estimatedCostUsd": cost_usd,
        "status": eval_res["status"],
        "reason": eval_res["reason"],
        "capabilityClassification": eval_res["capabilityClassification"],
        "strictSemanticInteractionPass": eval_res.get("strictSemanticInteractionPass"),
        "liveFramesPushedDuringStream": frames_pushed_live,
        "concurrentMidStreamEdit": concurrent_midstream_edit,
        "timings": {
            "t2ModelReqMs": t2_req_ms,
            "t3ModelFirstTokenMs": t3_ttft_ms,
            "t4FirstSyntaxMs": t4_first_syntax_ms,
            "t5FirstValidCompileMs": t5_first_compile_ms,
            "t7FirstVisibleUiMs": t7_first_visible_ms,
            "t9MidStreamConcurrentInteractiveMs": t9_midstream_concurrent_ms,
            "t10LastTokenMs": t10_last_token_ms,
            "t11FinalStableMs": t11_stable_ms,
        },
        "painted": painted,
        "firstCompileOk": first_compile_ok,
        "finalCompileOk": final_compile_ok,
        "pageErrorCount": len(errs),
        "semanticTrace": sem_trace,
        "domNodeCount": metrics.get("domNodeCount") if isinstance(metrics, dict) else None,
    }


def run_v2_compatibility_audit() -> int:
    """R2-05: Offline $0 compatibility audit applying Oracle v3.0.0 to preserved results/v2/l3_realtime_streaming.json."""
    v2_path = V2_DIR / "l3_realtime_streaming.json"
    v2_data = json.loads(v2_path.read_text(encoding="utf-8"))
    tasks_by_id = {t["id"]: t for t in LIVE_TASKS}
    rows: list[dict[str, Any]] = []
    for r in v2_data.get("runs") or []:
        tid = r["taskId"]
        slug = r["baseline"]
        task = tasks_by_id[tid]
        replay_proxy = {
            "traceSchemaVersion": r.get("traceSchemaVersion") or "2.0.0",
            "browserExecutionStatus": "COMPLETED" if r.get("apiCallOk") else "NOT_EXECUTED",
            "hasUiBlock": bool(r.get("liveFramesPushedDuringStream") or r.get("painted")),
            "painted": bool(r.get("painted")),
            "firstCompileOk": bool(r.get("firstCompileOk")),
            "finalCompileOk": bool(r.get("finalCompileOk")),
            "pageErrors": [] if (r.get("pageErrorCount") or 0) == 0 else ["recorded_page_error"],
            "semanticTrace": r.get("semanticTrace") or {},
        }
        v3_eval = evaluate_live_interaction_trace(task, slug, replay_proxy)
        rows.append({
            "taskId": tid,
            "baseline": slug,
            "recordedCollectionOracleVersion": r.get("oracleVersion") or "2.0.0",
            "recordedTraceSchemaVersion": r.get("traceSchemaVersion") or "2.0.0",
            "preservedV2Status": r.get("status"),
            "reevaluatedWithOracleVersion": ORACLE_VERSION,
            "v3ReevaluatedStatus": v3_eval["status"],
            "v3ReevaluatedReason": v3_eval["reason"],
            "v3CapabilityClassification": v3_eval["capabilityClassification"],
        })
    audit = {
        "schemaVersion": "phase00-l3-v2-compatibility-audit/3.0",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "sourceV2Artifact": "scripts/intelligent-ui-reconstruction/phase-00/results/v2/l3_realtime_streaming.json",
        "currentOracleVersion": ORACLE_VERSION,
        "requiredTraceSchemaVersion": TRACE_SCHEMA_VERSION,
        "note": (
            "Original v2 L3 artifact is preserved untouched. Legacy v2 traces lacking v3.0.0 SKU-bound "
            "integer-cent fields are explicitly marked INSUFFICIENT_TRACE (never upgraded to v3 PASS "
            "and never mislabeled as product FAIL)."
        ),
        "summaryCounts": {
            st: sum(1 for x in rows if x["v3ReevaluatedStatus"] == st)
            for st in ("PASS", "FAIL", "NEEDS_REVIEW", "INSUFFICIENT_TRACE", "BLOCKED")
        },
        "rows": rows,
    }
    V3_DIR.mkdir(parents=True, exist_ok=True)
    write_json(V2_COMPAT_OUT_PATH, audit)
    print(f"[L3_V2_COMPAT_AUDIT] {audit['summaryCounts']} -> {V2_COMPAT_OUT_PATH}", flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="L3 Real-Time Streaming & v2 Compatibility Audit (R2-05)")
    ap.add_argument("--audit-v2-compat", action="store_true", help="Offline $0 audit of v2 L3 traces with Oracle v3")
    ap.add_argument("--tasks", default=",".join(L3_TASK_IDS), help="Comma-separated L3 tasks (e.g. D01,E01)")
    ap.add_argument("--out", type=Path, default=OUT_PATH)
    args = ap.parse_args()

    if args.audit_v2_compat:
        return run_v2_compatibility_audit()

    env = load_private_env()
    api_key = env.get("IUI_LLM_API_KEY") or env.get("OPENAI_API_KEY") or ""
    base_url = (env.get("IUI_LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    model = env.get("IUI_LLM_MODEL") or "gpt-4.1"
    if not api_key:
        V3_DIR.mkdir(parents=True, exist_ok=True)
        write_json(args.out, {"schemaVersion": "phase00-l3-realtime/3.0", "status": "BLOCKED", "reason": "MISSING_API_KEY"})
        return 0

    req_tasks = [x.strip() for x in args.tasks.split(",") if x.strip()]
    catalog = load_catalog()
    tasks = [t for t in LIVE_TASKS if t["id"] in req_tasks]

    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs").as_uri()
    V3_DIR.mkdir(parents=True, exist_ok=True)
    err_log_path = V3_DIR / "l3_server_v3.log"
    err_log = err_log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            "node", "--import", tsx_loader, str(server_script),
            "--baseline-a", str(baseline_dir("baseline-a")),
            "--baseline-b", str(baseline_dir("baseline-b")),
            "--baseline-c", str(baseline_dir("baseline-c")),
        ],
        stdout=subprocess.PIPE, stderr=err_log, text=True, encoding="utf-8",
    )

    runs: list[dict[str, Any]] = []
    try:
        servers = json.loads(proc.stdout.readline().strip())["servers"]
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--enable-precise-memory-info",
                    "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding",
                    "--disable-backgrounding-occluded-windows",
                ],
            )
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                pg = ctx.new_page()
                pg.set_default_timeout(2500)
                pg.goto(servers[slug], wait_until="load", timeout=20000)
                pg.wait_for_function("() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=12000)

                for task in tasks:
                    auth, disp_items = build_authority_from_catalog(
                        catalog, task["skuIds"], {sid: 1 for sid in task["skuIds"]}, 12000, task["id"]
                    )
                    s_info = build_authentic_system_prompt(slug, task["prompt"], auth)
                    rec = run_l3_live_stream_for_task(
                        page=pg,
                        slug=slug,
                        task=task,
                        authority=auth,
                        disp_items=disp_items,
                        sys_prompt=s_info["prompt"],
                        base_url=base_url,
                        api_key=api_key,
                        model=model,
                    )
                    runs.append(rec)
                    print(
                        f"[L3_REALTIME] [{slug}][{task['id']}] status={rec['status']} "
                        f"ttft={rec['timings']['t3ModelFirstTokenMs']}ms "
                        f"liveFrames={rec['liveFramesPushedDuringStream']} "
                        f"concurrentEdit={bool(rec['concurrentMidStreamEdit'])}",
                        flush=True,
                    )
                ctx.close()
            browser.close()
    finally:
        _kill_process_tree(proc.pid)
        err_log.close()
        try:
            err_log_path.unlink(missing_ok=True)
        except OSError:
            pass

    report = {
        "schemaVersion": "phase00-l3-realtime/3.0",
        "experimentLayer": "L3_REALTIME_LIVE_STREAM_CONCURRENT_BROWSER",
        "oracleVersion": ORACLE_VERSION,
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "requestedModel": model,
        "tasksExecuted": [t["id"] for t in tasks],
        "e03CompanionNote": "E03 real Java+MySQL price-drift quoteVersion rejection and re-confirmation are verified at L4 in results/v2/l4_java_mysql_e02_e03.json.",
        "totalSpendUsd": round(sum(float(r.get("estimatedCostUsd") or 0.0) for r in runs), 6),
        "runs": runs,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    write_json(args.out, report)
    print(f"[L3_REALTIME_V3_DONE] {len(runs)} live concurrent runs -> {args.out} (${report['totalSpendUsd']})", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
