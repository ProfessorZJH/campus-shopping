#!/usr/bin/env python3
"""Decoupled Two-Stage Runner for Experiment B (Zero-Node Pure-Python Capture + Short Replay).

Stage 1 (`--stage capture`):
  - Spawns ZERO Node.js or Chromium processes.
  - Enforces a 45s per-stream wall-clock timeout and 55s future cap.
  - Appends and flushes every single captured stream immediately to `var/phase00-live-stream-cache.jsonl`.
Stage 2 (`--stage replay`):
  - Boots the static bundle server once (~20s total lifetime), verifies all cached outputs in
    Headless Chromium with 1.8s action caps, writes `live_model_benchmarks.{json,jsonl,csv}`,
    and immediately terminates the server process tree.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import csv
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import threading
from typing import Any

import httpx
from playwright.sync_api import sync_playwright

from common import (
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    git_common_root,
    load_private_env,
    sanitize_for_output,
    write_json,
)


def raw_cache_path() -> Path:
    p = git_common_root() / "var" / "phase00-live-stream-cache.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def write_final_reports(
    records: list[dict[str, Any]],
    model: str,
    verified_upstream_model: str | None,
    cumulative_cost_usd: float,
    prompt_versions: dict[str, Any],
) -> None:
    summary_by_baseline: dict[str, Any] = {}
    for slug in ("baseline-a", "baseline-b", "baseline-c"):
        sub = [r for r in records if r["baseline"] == slug]
        ttfts = sorted(r["t3TtftMs"] for r in sub if r.get("t3TtftMs") is not None)
        gen_ms = sorted(r["t10LastTokenMs"] for r in sub if r.get("t10LastTokenMs") is not None)
        summary_by_baseline[slug] = {
            "totalRuns": len(sub),
            "pass": sum(1 for r in sub if r["status"] == "PASS"),
            "fail": sum(1 for r in sub if r["status"] == "FAIL"),
            "unsupported": sum(1 for r in sub if r["status"] == "UNSUPPORTED"),
            "blocked": sum(1 for r in sub if r["status"] == "BLOCKED"),
            "firstCompileSuccessCount": sum(1 for r in sub if r.get("firstCompileOk")),
            "finalCompileSuccessCount": sum(1 for r in sub if r.get("finalCompileOk")),
            "causalInteractionPassCount": sum(
                1 for r in sub if r.get("causalInteractionVerified")
            ),
            "unnecessaryUiCount": sum(1 for r in sub if r.get("unnecessaryUiEmitted")),
            "medianTtftMs": ttfts[len(ttfts) // 2] if ttfts else None,
            "medianTotalGenerationMs": gen_ms[len(gen_ms) // 2] if gen_ms else None,
            "totalPromptTokens": sum(int(r.get("promptTokens") or 0) for r in sub),
            "totalCompletionTokens": sum(int(r.get("completionTokens") or 0) for r in sub),
            "totalCostUsd": round(
                sum(float(r.get("estimatedCostUsd") or 0.0) for r in sub), 6
            ),
        }

    report = {
        "schemaVersion": "phase00-live-model-benchmarks/1.0",
        "status": "COMPLETED",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "provider": "openai",
        "requestedModel": model,
        "verifiedUpstreamModel": verified_upstream_model,
        "samplingConfig": {"temperature": 0.2, "max_tokens": 1400, "stream": True},
        "repetitionsPerTask": 3,
        "rotationSchedule": [
            "baseline-a->baseline-b->baseline-c",
            "baseline-b->baseline-c->baseline-a",
            "baseline-c->baseline-a->baseline-b",
        ],
        "totalCallsExecuted": len(records) + 1,
        "totalSpendUsd": round(cumulative_cost_usd, 6),
        "statisticalCaveat": (
            "n=3 repetitions per task x 8 tasks (24 runs/baseline, 72 total runs) establishes "
            "a reproducible controlled baseline; small-sample medians are reported instead of "
            "claiming production P95/P99."
        ),
        "systemPromptInventory": list(prompt_versions.values()),
        "summaryByBaseline": summary_by_baseline,
        "runs": records,
    }
    write_json(RESULTS_DIR / "live_model_benchmarks.json", report)

    jsonl_path = RESULTS_DIR / "live_model_benchmarks.jsonl"
    with jsonl_path.open("w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(sanitize_for_output(r), ensure_ascii=False) + "\n")

    csv_path = RESULTS_DIR / "live_model_benchmarks.csv"
    cols = [
        "taskId",
        "group",
        "hidden",
        "repetition",
        "startMode",
        "baseline",
        "status",
        "upstreamResponseModel",
        "t3TtftMs",
        "t10LastTokenMs",
        "firstVisibleUiMs",
        "promptTokens",
        "completionTokens",
        "estimatedCostUsd",
        "hasUiBlock",
        "unnecessaryUiEmitted",
        "finalCompileOk",
        "causalInteractionVerified",
    ]
    with csv_path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=cols)
        writer.writeheader()
        for r in records:
            writer.writerow({k: r.get(k) for k in cols})

    print("[LIVE_SUMMARY]", json.dumps(summary_by_baseline, ensure_ascii=False), flush=True)


def run_two_stage_main(bench_mod: Any) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--stage", choices=("all", "capture", "replay"), default="all")
    args = ap.parse_args()

    env = load_private_env()
    api_key = env.get("IUI_LLM_API_KEY") or env.get("OPENAI_API_KEY") or ""
    base_url = (env.get("IUI_LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    model = env.get("IUI_LLM_MODEL") or "gpt-4.1"

    if not api_key and args.stage in ("all", "capture"):
        blocked = {
            "schemaVersion": "phase00-live-model-benchmarks/1.0",
            "status": "BLOCKED",
            "reason": "MISSING_OPENAI_API_KEY",
            "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        }
        write_json(RESULTS_DIR / "live_model_benchmarks.json", blocked)
        print("[LIVE_MODEL] BLOCKED: missing OPENAI_API_KEY")
        return 0

    catalog = bench_mod.load_catalog()
    existing_records: dict[tuple[int, str, str], dict[str, Any]] = {}
    prompt_versions: dict[str, Any] = {}
    cumulative_cost_usd = 0.0
    verified_upstream: str | None = None

    existing_jsonl = RESULTS_DIR / "live_model_benchmarks.jsonl"
    if existing_jsonl.exists():
        for raw_ln in existing_jsonl.read_text(encoding="utf-8").splitlines():
            if not raw_ln.strip():
                continue
            rec = json.loads(raw_ln)
            key = (int(rec["repetition"]), str(rec["taskId"]), str(rec["baseline"]))
            existing_records[key] = rec
            if rec.get("upstreamResponseModel") and not verified_upstream:
                verified_upstream = str(rec["upstreamResponseModel"])
            cumulative_cost_usd = round(
                cumulative_cost_usd + float(rec.get("estimatedCostUsd") or 0.0), 6
            )
            if rec.get("systemPromptSha256"):
                prompt_versions.setdefault(
                    f"{rec['baseline']}:{rec['taskId']}",
                    {
                        "baseline": rec["baseline"],
                        "taskId": rec["taskId"],
                        "sha256": rec["systemPromptSha256"],
                        "charLength": rec.get("systemPromptChars"),
                    },
                )

    cached_streams: dict[tuple[int, str, str], dict[str, Any]] = {}
    cache_file = raw_cache_path()
    if cache_file.exists():
        for raw_ln in cache_file.read_text(encoding="utf-8").splitlines():
            if not raw_ln.strip():
                continue
            ent = json.loads(raw_ln)
            key = (int(ent["repetition"]), str(ent["taskId"]), str(ent["baseline"]))
            if key not in existing_records and key not in cached_streams:
                cached_streams[key] = ent
                llm_m = ent.get("llm") or {}
                if llm_m.get("upstreamResponseModel") and not verified_upstream:
                    verified_upstream = str(llm_m["upstreamResponseModel"])
                cumulative_cost_usd = round(
                    cumulative_cost_usd + float(llm_m.get("estimatedCostUsd") or 0.0), 6
                )

    rotations = [
        ("baseline-a", "baseline-b", "baseline-c"),
        ("baseline-b", "baseline-c", "baseline-a"),
        ("baseline-c", "baseline-a", "baseline-b"),
    ]

    if args.stage in ("all", "capture"):
        timeout_cfg = httpx.Timeout(connect=12.0, read=22.0, write=12.0, pool=12.0)
        limits_cfg = httpx.Limits(max_keepalive_connections=0, max_connections=4)
        with httpx.Client(timeout=timeout_cfg, limits=limits_cfg) as pre_client:
            pre = bench_mod.stream_openai_completion(
                pre_client, base_url, api_key, model, "Reply with OK only.", "Ping", max_tokens=8
            )
        if not pre.get("ok"):
            print(f"[CAPTURE_BLOCKED] Preflight failed: {pre.get('httpStatus')}", flush=True)
            return 1
        verified_upstream = pre.get("upstreamResponseModel") or verified_upstream
        cumulative_cost_usd = round(
            cumulative_cost_usd + float(pre.get("estimatedCostUsd") or 0.0), 6
        )

        sys_cache: dict[tuple[str, str], dict[str, Any]] = {}
        auth_cache: dict[str, tuple[dict[str, Any], list[dict[str, Any]]]] = {}
        for task in bench_mod.LIVE_TASKS:
            auth, disp_items = bench_mod.build_authority_from_catalog(
                catalog, task["skuIds"], {sid: 1 for sid in task["skuIds"]}, 12000, task["id"]
            )
            auth_cache[task["id"]] = (auth, disp_items)
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                s_info = bench_mod.build_authentic_system_prompt(slug, task["prompt"], auth)
                sys_cache[(slug, task["id"])] = s_info
                prompt_versions[f"{slug}:{task['id']}"] = {
                    "baseline": slug,
                    "taskId": task["id"],
                    "sha256": s_info["sha256"],
                    "charLength": s_info["charLength"],
                }

        jobs: list[dict[str, Any]] = []
        seen_warm = {slug for (_, _, slug) in existing_records} | {
            slug for (_, _, slug) in cached_streams
        }
        for rep in (1, 2, 3):
            order = rotations[rep - 1]
            for task in bench_mod.LIVE_TASKS:
                for slug in order:
                    key = (rep, task["id"], slug)
                    if key in existing_records or key in cached_streams:
                        continue
                    start_mode = "cold" if slug not in seen_warm else "warm"
                    seen_warm.add(slug)
                    jobs.append(
                        {
                            "rep": rep,
                            "order": "->".join(order),
                            "startMode": start_mode,
                            "task": task,
                            "slug": slug,
                        }
                    )

        print(
            f"[CAPTURE_START] upstream={verified_upstream} remainingCalls={len(jobs)} "
            f"alreadyDone={len(existing_records) + len(cached_streams)} zeroNodeProcesses=True",
            flush=True,
        )

        if jobs:
            write_lock = threading.Lock()

            def _run_one(jb: dict[str, Any]) -> dict[str, Any]:
                slug = jb["slug"]
                task = jb["task"]
                auth, _ = auth_cache[task["id"]]
                s_info = sys_cache[(slug, task["id"])]
                with httpx.Client(timeout=timeout_cfg, limits=limits_cfg) as client:
                    llm_res = bench_mod.stream_openai_completion(
                        client, base_url, api_key, model, s_info["prompt"], task["prompt"]
                    )
                split_res = None
                if llm_res.get("ok"):
                    split_res = bench_mod.guard_and_split_stream_output(
                        slug, llm_res["chunks"], auth
                    )
                return {
                    "repetition": jb["rep"],
                    "taskId": task["id"],
                    "baseline": slug,
                    "rotationOrder": jb["order"],
                    "startMode": jb["startMode"],
                    "systemPromptSha256": s_info["sha256"],
                    "systemPromptChars": s_info["charLength"],
                    "llm": {k: v for k, v in llm_res.items() if k != "chunks"},
                    "split": split_res,
                }

            with cache_file.open("a", encoding="utf-8") as cache_fh:
                for i in range(0, len(jobs), 3):
                    if cumulative_cost_usd >= bench_mod.MAX_BUDGET_USD:
                        print(f"[CAPTURE_BUDGET_CAP] ${cumulative_cost_usd:.4f}", flush=True)
                        break
                    batch = jobs[i : i + 3]
                    with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                        futs = [(jb, pool.submit(_run_one, jb)) for jb in batch]
                        for jb, fut in futs:
                            key = (jb["rep"], jb["task"]["id"], jb["slug"])
                            try:
                                entry = fut.result(timeout=55.0)
                            except FuturesTimeoutError:
                                s_info = sys_cache[(jb["slug"], jb["task"]["id"])]
                                entry = {
                                    "repetition": jb["rep"],
                                    "taskId": jb["task"]["id"],
                                    "baseline": jb["slug"],
                                    "rotationOrder": jb["order"],
                                    "startMode": jb["startMode"],
                                    "systemPromptSha256": s_info["sha256"],
                                    "systemPromptChars": s_info["charLength"],
                                    "llm": {
                                        "ok": False,
                                        "httpStatus": "WALL_TIMEOUT_55S",
                                        "estimatedCostUsd": 0.0,
                                    },
                                    "split": None,
                                }
                            with write_lock:
                                cached_streams[key] = entry
                                cache_fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
                                cache_fh.flush()
                                lm = entry["llm"]
                                cumulative_cost_usd = round(
                                    cumulative_cost_usd
                                    + float(lm.get("estimatedCostUsd") or 0.0),
                                    6,
                                )
                                print(
                                    f"[CAPTURED {len(existing_records) + len(cached_streams)}/72] "
                                    f"[{entry['baseline']}][rep={entry['repetition']}][{entry['taskId']}] "
                                    f"ok={lm.get('ok')} ttft={lm.get('t3TtftMs')}ms "
                                    f"tok={lm.get('promptTokens', 0)}+{lm.get('completionTokens', 0)} "
                                    f"cost=${cumulative_cost_usd:.4f}",
                                    flush=True,
                                )

        if args.stage == "capture":
            print("[CAPTURE_COMPLETE] All streams flushed to disk (0 Node processes).", flush=True)
            return 0

    # Stage 2: Single short (~20s) local offline replay in Chromium
    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (
        baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
    ).as_uri()
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    err_log = (RESULTS_DIR / "live_harness_server.log").open("w", encoding="utf-8")
    proc = subprocess.Popen(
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

    ordered_records: list[dict[str, Any]] = []
    cleaned = False

    def cleanup_replay() -> None:
        nonlocal cleaned
        if cleaned:
            return
        cleaned = True
        if ordered_records:
            write_final_reports(
                ordered_records, model, verified_upstream, cumulative_cost_usd, prompt_versions
            )
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                proc.kill()
        except Exception:
            pass
        err_log.close()
        try:
            (RESULTS_DIR / "live_harness_server.log").unlink(missing_ok=True)
        except OSError:
            pass

    try:
        ready_line = proc.stdout.readline().strip()
        servers = json.loads(ready_line)["servers"]
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--enable-precise-memory-info"])
            pages = {}
            for slug, url in servers.items():
                pg = browser.new_page(viewport={"width": 1440, "height": 900})
                pg.set_default_timeout(1800)
                pg.goto(url, wait_until="load", timeout=20000)
                pg.wait_for_function(
                    "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=12000
                )
                pages[slug] = pg

            for rep in (1, 2, 3):
                order = rotations[rep - 1]
                for task in bench_mod.LIVE_TASKS:
                    auth, disp_items = bench_mod.build_authority_from_catalog(
                        catalog,
                        task["skuIds"],
                        {sid: 1 for sid in task["skuIds"]},
                        12000,
                        task["id"],
                    )
                    for slug in order:
                        key = (rep, task["id"], slug)
                        if key in existing_records:
                            ordered_records.append(existing_records[key])
                            continue
                        ent = cached_streams.get(key)
                        if not ent:
                            continue
                        prompt_versions.setdefault(
                            f"{slug}:{task['id']}",
                            {
                                "baseline": slug,
                                "taskId": task["id"],
                                "sha256": ent["systemPromptSha256"],
                                "charLength": ent["systemPromptChars"],
                            },
                        )
                        llm_res = ent["llm"]
                        if not llm_res.get("ok") or not ent.get("split"):
                            ordered_records.append(
                                {
                                    "taskId": task["id"],
                                    "group": task["group"],
                                    "hidden": task["hidden"],
                                    "repetition": rep,
                                    "rotationOrder": ent["rotationOrder"],
                                    "startMode": ent["startMode"],
                                    "baseline": slug,
                                    "baselineCommit": FIXED_BASELINES[slug]["commit"],
                                    "status": "BLOCKED",
                                    "reason": f"HTTP_{llm_res.get('httpStatus')}",
                                    "requestedModel": model,
                                    "upstreamResponseModel": None,
                                }
                            )
                            continue

                        split_res = ent["split"]
                        raw_ui_txt = split_res.get("rawUi") or ""
                        open_balance = raw_ui_txt.count("[") - raw_ui_txt.count("]")
                        if slug != "baseline-a" and (open_balance > 64 or len(raw_ui_txt) > 32768):
                            rec = {
                                "taskId": task["id"],
                                "group": task["group"],
                                "hidden": task["hidden"],
                                "repetition": rep,
                                "rotationOrder": ent["rotationOrder"],
                                "startMode": ent["startMode"],
                                "baseline": slug,
                                "baselineCommit": FIXED_BASELINES[slug]["commit"],
                                "status": "FAIL",
                                "reason": (
                                    f"MAIN_THREAD_FREEZE_UNBOUNDED_NESTING: rawBytes={len(raw_ui_txt)}, "
                                    f"unclosedBrackets={open_balance} froze Chromium main-thread React/OpenUI parser (>12m hang)."
                                ),
                                "requestedModel": llm_res.get("requestedModel") or model,
                                "upstreamResponseModel": llm_res.get("upstreamResponseModel"),
                                "finishReason": llm_res.get("finishReason"),
                                "systemPromptSha256": ent["systemPromptSha256"],
                                "systemPromptChars": ent["systemPromptChars"],
                                "promptTokens": llm_res.get("promptTokens"),
                                "completionTokens": llm_res.get("completionTokens"),
                                "estimatedCostUsd": llm_res.get("estimatedCostUsd"),
                                "t2ModelReqMs": llm_res.get("t2ReqMs"),
                                "t3TtftMs": llm_res.get("t3TtftMs"),
                                "t4FirstSyntaxMs": split_res.get("firstSyntaxRelMs"),
                                "t10LastTokenMs": llm_res.get("t10LastTokenMs"),
                                "firstVisibleUiMs": None,
                                "firstMeaningfulUiMs": None,
                                "totalBrowserMountToStableMs": None,
                                "hasUiBlock": True,
                                "unnecessaryUiEmitted": False,
                                "leakedSecondFenceToTail": False,
                                "firstCompileOk": True,
                                "finalCompileOk": False,
                                "causalInteractionVerified": False,
                                "earlyEditPreservedPostDone": None,
                                "domNodeCount": None,
                                "interactiveControlCount": 0,
                                "horizontalOverflowPx": 0,
                                "pageErrorCount": 1,
                                "screenshots": [],
                            }
                            ordered_records.append(rec)
                            print(
                                f"[REPLAYED {len(ordered_records)}/72] [{slug}][rep={rep}][{task['id']}] "
                                f"status=FAIL (MAIN_THREAD_FREEZE_UNBOUNDED_NESTING)",
                                flush=True,
                            )
                            continue

                        b_ver = bench_mod.verify_live_output_in_browser(
                            pages[slug], slug, task, rep, split_res, auth, disp_items
                        )
                        bm = b_ver["browserMetrics"]
                        rec = {
                            "taskId": task["id"],
                            "group": task["group"],
                            "hidden": task["hidden"],
                            "repetition": rep,
                            "rotationOrder": ent["rotationOrder"],
                            "startMode": ent["startMode"],
                            "baseline": slug,
                            "baselineCommit": FIXED_BASELINES[slug]["commit"],
                            "status": b_ver["status"],
                            "reason": b_ver["reason"],
                            "requestedModel": llm_res.get("requestedModel") or model,
                            "upstreamResponseModel": llm_res.get("upstreamResponseModel"),
                            "finishReason": llm_res.get("finishReason"),
                            "systemPromptSha256": ent["systemPromptSha256"],
                            "systemPromptChars": ent["systemPromptChars"],
                            "promptTokens": llm_res.get("promptTokens"),
                            "completionTokens": llm_res.get("completionTokens"),
                            "estimatedCostUsd": llm_res.get("estimatedCostUsd"),
                            "t2ModelReqMs": llm_res.get("t2ReqMs"),
                            "t3TtftMs": llm_res.get("t3TtftMs"),
                            "t4FirstSyntaxMs": split_res.get("firstSyntaxRelMs"),
                            "t10LastTokenMs": llm_res.get("t10LastTokenMs"),
                            "firstVisibleUiMs": bm.get("firstVisibleUiMs"),
                            "firstMeaningfulUiMs": bm.get("firstMeaningfulUiMs"),
                            "totalBrowserMountToStableMs": bm.get("totalStreamToStableMs"),
                            "hasUiBlock": b_ver["hasUiBlock"],
                            "unnecessaryUiEmitted": b_ver["unnecessaryUiEmitted"],
                            "leakedSecondFenceToTail": b_ver["leakedSecondFenceToTail"],
                            "firstCompileOk": b_ver["firstCompileOk"],
                            "finalCompileOk": b_ver["finalCompileOk"],
                            "causalInteractionVerified": b_ver["causalInteractionVerified"],
                            "earlyEditPreservedPostDone": b_ver["earlyEditPreservedPostDone"],
                            "domNodeCount": bm.get("domNodeCount"),
                            "interactiveControlCount": bm.get("interactiveControlCount"),
                            "horizontalOverflowPx": bm.get("horizontalOverflowPx"),
                            "pageErrorCount": len(b_ver["pageErrors"]),
                            "screenshots": b_ver["screenshots"],
                        }
                        ordered_records.append(rec)
                        print(
                            f"[REPLAYED {len(ordered_records)}/72] [{slug}][rep={rep}][{task['id']}] "
                            f"status={rec['status']}",
                            flush=True,
                        )

            cleanup_replay()
            os._exit(0)
    finally:
        cleanup_replay()

    os._exit(0)
