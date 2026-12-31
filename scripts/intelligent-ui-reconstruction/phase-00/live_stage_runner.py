#!/usr/bin/env python3
"""Decoupled Three-Stage Live Model Pipeline (v3.0 — R1-02/03/05 + R2-03/05).

Stages:
  Stage 1 (`--stage capture`):
    - Pure Python (ZERO Node.js / Chromium processes).
    - Caches ONLY raw model streams + chunk timestamps + content integrity digests (`rawResponseSha256`,
      `chunkStreamSha256`, `guardOutputSha256`) to `results/v2/raw_captures/<file>.jsonl` (or custom path).
    - NEVER caches or reuses final evaluation verdicts.
  Stage 2 (`--stage replay`):
    - Always recomputes content digests directly from raw model `fullText`, normalized streaming
      `uiFrames`/`chunks` (content + order + normalized relative timestamps), and Guard/Hotpatch
      payloads — NEVER trusts stored `rawResponseSha256` without verification (`INTEGRITY_MISMATCH`).
    - Boots static baseline harness servers once and executes REAL Chromium replay on EVERY
      captured stream (unless `--resume` is explicitly passed AND the run manifest hashes match).
    - Pathological deep-nesting samples (`realComponentNestingDepth > 64`, e.g. Sample #67) run
      inside a dedicated isolated Chromium child process with an external OS watchdog (`taskkill /F /T`)
      and staged checkpointing so they yield authentic `BROWSER_TIMEOUT` / `COMPLETED` evidence.
    - Writes raw browser observation traces to `<runs-dir>/<run-id>/replay_traces.jsonl` and binds
      `replayTracesSha256` + `traceSchemaVersion` into `manifest.json`.
  Stage 3 (`--stage evaluate`):
    - Pure offline Python (ZERO API calls, ZERO browser processes).
    - REQUIRES an existing `manifest.json` (`MISSING_MANIFEST` if absent) and strictly verifies
      content digests (`rawFullTextHash`, `rawChunksHash`, `guardHotpatchHash`, `replayTracesSha256`,
      `fixtureHash`, `taskHash`, `promptHash`, `provider`, `requestedModel`, `samplingConfig`)
      before allowing Oracle upgrades (`oracleVersion`/`oracleSha256`) to re-evaluate traces.
    - Re-evaluates `replay_traces.jsonl` from scratch using the current unified `oracle.py`.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import csv
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import threading
import time
from typing import Any

import httpx
from playwright.sync_api import sync_playwright

from common import (
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    REPO_ROOT,
    RESULTS_DIR,
    baseline_dir,
    git_common_root,
    load_private_env,
    sanitize_for_output,
    sha256_file,
    sha256_text,
    write_json,
)
from oracle import (
    ORACLE_VERSION,
    TRACE_SCHEMA_VERSION,
    evaluate_live_interaction_trace,
)
from reproduce_sample67_isolated import (
    _kill_process_tree,
    analyze_openui_syntax_metrics,
    run_child_with_os_watchdog,
)

PIPELINE_VERSION = "3.0.0"
BROWSER_HARNESS_VERSION = "3.0.0"
V2_RESULTS_DIR = RESULTS_DIR / "v2"
V3_RESULTS_DIR = RESULTS_DIR / "v3"
RAW_CAPTURES_DIR = V2_RESULTS_DIR / "raw_captures"
RUNS_DIR = V3_RESULTS_DIR / "runs"

ROTATIONS = [
    ("baseline-a", "baseline-b", "baseline-c"),
    ("baseline-b", "baseline-c", "baseline-a"),
    ("baseline-c", "baseline-a", "baseline-b"),
]


def legacy_var_raw_cache_path() -> Path:
    return git_common_root() / "var" / "phase00-live-stream-cache.jsonl"


def _git_head_sha() -> str:
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
            stderr=subprocess.DEVNULL,
        ).strip()
    except Exception:
        return "UNKNOWN"


def _runtime_versions() -> dict[str, str]:
    node_ver = "UNKNOWN"
    try:
        node_ver = subprocess.check_output(["node", "-v"], text=True, timeout=4).strip()
    except Exception:
        pass
    pw_ver = "UNKNOWN"
    try:
        import importlib.metadata as ilm

        pw_ver = ilm.version("playwright")
    except Exception:
        pass
    return {
        "python": platform.python_version(),
        "node": node_ver,
        "playwright": pw_ver,
        "os": f"{platform.system()} {platform.release()}",
    }


def _normalize_entry_chunks(entry: dict[str, Any]) -> list[dict[str, Any]]:
    """Deterministic canonical representation of streaming chunk/frame content, order & relative timestamps."""
    sp = entry.get("split") if isinstance(entry.get("split"), dict) else {}
    llm = entry.get("llm") if isinstance(entry.get("llm"), dict) else {}
    norm: list[dict[str, Any]] = []
    if isinstance(llm.get("chunks"), list) and llm["chunks"]:
        for idx, ch in enumerate(llm["chunks"]):
            if isinstance(ch, (list, tuple)) and len(ch) >= 2:
                rel_ms = round(float(ch[0] or 0.0), 3)
                delta = str(ch[1] or "")
            elif isinstance(ch, dict):
                rel_ms = round(float(ch.get("relMs") or 0.0), 3)
                delta = str(ch.get("delta") or ch.get("content") or "")
            else:
                rel_ms = 0.0
                delta = str(ch)
            norm.append({"kind": "llm_chunk", "idx": idx, "relMs": rel_ms, "delta": delta})
    ui_frames = sp.get("uiFrames") if isinstance(sp.get("uiFrames"), list) else []
    for idx, fr in enumerate(ui_frames):
        if isinstance(fr, dict):
            norm.append(
                {
                    "kind": "ui_frame",
                    "idx": idx,
                    "relMs": round(float(fr.get("relMs") or 0.0), 3),
                    "delta": str(fr.get("delta") or ""),
                    "fullSoFar": str(fr.get("fullSoFar") or ""),
                }
            )
        else:
            norm.append({"kind": "ui_frame", "idx": idx, "relMs": 0.0, "delta": str(fr), "fullSoFar": str(fr)})
    return norm


def _normalize_entry_guard_payload(entry: dict[str, Any]) -> dict[str, Any]:
    """Deterministic canonical representation of Guard/Hotpatch rendered outputs."""
    sp = entry.get("split") if isinstance(entry.get("split"), dict) else {}
    return {
        "lead": str(sp.get("lead") or ""),
        "rawUi": str(sp.get("rawUi") or ""),
        "finalUi": str(sp.get("finalUi") or ""),
        "tail": str(sp.get("tail") or ""),
        "hotpatchOk": sp.get("hotpatchOk"),
        "firstSyntaxRelMs": (
            round(float(sp["firstSyntaxRelMs"]), 3)
            if isinstance(sp.get("firstSyntaxRelMs"), (int, float))
            else None
        ),
    }


def compute_entry_content_digests(entry: dict[str, Any]) -> dict[str, str]:
    """Recompute ALL content digests strictly from actual entry payloads (never trusting stored hashes)."""
    if entry.get("unreproducible"):
        return {
            "fullTextSha256": "UNREPRODUCIBLE",
            "chunkStreamSha256": "UNREPRODUCIBLE",
            "guardOutputSha256": "UNREPRODUCIBLE",
        }
    llm = entry.get("llm") if isinstance(entry.get("llm"), dict) else {}
    sp = entry.get("split") if isinstance(entry.get("split"), dict) else {}
    full_text = str(llm.get("fullText") if llm.get("fullText") is not None else (sp.get("rawModelText") or ""))
    full_text_sha = sha256_text(full_text) if full_text else "EMPTY"
    norm_chunks = _normalize_entry_chunks(entry)
    chunks_sha = sha256_text(
        json.dumps(norm_chunks, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    )
    norm_guard = _normalize_entry_guard_payload(entry)
    guard_sha = sha256_text(
        json.dumps(norm_guard, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    )
    return {
        "fullTextSha256": full_text_sha,
        "chunkStreamSha256": chunks_sha,
        "guardOutputSha256": guard_sha,
    }


def verify_and_hash_raw_entries(raw_entries: list[dict[str, Any]]) -> dict[str, str]:
    """R2-03: Always recompute digests from actual raw response content, chunk stream, and guard output.

    Immediately raises `ValueError("INTEGRITY_MISMATCH: ...")` if any stored digest
    (`rawResponseSha256`, `chunkStreamSha256`, `guardOutputSha256`) disagrees with actual content.
    """
    full_lines: list[str] = []
    chunk_lines: list[str] = []
    guard_lines: list[str] = []

    for e in raw_entries:
        rep = e.get("repetition")
        tid = e.get("taskId")
        slug = e.get("baseline")
        key_lbl = f"rep={rep}:{tid}:{slug}"
        digests = compute_entry_content_digests(e)

        if not e.get("unreproducible"):
            recorded_raw_sha = e.get("rawResponseSha256")
            actual_raw_sha = digests["fullTextSha256"]
            if recorded_raw_sha is not None and actual_raw_sha != "EMPTY" and recorded_raw_sha != actual_raw_sha:
                raise ValueError(
                    f"INTEGRITY_MISMATCH: {key_lbl} stored rawResponseSha256={recorded_raw_sha!r} "
                    f"does not match recomputed fullText sha256={actual_raw_sha!r}."
                )
            if recorded_raw_sha is not None and actual_raw_sha == "EMPTY":
                raise ValueError(
                    f"INTEGRITY_MISMATCH: {key_lbl} stored rawResponseSha256={recorded_raw_sha!r} "
                    "but actual llm.fullText is empty/missing."
                )
            recorded_chunk_sha = e.get("chunkStreamSha256")
            if recorded_chunk_sha is not None and recorded_chunk_sha != digests["chunkStreamSha256"]:
                raise ValueError(
                    f"INTEGRITY_MISMATCH: {key_lbl} stored chunkStreamSha256={recorded_chunk_sha!r} "
                    f"does not match recomputed chunk/frame digest={digests['chunkStreamSha256']!r}."
                )
            recorded_guard_sha = e.get("guardOutputSha256")
            if recorded_guard_sha is not None and recorded_guard_sha != digests["guardOutputSha256"]:
                raise ValueError(
                    f"INTEGRITY_MISMATCH: {key_lbl} stored guardOutputSha256={recorded_guard_sha!r} "
                    f"does not match recomputed Guard/Hotpatch digest={digests['guardOutputSha256']!r}."
                )

        full_lines.append(f"{rep}:{tid}:{slug}:{digests['fullTextSha256']}")
        chunk_lines.append(f"{rep}:{tid}:{slug}:{digests['chunkStreamSha256']}")
        guard_lines.append(f"{rep}:{tid}:{slug}:{digests['guardOutputSha256']}")

    full_lines.sort()
    chunk_lines.sort()
    guard_lines.sort()
    raw_full_text_hash = sha256_text("\n".join(full_lines))
    raw_chunks_hash = sha256_text("\n".join(chunk_lines))
    guard_hotpatch_hash = sha256_text("\n".join(guard_lines))
    combined = sha256_text(f"{raw_full_text_hash}|{raw_chunks_hash}|{guard_hotpatch_hash}")
    return {
        "rawFullTextHash": raw_full_text_hash,
        "rawChunksHash": raw_chunks_hash,
        "guardHotpatchHash": guard_hotpatch_hash,
        "rawResponseHash": combined,
    }


def sha256_text_file_lf(path: Path) -> str:
    """Cross-OS line-ending-normalized SHA-256 so Windows CRLF and Linux/macOS LF checkouts match identically."""
    return sha256_text(path.read_bytes().replace(b"\r\n", b"\n").decode("utf-8"))


def _compute_manifest(
    *,
    run_id: str,
    stage: str,
    capture_file: Path,
    tasks: list[dict[str, Any]],
    reps: list[int],
    provider: str,
    requested_model: str,
    actual_model: str | None,
    sampling_config: dict[str, Any],
    prompt_versions: dict[str, Any],
    fixture_path: Path,
    raw_entries: list[dict[str, Any]],
) -> dict[str, Any]:
    task_hash = sha256_text(json.dumps(tasks, sort_keys=True, ensure_ascii=False))
    fixture_hash = sha256_text_file_lf(fixture_path) if fixture_path.exists() else "MISSING"
    prompt_hash = sha256_text(
        json.dumps(
            sorted(prompt_versions.items(), key=lambda kv: kv[0]),
            sort_keys=True,
            ensure_ascii=False,
        )
    )
    content_hashes = verify_and_hash_raw_entries(raw_entries)
    return {
        "schemaVersion": "phase00-run-manifest/3.0",
        "runId": run_id,
        "pipelineVersion": PIPELINE_VERSION,
        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
        "stage": stage,
        "createdAtUtc": datetime.now(timezone.utc).isoformat(),
        "baselineCommits": {k: v["commit"] for k, v in FIXED_BASELINES.items()},
        "taskIds": [t["id"] for t in tasks],
        "repetitions": reps,
        "taskHash": task_hash,
        "fixtureHash": fixture_hash,
        "promptHash": prompt_hash,
        "provider": provider,
        "requestedModel": requested_model,
        "actualModel": actual_model or "UNKNOWN",
        "samplingConfig": sampling_config,
        "captureFile": str(capture_file.relative_to(REPO_ROOT)).replace("\\", "/")
        if capture_file.is_relative_to(REPO_ROOT)
        else str(capture_file.name),
        "rawFullTextHash": content_hashes["rawFullTextHash"],
        "rawChunksHash": content_hashes["rawChunksHash"],
        "guardHotpatchHash": content_hashes["guardHotpatchHash"],
        "rawResponseHash": content_hashes["rawResponseHash"],
        "rawCaptureCount": len(raw_entries),
        "browserHarnessVersion": BROWSER_HARNESS_VERSION,
        "harnessSha256": sha256_text_file_lf(PHASE00_SCRIPTS_DIR / "run_live_model_benchmarks.py"),
        "runnerSha256": sha256_text_file_lf(PHASE00_SCRIPTS_DIR / "live_stage_runner.py"),
        "oracleVersion": ORACLE_VERSION,
        "oracleSha256": sha256_text_file_lf(PHASE00_SCRIPTS_DIR / "oracle.py"),
        "benchmarkScriptCommit": _git_head_sha(),
        "runtimeVersion": _runtime_versions(),
    }


def validate_resume_manifest(existing: dict[str, Any], current: dict[str, Any], stage: str) -> None:
    """Strictly verify parameter & content-digest consistency before permitting `--resume`."""
    check_fields = [
        "baselineCommits",
        "taskHash",
        "fixtureHash",
        "promptHash",
        "provider",
        "requestedModel",
        "samplingConfig",
        "rawFullTextHash",
        "rawChunksHash",
        "guardHotpatchHash",
        "rawResponseHash",
        "browserHarnessVersion",
        "harnessSha256",
    ]
    if stage in ("evaluate", "all"):
        check_fields.extend(["oracleVersion", "oracleSha256"])
    mismatches = []
    for fld in check_fields:
        if existing.get(fld) != current.get(fld):
            mismatches.append(f"{fld}: existing={existing.get(fld)!r} != current={current.get(fld)!r}")
    if mismatches:
        raise ValueError(
            "INTEGRITY_MISMATCH (RESUME_MANIFEST_MISMATCH): Refusing to reuse previous run artifacts because inputs/content changed:\n  - "
            + "\n  - ".join(mismatches)
        )


def validate_evaluate_manifest(
    existing: dict[str, Any],
    current: dict[str, Any],
    *,
    traces_path: Path | None = None,
) -> None:
    """R2-03: Stage 3 `--stage evaluate` permits updated Oracle code ONLY when ALL capture,
    model/sampling, fixture, prompt, chunk, Guard/Hotpatch, and replay-trace digests match.
    """
    check_fields = [
        "baselineCommits",
        "taskHash",
        "fixtureHash",
        "promptHash",
        "provider",
        "requestedModel",
        "samplingConfig",
        "rawFullTextHash",
        "rawChunksHash",
        "guardHotpatchHash",
        "rawResponseHash",
    ]
    mismatches = []
    for fld in check_fields:
        if existing.get(fld) != current.get(fld):
            mismatches.append(f"{fld}: replay_manifest={existing.get(fld)!r} != current={current.get(fld)!r}")
    if traces_path is not None:
        if not traces_path.exists():
            mismatches.append(f"replayTracesSha256: traces file missing at {traces_path}")
        else:
            recorded_trace_sha = existing.get("replayTracesSha256")
            actual_trace_sha = sha256_text_file_lf(traces_path)
            if not recorded_trace_sha:
                mismatches.append(
                    "replayTracesSha256: missing in manifest.json (unregistered replay_traces.jsonl cannot be trusted)"
                )
            elif recorded_trace_sha != actual_trace_sha:
                mismatches.append(
                    f"replayTracesSha256: manifest={recorded_trace_sha!r} != actual={actual_trace_sha!r}"
                )
    if mismatches:
        raise ValueError(
            "INTEGRITY_MISMATCH (EVALUATE_MANIFEST_MISMATCH): Inputs or replay traces changed since "
            "`--stage replay` was recorded; re-run `--stage replay --fresh` before `--stage evaluate`:\n  - "
            + "\n  - ".join(mismatches)
        )


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    out: list[dict[str, Any]] = []
    for ln in path.read_text(encoding="utf-8").splitlines():
        if ln.strip():
            out.append(json.loads(ln))
    return out


def _write_jsonl(path: Path, records: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in records:
            fh.write(json.dumps(sanitize_for_output(r), ensure_ascii=False) + "\n")


def export_v1_recovered_captures(bench_mod: Any) -> tuple[Path, Path]:
    """Export the 60 recovered v1 raw streams into committed sanitized `results/v2/raw_captures/`.

    - `v1_recovered_60.jsonl`: 60 recovered raw streams + 12 explicit `UNREPRODUCIBLE` tombstones
      for `rep=1` `A02, A04, B01, C01` (which were captured before raw caching existed in v1).
    - `v2_full_72_1400tok.jsonl`: seeded with those 60 valid streams so Stage 1 capture ONLY
      fetches the 12 missing `rep=1` streams (zero duplicate paid calls!).
    """
    RAW_CAPTURES_DIR.mkdir(parents=True, exist_ok=True)
    legacy_path = legacy_var_raw_cache_path()
    legacy_entries = _load_jsonl(legacy_path)
    by_key: dict[tuple[int, str, str], dict[str, Any]] = {}
    for ent in legacy_entries:
        key = (int(ent["repetition"]), str(ent["taskId"]), str(ent["baseline"]))
        if key not in by_key:
            full_text = str((ent.get("llm") or {}).get("fullText") or "")
            ent = dict(ent)
            ent["rawResponseSha256"] = sha256_text(full_text) if full_text else None
            ent["maxTokens"] = 1400
            ent["sourceArchive"] = "v1_recovered_var_cache"
            ent["unreproducible"] = False
            by_key[key] = ent

    v1_out: list[dict[str, Any]] = []
    v2_seed: list[dict[str, Any]] = []
    for rep in (1, 2, 3):
        order = ROTATIONS[rep - 1]
        for task in bench_mod.LIVE_TASKS:
            for slug in order:
                key = (rep, task["id"], slug)
                if key in by_key:
                    v1_out.append(by_key[key])
                    v2_seed.append(by_key[key])
                else:
                    v1_out.append(
                        {
                            "repetition": rep,
                            "taskId": task["id"],
                            "baseline": slug,
                            "rotationOrder": "->".join(order),
                            "startMode": "cold" if rep == 1 else "warm",
                            "maxTokens": 1400,
                            "sourceArchive": "v1_missing_raw_response",
                            "unreproducible": True,
                            "unreproducibleReason": (
                                "Original v1 run executed before raw stream caching was added to "
                                "var/phase00-live-stream-cache.jsonl; raw model output cannot be recovered "
                                "and per R1-03 #11 is marked UNREPRODUCIBLE (old verdicts never reused)."
                            ),
                            "rawResponseSha256": None,
                            "llm": None,
                            "split": None,
                        }
                    )

    v1_file = RAW_CAPTURES_DIR / "v1_recovered_60.jsonl"
    v2_file = RAW_CAPTURES_DIR / "v2_full_72_1400tok.jsonl"
    _write_jsonl(v1_file, v1_out)
    # Only initialize v2_full_72 if it doesn't already have more entries than seed
    existing_v2 = _load_jsonl(v2_file)
    if len(existing_v2) < len(v2_seed):
        _write_jsonl(v2_file, v2_seed)
    print(
        f"[EXPORT_V1_CACHE] v1_recovered={len(v2_seed)} valid + {len(v1_out) - len(v2_seed)} UNREPRODUCIBLE -> {v1_file.name}",
        flush=True,
    )
    return v1_file, v2_file


def _rate_obj(num: int, den: int, exclusions: str) -> dict[str, Any]:
    return {
        "numerator": num,
        "denominator": den,
        "rate": round(num / den, 4) if den > 0 else None,
        "exclusions": exclusions,
    }


def compute_r1_05_summary(
    evaluations: list[dict[str, Any]],
    tasks_by_id: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Compute all 14 mandatory R1-05 metrics (with explicit numerator, denominator, exclusions)
    and the 6-bucket R1-04 B01 failure taxonomy per baseline.
    """
    summary: dict[str, Any] = {}
    for slug in ("baseline-a", "baseline-b", "baseline-c"):
        sub = [r for r in evaluations if r["baseline"] == slug]
        reproducible = [r for r in sub if r["status"] != "UNREPRODUCIBLE"]
        api_ok = [r for r in reproducible if r.get("apiCallOk")]

        plain_runs = [r for r in api_ok if tasks_by_id[r["taskId"]].get("expectPlainTextOnly")]
        ui_runs = [r for r in api_ok if not tasks_by_id[r["taskId"]].get("expectPlainTextOnly")]
        ui_executed = [
            r
            for r in ui_runs
            if r.get("browserExecutionStatus") not in ("PRECHECK_REJECTED", "NOT_EXECUTED")
        ]
        interactive_runs = list(ui_runs)
        d01_runs = [r for r in api_ok if r["taskId"] == "D01"]
        biz_runs = [r for r in api_ok if r["taskId"] in ("E01", "H03")]
        b01_runs = [r for r in api_ok if r["taskId"] == "B01"]

        # 6-bucket R1-04 B01 taxonomy (reads oracle.py trace["b01Taxonomy"])
        b01_buckets = {
            "totalB01ApiOkRuns": len(b01_runs),
            "modelEmittedOneUiBlock": 0,
            "modelEmittedTwoBlocksParserDroppedSecond": 0,
            "secondBlockRenderedAsProseTail": 0,
            "browserRenderedOneBlock": 0,
            "browserRenderedBothBlocks": 0,
            "bothBlocksOperable": 0,
            "modelEmittedZeroUiBlocks": 0,
        }
        for br in b01_runs:
            bstat = ((br.get("semanticTrace") or {}).get("b01Taxonomy")) or {}
            emitted = int(bstat.get("rawModelIuiBlockCount") or 0)
            if emitted == 0:
                b01_buckets["modelEmittedZeroUiBlocks"] += 1
            if bstat.get("modelEmittedSingleUiBlock"):
                b01_buckets["modelEmittedOneUiBlock"] += 1
            if bstat.get("modelEmittedTwoBlocksParserDroppedSecond"):
                b01_buckets["modelEmittedTwoBlocksParserDroppedSecond"] += 1
            if bstat.get("secondBlockRenderedAsProse"):
                b01_buckets["secondBlockRenderedAsProseTail"] += 1
            if bstat.get("browserRenderedSingleBlock"):
                b01_buckets["browserRenderedOneBlock"] += 1
            if bstat.get("bothBlocksRendered"):
                b01_buckets["browserRenderedBothBlocks"] += 1
            if bstat.get("bothBlocksOperable"):
                b01_buckets["bothBlocksOperable"] += 1

        cap_breakdown: dict[str, int] = {}
        for r in sub:
            cc = str(r.get("capabilityClassification") or "unknown")
            cap_breakdown[cc] = cap_breakdown.get(cc, 0) + 1

        ttfts = sorted(r["t3TtftMs"] for r in api_ok if isinstance(r.get("t3TtftMs"), (int, float)))
        gen_ms = sorted(
            r["t10LastTokenMs"] for r in api_ok if isinstance(r.get("t10LastTokenMs"), (int, float))
        )

        summary[slug] = {
            "totalScheduledRuns": len(sub),
            "reproducibleRuns": len(reproducible),
            "statusCounts": {
                "PASS": sum(1 for r in sub if r["status"] == "PASS"),
                "FAIL": sum(1 for r in sub if r["status"] == "FAIL"),
                "NEEDS_REVIEW": sum(1 for r in sub if r["status"] == "NEEDS_REVIEW"),
                "INSUFFICIENT_TRACE": sum(1 for r in sub if r["status"] == "INSUFFICIENT_TRACE"),
                "UNSUPPORTED": sum(1 for r in sub if r["status"] == "UNSUPPORTED"),
                "BLOCKED": sum(1 for r in sub if r["status"] == "BLOCKED"),
                "UNREPRODUCIBLE": sum(1 for r in sub if r["status"] == "UNREPRODUCIBLE"),
                "UNKNOWN": sum(1 for r in sub if r["status"] == "UNKNOWN"),
                "NOT_RUN": sum(1 for r in sub if r["status"] == "NOT_RUN"),
            },
            "r1_05_fourteenMetrics": {
                "01_modelCallSuccessRate": _rate_obj(
                    len(api_ok),
                    len(reproducible),
                    "Excludes UNREPRODUCIBLE tombstones (missing v1 raw cache).",
                ),
                "02_tokenTruncationRate": _rate_obj(
                    sum(1 for r in api_ok if r.get("finishReason") == "length"),
                    len(api_ok),
                    "Denominator = successful API calls (`finishReason == 'length'`).",
                ),
                "03_plainTextSelectionAccuracy": _rate_obj(
                    sum(1 for r in plain_runs if r.get("plainTextRestraintPass") is True),
                    len(plain_runs),
                    "Plain-text-only tasks (A02, A04) ONLY; strictly excluded from interactive denominators.",
                ),
                "04_uiOutputProtocolComplianceRate": _rate_obj(
                    sum(1 for r in ui_runs if r.get("hasUiBlock")),
                    len(ui_runs),
                    "UI-expected tasks ONLY (excludes A02, A04).",
                ),
                "05_firstCompileSuccessRate": _rate_obj(
                    sum(1 for r in ui_executed if r.get("firstCompileOk") is True),
                    len(ui_executed),
                    "UI-expected executed tasks ONLY; excludes plain-text A02/A04 and PRECHECK_REJECTED/NOT_EXECUTED.",
                ),
                "06_finalCompileSuccessRate": _rate_obj(
                    sum(1 for r in ui_executed if r.get("finalCompileOk") is True),
                    len(ui_executed),
                    "UI-expected executed tasks ONLY; excludes plain-text A02/A04 and PRECHECK_REJECTED/NOT_EXECUTED (BROWSER_TIMEOUT has finalCompileOk=null).",
                ),
                "07_firstVisibleUiRate": _rate_obj(
                    sum(1 for r in ui_executed if r.get("painted") is True),
                    len(ui_executed),
                    "UI-expected executed tasks ONLY; measured via real Chromium DOM visibility.",
                ),
                "08_strictSemanticInteractionRate": _rate_obj(
                    sum(1 for r in interactive_runs if r.get("strictSemanticInteractionPass") is True),
                    len(interactive_runs),
                    "Interactive UI tasks ONLY (B01, C01, C04, D01, E01, H03); strictly excludes plain-text A02/A04.",
                ),
                "09_earlyStreamInteractionRate": _rate_obj(
                    sum(
                        1
                        for r in d01_runs
                        if ((r.get("semanticTrace") or {}).get("earlyEditRecord") or {}).get("setMidStreamValue") is not None
                    ),
                    len(d01_runs),
                    "D01 ONLY (L2 harness simulation; formal Guide.vue measured separately in verify_formal_guide_d01.py).",
                ),
                "10_userStatePreservationRate": _rate_obj(
                    sum(
                        1
                        for r in d01_runs
                        if ((r.get("semanticTrace") or {}).get("earlyEditRecord") or {}).get("preservedPostDone") is True
                    ),
                    len(d01_runs),
                    "D01 ONLY (L2 harness fault-injection remount; formal Guide.vue measured separately).",
                ),
                "11_completeBusinessTaskSuccessRate_L2Only": _rate_obj(
                    sum(1 for r in biz_runs if r["status"] == "PASS"),
                    len(biz_runs),
                    "Business tasks (E01, H03) at L2 browser-replay tier ONLY; NOT L4 Java/MySQL transaction confirmation.",
                ),
                "12_unknownBlockedNotRunUnreproducible": {
                    "UNKNOWN": sum(1 for r in sub if r["status"] == "UNKNOWN"),
                    "BLOCKED": sum(1 for r in sub if r["status"] == "BLOCKED"),
                    "NOT_RUN": sum(1 for r in sub if r["status"] == "NOT_RUN"),
                    "UNREPRODUCIBLE": sum(1 for r in sub if r["status"] == "UNREPRODUCIBLE"),
                    "INSUFFICIENT_TRACE": sum(1 for r in sub if r["status"] == "INSUFFICIENT_TRACE"),
                },
                "13_unsupportedAndCapabilityClassification": cap_breakdown,
                "14_needsReviewCount": sum(1 for r in sub if r["status"] == "NEEDS_REVIEW"),
            },
            "b01SixBucketBreakdown": b01_buckets,
            "latencyAndCost": {
                "medianTtftMs": ttfts[len(ttfts) // 2] if ttfts else None,
                "medianTotalGenerationMs": gen_ms[len(gen_ms) // 2] if gen_ms else None,
                "totalPromptTokens": sum(int(r.get("promptTokens") or 0) for r in api_ok),
                "totalCompletionTokens": sum(int(r.get("completionTokens") or 0) for r in api_ok),
                "totalCostUsd": round(sum(float(r.get("estimatedCostUsd") or 0.0) for r in api_ok), 6),
            },
        }
    return summary


def run_stage_evaluate(
    *,
    run_dir: Path,
    tasks: list[dict[str, Any]],
    manifest: dict[str, Any],
) -> dict[str, Any]:
    """Stage 3: Pure offline semantic re-evaluation from `replay_traces.jsonl` (ZERO API/browser calls)."""
    traces_path = run_dir / "replay_traces.jsonl"
    if not traces_path.exists():
        raise FileNotFoundError(f"Missing replay traces for Stage 3 evaluate: {traces_path}")

    traces = _load_jsonl(traces_path)
    tasks_by_id = {t["id"]: t for t in tasks}
    evaluations: list[dict[str, Any]] = []

    for tr in traces:
        tid = tr["taskId"]
        slug = tr["baseline"]
        task = tasks_by_id[tid]

        if tr.get("unreproducible"):
            ev = {
                **{k: v for k, v in tr.items() if k != "semanticTrace"},
                "oracleVersion": ORACLE_VERSION,
                "status": "UNREPRODUCIBLE",
                "reason": tr.get("unreproducibleReason") or "Raw model response missing from archive.",
                "capabilityClassification": "unreproducible_missing_raw",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": None,
                "causalInteractionVerified": False,
                "semanticTrace": {},
            }
            evaluations.append(ev)
            continue

        if not tr.get("apiCallOk"):
            ev = {
                **{k: v for k, v in tr.items() if k != "semanticTrace"},
                "oracleVersion": ORACLE_VERSION,
                "status": "BLOCKED",
                "reason": f"API_CALL_FAILED: {tr.get('httpStatus')}",
                "capabilityClassification": "api_blocked",
                "plainTextRestraintPass": None,
                "strictSemanticInteractionPass": None,
                "causalInteractionVerified": False,
                "semanticTrace": {},
            }
            evaluations.append(ev)
            continue

        eval_res = evaluate_live_interaction_trace(task, slug, tr)
        ev_trace = dict(tr)
        if ev_trace.get("browserExecutionStatus") in ("BROWSER_TIMEOUT", "BROWSER_CRASH", "PRECHECK_REJECTED", "NOT_EXECUTED"):
            ev_trace["finalCompileOk"] = None
            ev_trace["firstCompileOk"] = None
        ev = {
            **ev_trace,
            "oracleVersion": ORACLE_VERSION,
            "status": eval_res["status"],
            "reason": eval_res["reason"],
            "capabilityClassification": eval_res["capabilityClassification"],
            "plainTextRestraintPass": eval_res["plainTextRestraintPass"],
            "strictSemanticInteractionPass": eval_res["strictSemanticInteractionPass"],
            "causalInteractionVerified": bool(eval_res["strictSemanticInteractionPass"]),
        }
        evaluations.append(ev)

    summary_by_baseline = compute_r1_05_summary(evaluations, tasks_by_id)
    manifest["evaluatedAtUtc"] = datetime.now(timezone.utc).isoformat()
    manifest["oracleVersion"] = ORACLE_VERSION
    write_json(run_dir / "manifest.json", manifest)

    _write_jsonl(run_dir / "evaluations.jsonl", evaluations)
    summary_payload = {
        "schemaVersion": "phase00-live-model-benchmarks/3.0",
        "experimentLayer": "L2_LIVE_MODEL_BROWSER_REPLAY",
        "oracleVersion": ORACLE_VERSION,
        "traceSchemaVersion": manifest.get("traceSchemaVersion", TRACE_SCHEMA_VERSION),
        "manifest": manifest,
        "summaryByBaseline": summary_by_baseline,
        "runs": evaluations,
    }
    write_json(run_dir / "summary.json", summary_payload)

    csv_cols = [
        "taskId",
        "group",
        "hidden",
        "repetition",
        "baseline",
        "status",
        "browserExecutionStatus",
        "capabilityClassification",
        "upstreamResponseModel",
        "finishReason",
        "t3TtftMs",
        "t10LastTokenMs",
        "firstVisibleUiMs",
        "firstInteractiveUiMs",
        "promptTokens",
        "completionTokens",
        "estimatedCostUsd",
        "hasUiBlock",
        "plainTextRestraintPass",
        "strictSemanticInteractionPass",
        "firstCompileOk",
        "finalCompileOk",
        "pageErrorCount",
    ]
    with (run_dir / "summary.csv").open("w", encoding="utf-8", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=csv_cols)
        w.writeheader()
        for r in evaluations:
            bm = r.get("browserMetrics") or {}
            row = {k: r.get(k) for k in csv_cols}
            row["firstVisibleUiMs"] = bm.get("firstVisibleUiMs") if isinstance(bm, dict) else None
            row["firstInteractiveUiMs"] = r.get("firstInteractiveUiMs")
            w.writerow(row)

    print(
        f"[EVALUATE_DONE] runId={manifest['runId']} oracle={ORACLE_VERSION} "
        + " | ".join(
            f"{s}: PASS={summary_by_baseline[s]['statusCounts']['PASS']} "
            f"FAIL={summary_by_baseline[s]['statusCounts']['FAIL']} "
            f"NR={summary_by_baseline[s]['statusCounts']['NEEDS_REVIEW']} "
            f"UNREP={summary_by_baseline[s]['statusCounts']['UNREPRODUCIBLE']}"
            for s in ("baseline-a", "baseline-b", "baseline-c")
        ),
        flush=True,
    )
    return summary_payload


def run_three_stage_main(bench_mod: Any, argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Phase 00 R1 Three-Stage Live Benchmark Runner")
    ap.add_argument("--stage", choices=("all", "capture", "replay", "evaluate"), default="all")
    ap.add_argument("--run-id", default="v3-live-1400tok")
    ap.add_argument(
        "--runs-dir",
        type=Path,
        default=None,
        help="Optional override for output runs directory (defaults to results/v3/runs)",
    )
    ap.add_argument(
        "--capture-file",
        type=Path,
        default=RAW_CAPTURES_DIR / "v2_full_72_1400tok.jsonl",
    )
    ap.add_argument("--max-tokens", type=int, default=1400)
    ap.add_argument("--tasks", default="", help="Optional comma-separated task ID filter")
    ap.add_argument("--reps", default="1,2,3", help="Comma-separated repetitions")
    ap.add_argument("--fresh", action="store_true", help="Ignore prior stage outputs and run from scratch")
    ap.add_argument(
        "--resume",
        action="store_true",
        help="Explicitly resume prior replay/capture ONLY if manifest hashes match",
    )
    ap.add_argument(
        "--export-v1-cache",
        action="store_true",
        help="Export 60 recovered v1 raw streams to results/v2/raw_captures/ and exit",
    )
    ap.add_argument("--item-timeout-sec", type=float, default=20.0)
    ap.add_argument("--precheck-max-depth", type=int, default=0)
    ap.add_argument("--no-screenshots", action="store_true")
    args = ap.parse_args(argv)

    if args.fresh and args.resume:
        raise ValueError("Cannot pass both --fresh and --resume.")

    if args.export_v1_cache:
        export_v1_recovered_captures(bench_mod)
        return 0

    task_filter = {x.strip() for x in args.tasks.split(",") if x.strip()}
    tasks = [t for t in bench_mod.LIVE_TASKS if not task_filter or t["id"] in task_filter]
    reps = [int(x.strip()) for x in args.reps.split(",") if x.strip()]

    env = load_private_env()
    api_key = env.get("IUI_LLM_API_KEY") or env.get("OPENAI_API_KEY") or ""
    base_url = (env.get("IUI_LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    model = env.get("IUI_LLM_MODEL") or "gpt-4.1"

    catalog = bench_mod.load_catalog()
    fixture_path = PHASE00_SCRIPTS_DIR / "catalog_fixture.json"
    sys_cache: dict[tuple[str, str], dict[str, Any]] = {}
    auth_cache: dict[str, tuple[dict[str, Any], list[dict[str, Any]]]] = {}
    prompt_versions: dict[str, Any] = {}
    for task in tasks:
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

    capture_file: Path = args.capture_file
    if not capture_file.is_absolute():
        capture_file = (REPO_ROOT / capture_file).resolve()
    runs_root = RUNS_DIR
    if args.runs_dir is not None:
        runs_root = args.runs_dir if args.runs_dir.is_absolute() else (REPO_ROOT / args.runs_dir).resolve()
    run_dir = runs_root / args.run_id
    run_dir.mkdir(parents=True, exist_ok=True)
    sampling_config = {"temperature": 0.2, "max_tokens": args.max_tokens, "stream": True}

    # ------------------------------------------------------------------------
    # Stage 1: Capture raw model streams ONLY (Zero Node/Chromium processes)
    # ------------------------------------------------------------------------
    raw_by_key: dict[tuple[int, str, str], dict[str, Any]] = {}
    if capture_file.exists() and not (args.fresh and args.stage in ("capture", "all")):
        for ent in _load_jsonl(capture_file):
            k = (int(ent["repetition"]), str(ent["taskId"]), str(ent["baseline"]))
            raw_by_key[k] = ent

    verified_upstream: str | None = None
    for ent in raw_by_key.values():
        lm = ent.get("llm") or {}
        if lm.get("upstreamResponseModel"):
            verified_upstream = str(lm["upstreamResponseModel"])
            break

    if args.stage in ("capture", "all"):
        jobs: list[dict[str, Any]] = []
        seen_warm = {slug for (_, _, slug) in raw_by_key}
        for rep in reps:
            order = ROTATIONS[(rep - 1) % len(ROTATIONS)]
            for task in tasks:
                for slug in order:
                    key = (rep, task["id"], slug)
                    existing_ent = raw_by_key.get(key)
                    if (
                        existing_ent
                        and not existing_ent.get("unreproducible")
                        and (existing_ent.get("llm") or {}).get("ok")
                        and not args.fresh
                    ):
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

        if jobs:
            if not api_key:
                print("[CAPTURE_BLOCKED] Missing OPENAI_API_KEY / IUI_LLM_API_KEY.", flush=True)
                return 2
            timeout_cfg = httpx.Timeout(connect=12.0, read=35.0, write=12.0, pool=12.0)
            limits_cfg = httpx.Limits(max_keepalive_connections=0, max_connections=4)
            with httpx.Client(timeout=timeout_cfg, limits=limits_cfg) as pre_client:
                pre = bench_mod.stream_openai_completion(
                    pre_client, base_url, api_key, model, "Reply with OK only.", "Ping", max_tokens=8
                )
            if not pre.get("ok"):
                print(f"[CAPTURE_BLOCKED] Preflight failed: {pre.get('httpStatus')}", flush=True)
                return 2
            verified_upstream = pre.get("upstreamResponseModel") or verified_upstream
            cumulative_new_cost = float(pre.get("estimatedCostUsd") or 0.0)
            print(
                f"[CAPTURE_START] upstream={verified_upstream} max_tokens={args.max_tokens} "
                f"newCalls={len(jobs)} cachedReused={len(raw_by_key)} zeroNode=True",
                flush=True,
            )

            def _capture_one(jb: dict[str, Any]) -> dict[str, Any]:
                slug = jb["slug"]
                task = jb["task"]
                auth, _ = auth_cache[task["id"]]
                s_info = sys_cache[(slug, task["id"])]
                with httpx.Client(timeout=timeout_cfg, limits=limits_cfg) as client:
                    llm_res = bench_mod.stream_openai_completion(
                        client,
                        base_url,
                        api_key,
                        model,
                        s_info["prompt"],
                        task["prompt"],
                        max_tokens=args.max_tokens,
                    )
                split_res = None
                if llm_res.get("ok"):
                    split_res = bench_mod.guard_and_split_stream_output(
                        slug, llm_res["chunks"], auth
                    )
                full_text = str(llm_res.get("fullText") or "")
                new_ent = {
                    "repetition": jb["rep"],
                    "taskId": task["id"],
                    "baseline": slug,
                    "rotationOrder": jb["order"],
                    "startMode": jb["startMode"],
                    "maxTokens": args.max_tokens,
                    "sourceArchive": f"v3_capture_{args.max_tokens}tok",
                    "unreproducible": False,
                    "systemPromptSha256": s_info["sha256"],
                    "systemPromptChars": s_info["charLength"],
                    "rawResponseSha256": sha256_text(full_text) if full_text else None,
                    "llm": {k: v for k, v in llm_res.items() if k != "chunks"},
                    "split": split_res,
                }
                dig = compute_entry_content_digests(new_ent)
                new_ent["chunkStreamSha256"] = dig["chunkStreamSha256"]
                new_ent["guardOutputSha256"] = dig["guardOutputSha256"]
                return new_ent

            write_lock = threading.Lock()
            for i in range(0, len(jobs), 3):
                if cumulative_new_cost >= bench_mod.MAX_BUDGET_USD:
                    print(f"[CAPTURE_BUDGET_CAP] ${cumulative_new_cost:.4f}", flush=True)
                    break
                batch = jobs[i : i + 3]
                with ThreadPoolExecutor(max_workers=len(batch)) as pool:
                    futs = [(jb, pool.submit(_capture_one, jb)) for jb in batch]
                    for jb, fut in futs:
                        key = (jb["rep"], jb["task"]["id"], jb["slug"])
                        try:
                            entry = fut.result(timeout=70.0)
                        except FuturesTimeoutError:
                            s_info = sys_cache[(jb["slug"], jb["task"]["id"])]
                            entry = {
                                "repetition": jb["rep"],
                                "taskId": jb["task"]["id"],
                                "baseline": jb["slug"],
                                "rotationOrder": jb["order"],
                                "startMode": jb["startMode"],
                                "maxTokens": args.max_tokens,
                                "sourceArchive": f"v2_capture_{args.max_tokens}tok",
                                "unreproducible": False,
                                "systemPromptSha256": s_info["sha256"],
                                "systemPromptChars": s_info["charLength"],
                                "rawResponseSha256": None,
                                "llm": {"ok": False, "httpStatus": "WALL_TIMEOUT_70S", "estimatedCostUsd": 0.0},
                                "split": None,
                            }
                        with write_lock:
                            raw_by_key[key] = entry
                            lm = entry["llm"]
                            cumulative_new_cost = round(
                                cumulative_new_cost + float(lm.get("estimatedCostUsd") or 0.0), 6
                            )
                            print(
                                f"[CAPTURED {len(raw_by_key)}] [{entry['baseline']}][rep={entry['repetition']}][{entry['taskId']}] "
                                f"ok={lm.get('ok')} finish={lm.get('finishReason')} tok={lm.get('completionTokens')} "
                                f"newCost=${cumulative_new_cost:.4f}",
                                flush=True,
                            )
            # Persist ordered raw captures atomically
            ordered_raw = []
            for rep in reps:
                order = ROTATIONS[(rep - 1) % len(ROTATIONS)]
                for task in tasks:
                    for slug in order:
                        k = (rep, task["id"], slug)
                        if k in raw_by_key:
                            ordered_raw.append(raw_by_key[k])
            _write_jsonl(capture_file, ordered_raw)

        if args.stage == "capture":
            print(f"[CAPTURE_DONE] {len(raw_by_key)} streams stored at {capture_file}", flush=True)
            return 0

    # Assemble ordered raw entries for manifest binding
    ordered_raw_entries: list[dict[str, Any]] = []
    for rep in reps:
        order = ROTATIONS[(rep - 1) % len(ROTATIONS)]
        for task in tasks:
            for slug in order:
                k = (rep, task["id"], slug)
                if k in raw_by_key:
                    ordered_raw_entries.append(raw_by_key[k])
                else:
                    ordered_raw_entries.append(
                        {
                            "repetition": rep,
                            "taskId": task["id"],
                            "baseline": slug,
                            "rotationOrder": "->".join(order),
                            "startMode": "cold" if rep == 1 else "warm",
                            "maxTokens": args.max_tokens,
                            "unreproducible": True,
                            "unreproducibleReason": f"Missing raw capture entry for {k} in {capture_file.name}.",
                            "rawResponseSha256": None,
                            "llm": None,
                            "split": None,
                        }
                    )

    manifest_path = run_dir / "manifest.json"
    manifest = _compute_manifest(
        run_id=args.run_id,
        stage=args.stage,
        capture_file=capture_file,
        tasks=tasks,
        reps=reps,
        provider="openai",
        requested_model=model,
        actual_model=verified_upstream,
        sampling_config=sampling_config,
        prompt_versions=prompt_versions,
        fixture_path=fixture_path,
        raw_entries=ordered_raw_entries,
    )

    if args.stage == "evaluate":
        if not manifest_path.exists():
            raise FileNotFoundError(
                f"MISSING_MANIFEST: Formal `--stage evaluate` requires {manifest_path} produced by `--stage replay`. "
                "Refusing to evaluate unregistered replay_traces.jsonl without manifest integrity verification."
            )
        traces_path = run_dir / "replay_traces.jsonl"
        prev_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        validate_evaluate_manifest(prev_manifest, manifest, traces_path=traces_path)
        # Preserve capture/replay timing, model & trace digest metadata while allowing Oracle upgrades
        prev_manifest["oracleVersion"] = ORACLE_VERSION
        prev_manifest["oracleSha256"] = manifest["oracleSha256"]
        prev_manifest["runnerSha256"] = manifest["runnerSha256"]
        prev_manifest["stage"] = "evaluate"
        manifest = prev_manifest
        run_stage_evaluate(run_dir=run_dir, tasks=tasks, manifest=manifest)
        return 0

    # ------------------------------------------------------------------------
    # Stage 2: Browser Replay (NEVER auto-reuses old verdicts; `--resume` requires manifest match)
    # ------------------------------------------------------------------------
    traces_path = run_dir / "replay_traces.jsonl"
    resumed_traces: dict[tuple[int, str, str], dict[str, Any]] = {}
    if args.resume:
        if not manifest_path.exists():
            raise FileNotFoundError(f"--resume requested but no manifest.json in {run_dir}")
        existing_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        validate_resume_manifest(existing_manifest, manifest, stage="replay")
        for tr in _load_jsonl(traces_path):
            resumed_traces[(int(tr["repetition"]), str(tr["taskId"]), str(tr["baseline"]))] = tr
        print(f"[REPLAY_RESUME] Verified manifest hashes; resuming after {len(resumed_traces)} traces.", flush=True)
    else:
        # Default / --fresh ALWAYS executes real browser replay from scratch and purges stale verdicts!
        for stale_name in ("replay_traces.jsonl", "evaluations.jsonl", "summary.json", "summary.csv"):
            stale_p = run_dir / stale_name
            if stale_p.exists():
                stale_p.unlink()

    write_json(manifest_path, manifest)

    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (
        baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
    ).as_uri()
    err_log_path = run_dir / "replay_server.log"
    err_log = err_log_path.open("w", encoding="utf-8")
    try:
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
    except Exception:
        err_log.close()
        raise

    ordered_traces: list[dict[str, Any]] = []
    try:
        ready_line = server_proc.stdout.readline().strip()
        servers = json.loads(ready_line)["servers"]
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
            contexts = {}
            pages = {}
            for slug, url in servers.items():
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                pg = ctx.new_page()
                pg.set_default_timeout(2000)
                pg.goto(url, wait_until="load", timeout=20000)
                pg.wait_for_function(
                    "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=12000
                )
                contexts[slug] = ctx
                pages[slug] = pg

            total_items = len(ordered_raw_entries)
            for idx_item, ent in enumerate(ordered_raw_entries, start=1):
                rep = int(ent["repetition"])
                tid = str(ent["taskId"])
                slug = str(ent["baseline"])
                key = (rep, tid, slug)
                task = next(t for t in tasks if t["id"] == tid)

                if key in resumed_traces:
                    ordered_traces.append(resumed_traces[key])
                    continue

                if ent.get("unreproducible"):
                    ordered_traces.append(
                        {
                            "taskId": tid,
                            "group": task["group"],
                            "hidden": task["hidden"],
                            "repetition": rep,
                            "rotationOrder": ent.get("rotationOrder"),
                            "startMode": ent.get("startMode"),
                            "baseline": slug,
                            "baselineCommit": FIXED_BASELINES[slug]["commit"],
                            "unreproducible": True,
                            "unreproducibleReason": ent.get("unreproducibleReason"),
                            "apiCallOk": False,
                            "browserExecutionStatus": "NOT_EXECUTED",
                            "browserExecutionDetail": "Missing raw model response in archive.",
                            "browserMetrics": None,
                            "pageErrorCount": None,
                            "firstCompileOk": None,
                            "finalCompileOk": None,
                            "painted": None,
                            "hasUiBlock": None,
                            "firstInteractiveUiMs": "UNKNOWN",
                            "semanticTrace": {},
                        }
                    )
                    continue

                llm_res = ent.get("llm") or {}
                split_res = ent.get("split")
                if not llm_res.get("ok") or not split_res:
                    ordered_traces.append(
                        {
                            "taskId": tid,
                            "group": task["group"],
                            "hidden": task["hidden"],
                            "repetition": rep,
                            "rotationOrder": ent.get("rotationOrder"),
                            "startMode": ent.get("startMode"),
                            "baseline": slug,
                            "baselineCommit": FIXED_BASELINES[slug]["commit"],
                            "unreproducible": False,
                            "apiCallOk": False,
                            "httpStatus": llm_res.get("httpStatus"),
                            "browserExecutionStatus": "NOT_EXECUTED",
                            "browserExecutionDetail": f"Upstream API failed: {llm_res.get('httpStatus')}",
                            "browserMetrics": None,
                            "pageErrorCount": None,
                            "firstCompileOk": None,
                            "finalCompileOk": None,
                            "painted": None,
                            "hasUiBlock": False,
                            "firstInteractiveUiMs": "UNKNOWN",
                            "semanticTrace": {},
                        }
                    )
                    continue

                # Ensure rawModelText is preserved and re-guard against current catalog fixture if changed
                full_text = llm_res.get("fullText") or (split_res.get("rawModelText") if isinstance(split_res, dict) else "")
                if (
                    ent.get("fixtureHash")
                    and ent["fixtureHash"] != manifest["fixtureHash"]
                    and full_text
                ):
                    auth_cur, _ = auth_cache[tid]
                    re_chunks = [(i * 5.0, full_text[i : i + 64]) for i in range(0, len(full_text), 64)]
                    prev_t4 = split_res.get("firstSyntaxRelMs") if isinstance(split_res, dict) else None
                    split_res = bench_mod.guard_and_split_stream_output(slug, re_chunks, auth_cur)
                    if prev_t4 is not None:
                        split_res["firstSyntaxRelMs"] = prev_t4
                if "rawModelText" not in split_res:
                    split_res = {**split_res, "rawModelText": llm_res.get("fullText") or ""}

                raw_ui_txt = str(split_res.get("rawUi") or "")
                syntax_stats = analyze_openui_syntax_metrics(raw_ui_txt) if raw_ui_txt else None
                real_depth = int((syntax_stats or {}).get("realComponentNestingDepth") or 0)

                auth, disp_items = auth_cache[tid]

                # Explicit Precheck Mode (only if caller opts in via --precheck-max-depth > 0):
                # NEVER fabricates browser metrics, pageErrorCount, or compile booleans!
                if (
                    slug != "baseline-a"
                    and args.precheck_max_depth > 0
                    and real_depth > args.precheck_max_depth
                ):
                    ordered_traces.append(
                        {
                            "taskId": tid,
                            "group": task["group"],
                            "hidden": task["hidden"],
                            "repetition": rep,
                            "rotationOrder": ent.get("rotationOrder"),
                            "startMode": ent.get("startMode"),
                            "baseline": slug,
                            "baselineCommit": FIXED_BASELINES[slug]["commit"],
                            "unreproducible": False,
                            "apiCallOk": True,
                            "requestedModel": llm_res.get("requestedModel") or model,
                            "upstreamResponseModel": llm_res.get("upstreamResponseModel"),
                            "finishReason": llm_res.get("finishReason"),
                            "rawResponseSha256": ent.get("rawResponseSha256"),
                            "promptTokens": llm_res.get("promptTokens"),
                            "completionTokens": llm_res.get("completionTokens"),
                            "estimatedCostUsd": llm_res.get("estimatedCostUsd"),
                            "t2ModelReqMs": llm_res.get("t2ReqMs"),
                            "t3TtftMs": llm_res.get("t3TtftMs"),
                            "t4FirstSyntaxMs": split_res.get("firstSyntaxRelMs"),
                            "t10LastTokenMs": llm_res.get("t10LastTokenMs"),
                            "syntaxMetrics": syntax_stats,
                            "browserExecutionStatus": "PRECHECK_REJECTED",
                            "browserExecutionDetail": (
                                f"Rejected before browser execution: realComponentNestingDepth={real_depth} "
                                f"> threshold={args.precheck_max_depth} (utf8Bytes={syntax_stats['utf8ByteCount']})."
                            ),
                            "browserMetrics": None,
                            "pageErrorCount": None,
                            "pageErrors": [],
                            "firstCompileOk": None,
                            "finalCompileOk": None,
                            "painted": None,
                            "hasUiBlock": True,
                            "firstInteractiveUiMs": "UNKNOWN",
                            "semanticTrace": {},
                            "screenshots": [],
                        }
                    )
                    print(
                        f"[REPLAY {idx_item}/{total_items}] [{slug}][rep={rep}][{tid}] PRECHECK_REJECTED (depth={real_depth})",
                        flush=True,
                    )
                    continue

                # Default safe isolation for deep nesting (>64): run inside an isolated OS-watchdog Chromium child!
                if slug != "baseline-a" and real_depth > 64:
                    ui_frames = split_res.get("uiFrames") or []
                    n_fr = len(ui_frames)
                    if n_fr > 12:
                        mid_o = n_fr // 2
                        pick = sorted(
                            {0, 1, 2, mid_o - 1, mid_o, mid_o + 1, n_fr - 3, n_fr - 2, n_fr - 1}
                            | {int(round(k * (n_fr - 1) / 11)) for k in range(12)}
                        )
                        s_frames = [ui_frames[k]["fullSoFar"] for k in pick if 0 <= k < n_fr]
                    else:
                        s_frames = [fr["fullSoFar"] for fr in ui_frames]
                    iso = run_child_with_os_watchdog(
                        [sys.executable, str(PHASE00_SCRIPTS_DIR / "reproduce_sample67_isolated.py"), "--worker"],
                        {
                            "serverUrl": servers[slug],
                            "mode": f"replay_iso_{tid}_r{rep}",
                            "frames": s_frames,
                            "finalCode": split_res.get("finalUi"),
                            "authority": auth,
                            "displayItems": disp_items,
                        },
                        timeout_sec=args.item_timeout_sec,
                    )
                    wr = iso.get("workerResult") or {}
                    exec_status = (
                        "BROWSER_TIMEOUT"
                        if iso.get("timedOutByWatchdog")
                        else str(wr.get("executionStatus") or ("BROWSER_CRASH" if iso.get("exitCode") else "UNKNOWN"))
                    )
                    ordered_traces.append(
                        {
                            "taskId": tid,
                            "group": task["group"],
                            "hidden": task["hidden"],
                            "repetition": rep,
                            "rotationOrder": ent.get("rotationOrder"),
                            "startMode": ent.get("startMode"),
                            "baseline": slug,
                            "baselineCommit": FIXED_BASELINES[slug]["commit"],
                            "unreproducible": False,
                            "apiCallOk": True,
                            "requestedModel": llm_res.get("requestedModel") or model,
                            "upstreamResponseModel": llm_res.get("upstreamResponseModel"),
                            "finishReason": llm_res.get("finishReason"),
                            "rawResponseSha256": ent.get("rawResponseSha256"),
                            "promptTokens": llm_res.get("promptTokens"),
                            "completionTokens": llm_res.get("completionTokens"),
                            "estimatedCostUsd": llm_res.get("estimatedCostUsd"),
                            "t2ModelReqMs": llm_res.get("t2ReqMs"),
                            "t3TtftMs": llm_res.get("t3TtftMs"),
                            "t4FirstSyntaxMs": split_res.get("firstSyntaxRelMs"),
                            "t10LastTokenMs": llm_res.get("t10LastTokenMs"),
                            "syntaxMetrics": syntax_stats,
                            "browserExecutionStatus": exec_status,
                            "browserExecutionDetail": (
                                f"Isolated Chromium child under {args.item_timeout_sec}s OS watchdog: "
                                f"status={exec_status}, wallClockMs={iso.get('wallClockMs')}, "
                                f"peakRssMb={iso.get('peakProcessTreeRssMb')}, realDepth={real_depth}."
                            ),
                            "isolatedWatchdogEvidence": {
                                "wallClockMs": iso.get("wallClockMs"),
                                "watchdogTimeoutSec": iso.get("watchdogTimeoutSec"),
                                "timedOutByWatchdog": iso.get("timedOutByWatchdog"),
                                "peakProcessTreeRssMb": iso.get("peakProcessTreeRssMb"),
                                "exitCode": iso.get("exitCode"),
                                "lastCompletedCheckpoint": iso.get("lastCompletedCheckpoint"),
                                "stalledDuringStage": iso.get("stalledDuringStage"),
                                "stageCheckpoints": iso.get("stageCheckpoints") or [],
                            },
                            "browserMetrics": wr.get("metrics") if wr else None,
                            "pageErrorCount": wr.get("pageErrorCount") if wr else None,
                            "pageErrors": wr.get("pageErrors") or [],
                            "firstCompileOk": None if iso.get("timedOutByWatchdog") else bool(wr.get("framesCompleted")),
                            "finalCompileOk": None,
                            "painted": False if iso.get("timedOutByWatchdog") else bool((wr.get("domInfo") or {}).get("rendererChildCount")),
                            "hasUiBlock": True,
                            "firstInteractiveUiMs": "UNKNOWN",
                            "semanticTrace": {},
                            "screenshots": [],
                        }
                    )
                    print(
                        f"[REPLAY {idx_item}/{total_items}] [{slug}][rep={rep}][{tid}] "
                        f"ISOLATED_WATCHDOG={exec_status} ({iso.get('wallClockMs')}ms)",
                        flush=True,
                    )
                    continue

                pages[slug].bring_to_front()
                b_ver = bench_mod.verify_live_output_in_browser(
                    pages[slug],
                    slug,
                    task,
                    rep,
                    split_res,
                    auth,
                    disp_items,
                    capture_screenshots=not args.no_screenshots,
                )
                sem = b_ver.get("semanticTrace") or {}
                first_inter_ms: Any = "UNKNOWN"
                for st in sem.get("steps") or []:
                    etp = st.get("eventToPaintMs")
                    if isinstance(etp, (int, float)):
                        first_inter_ms = etp
                        break

                ordered_traces.append(
                    {
                        "taskId": tid,
                        "group": task["group"],
                        "hidden": task["hidden"],
                        "repetition": rep,
                        "rotationOrder": ent.get("rotationOrder"),
                        "startMode": ent.get("startMode"),
                        "baseline": slug,
                        "baselineCommit": FIXED_BASELINES[slug]["commit"],
                        "unreproducible": False,
                        "apiCallOk": True,
                        "requestedModel": llm_res.get("requestedModel") or model,
                        "upstreamResponseModel": llm_res.get("upstreamResponseModel"),
                        "finishReason": llm_res.get("finishReason"),
                        "rawResponseSha256": ent.get("rawResponseSha256"),
                        "promptTokens": llm_res.get("promptTokens"),
                        "completionTokens": llm_res.get("completionTokens"),
                        "estimatedCostUsd": llm_res.get("estimatedCostUsd"),
                        "t2ModelReqMs": llm_res.get("t2ReqMs"),
                        "t3TtftMs": llm_res.get("t3TtftMs"),
                        "t4FirstSyntaxMs": split_res.get("firstSyntaxRelMs"),
                        "t10LastTokenMs": llm_res.get("t10LastTokenMs"),
                        "browserExecutionStatus": b_ver["browserExecutionStatus"],
                        "browserExecutionDetail": b_ver["browserExecutionDetail"],
                        "browserMetrics": b_ver["browserMetrics"],
                        "pageErrorCount": len(b_ver["pageErrors"]),
                        "pageErrors": b_ver["pageErrors"],
                        "hasUiBlock": b_ver["hasUiBlock"],
                        "painted": b_ver["painted"],
                        "firstCompileOk": b_ver["firstCompileOk"],
                        "finalCompileOk": b_ver["finalCompileOk"],
                        "unnecessaryUiEmitted": b_ver["unnecessaryUiEmitted"],
                        "leakedSecondFenceToTail": b_ver["leakedSecondFenceToTail"],
                        "firstInteractiveUiMs": first_inter_ms,
                        "traceSchemaVersion": TRACE_SCHEMA_VERSION,
                        "semanticTrace": sem,
                        "screenshots": b_ver["screenshots"],
                    }
                )
                print(
                    f"[REPLAY {idx_item}/{total_items}] [{slug}][rep={rep}][{tid}] "
                    f"exec={b_ver['browserExecutionStatus']} painted={b_ver['painted']} "
                    f"prelimStatus={b_ver['status']}",
                    flush=True,
                )

            browser.close()
    finally:
        _kill_process_tree(server_proc.pid)
        err_log.close()
        try:
            err_log_path.unlink(missing_ok=True)
        except OSError:
            pass

    _write_jsonl(traces_path, ordered_traces)
    manifest["replayTracesSha256"] = sha256_text_file_lf(traces_path)
    manifest["replayTraceCount"] = len(ordered_traces)
    manifest["traceSchemaVersion"] = TRACE_SCHEMA_VERSION
    manifest["replayedAtUtc"] = datetime.now(timezone.utc).isoformat()
    write_json(manifest_path, manifest)
    print(
        f"[REPLAY_DONE] {len(ordered_traces)} replay traces written to {traces_path} "
        f"(sha256={manifest['replayTracesSha256'][:12]}...)",
        flush=True,
    )

    if args.stage in ("all", "replay"):
        # Always run Stage 3 evaluate right after replay when stage=="all",
        # and also keep Stage 3 cleanly callable standalone via `--stage evaluate`
        if args.stage == "all":
            run_stage_evaluate(run_dir=run_dir, tasks=tasks, manifest=manifest)
    return 0


# Preserve backwards-compatible symbol name imported by run_live_model_benchmarks.py
run_two_stage_main = run_three_stage_main
