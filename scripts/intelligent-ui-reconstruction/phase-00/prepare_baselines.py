#!/usr/bin/env python3
"""Prepare and verify the three immutable Phase 00 historical baselines in isolated git worktrees.

Does NOT run git reset --hard, clean user workspaces, force-push, or rewrite history.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import subprocess
import sys

from common import FIXED_BASELINES, REPO_ROOT, RESULTS_DIR, baseline_dir, worktrees_base_dir, write_json


def _git(args: list[str], cwd=REPO_ROOT) -> str:
    return subprocess.check_output(
        ["git", *args],
        cwd=cwd,
        text=True,
        encoding="utf-8",
        stderr=subprocess.STDOUT,
    ).strip()


def prepare_all(create_missing: bool = True) -> dict[str, object]:
    base = worktrees_base_dir()
    base.mkdir(parents=True, exist_ok=True)
    records = []

    origin_main_sha = _git(["rev-parse", "origin/main"])
    for slug, spec in FIXED_BASELINES.items():
        target = baseline_dir(slug)
        expected_sha = spec["commit"]
        obj_type = _git(["cat-file", "-t", expected_sha])
        if obj_type != "commit":
            raise RuntimeError(f"Baseline {slug} SHA {expected_sha} is not a commit ({obj_type})")

        if not target.exists():
            if not create_missing:
                raise RuntimeError(f"Missing worktree {slug} at {target}")
            _git(["worktree", "add", "--detach", str(target), expected_sha])

        actual_sha = _git(["rev-parse", "HEAD"], cwd=target)
        if actual_sha != expected_sha:
            raise RuntimeError(
                f"Immutable baseline mismatch for {slug}: expected {expected_sha}, got {actual_sha}"
            )
        tracked_diff = _git(["status", "--porcelain", "--untracked-files=no"], cwd=target)
        commit_date = _git(["show", "-s", "--format=%cI", expected_sha], cwd=target)
        commit_subject = _git(["show", "-s", "--format=%s", expected_sha], cwd=target)
        records.append(
            {
                "id": spec["id"],
                "slug": slug,
                "expectedCommit": expected_sha,
                "actualCommit": actual_sha,
                "immutableMatch": actual_sha == expected_sha,
                "trackedClean": tracked_diff == "",
                "commitDate": commit_date,
                "commitSubject": commit_subject,
                "engine": spec["engine"],
                "worktreeSymbolicPath": f"<worktrees>/{slug}",
            }
        )

    manifest = {
        "schemaVersion": "phase00-baselines/1.0",
        "verifiedAtUtc": datetime.now(timezone.utc).isoformat(),
        "originMainHeadAtFreeze": origin_main_sha,
        "originMainMatchesBaselineB": origin_main_sha == FIXED_BASELINES["baseline-b"]["commit"],
        "baselines": records,
    }
    write_json(RESULTS_DIR / "baseline_manifest.json", manifest)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true", help="Do not create missing worktrees")
    args = parser.parse_args()
    manifest = prepare_all(create_missing=not args.verify_only)
    for rec in manifest["baselines"]:
        print(
            f"[OK] {rec['id']} ({rec['slug']}): {rec['actualCommit'][:8]} "
            f"clean={rec['trackedClean']} — {rec['commitSubject']}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
