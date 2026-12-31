#!/usr/bin/env python3
"""Shared portable path resolution and baseline constants for Phase 00 experiments.

Never embeds machine-specific absolute paths or secrets in committed outputs.
"""
from __future__ import annotations

from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import subprocess
from typing import Any

PHASE00_SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = PHASE00_SCRIPTS_DIR.parents[2]
RESULTS_DIR = PHASE00_SCRIPTS_DIR / "results"
DOCS_PHASE00_DIR = (
    REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction" / "phase-00"
)
DOCS_ROOT_DIR = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction"

FIXED_BASELINES: dict[str, dict[str, str]] = {
    "baseline-a": {
        "id": "Baseline A",
        "slug": "baseline-a",
        "commit": "e8d8f77253b13c4e954c1ec54917f03e7c74f669",
        "shortCommit": "e8d8f772",
        "label": "Historical Self-Developed GenUI Engine (Pre-PR #163)",
        "engine": "genui-engine (MDX-like Compiler + QuickJS-NG WASM + HostReconciler)",
    },
    "baseline-b": {
        "id": "Baseline B",
        "slug": "baseline-b",
        "commit": "780e390ad857f0c40560a7056b92544972003021",
        "shortCommit": "780e390a",
        "label": "Current Mall Mainline (PR #170 / main)",
        "engine": "OpenUI Lang (@openuidev/react-lang 1.4.2 + Campus* Micro-Tools)",
    },
    "baseline-c": {
        "id": "Baseline C",
        "slug": "baseline-c",
        "commit": "db568d0a3791a05e25b9e2576ae73578848a3143",
        "shortCommit": "db568d0a",
        "label": "PR #171 Atomic Primitives & 60fps Runtime Branch",
        "engine": "OpenUI Lang (@openuidev/intelligent-ui-library 0.0.7 Atomic Primitives)",
    },
}


@lru_cache(maxsize=1)
def git_common_root() -> Path:
    """Resolve the shared git repository root even when running inside a git worktree."""
    try:
        raw = subprocess.check_output(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        ).strip()
        common_git = (REPO_ROOT / raw).resolve()
        if common_git.name == ".git":
            return common_git.parent
    except Exception:
        pass
    return REPO_ROOT


def worktrees_base_dir() -> Path:
    override = os.environ.get("PHASE00_WORKTREES_DIR", "").strip()
    if override:
        return Path(override).resolve()
    local_candidate = REPO_ROOT / "var" / "worktrees"
    if (local_candidate / "baseline-a").exists():
        return local_candidate
    shared_candidate = git_common_root() / "var" / "worktrees"
    if shared_candidate.exists():
        return shared_candidate
    return local_candidate


def baseline_dir(slug: str) -> Path:
    if slug not in FIXED_BASELINES:
        raise KeyError(f"Unknown baseline slug: {slug}")
    return worktrees_base_dir() / slug


def load_private_env() -> dict[str, str]:
    """Read local untracked .env without modifying os.environ or printing secret values."""
    candidates = [
        REPO_ROOT / ".env",
        git_common_root() / ".env",
    ]
    merged: dict[str, str] = {}
    for path in candidates:
        if path.exists():
            for raw in path.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                merged[k.strip()] = v.strip().strip('"').strip("'")
            break
    for k, v in os.environ.items():
        if k not in merged:
            merged[k] = v
    return merged


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


@lru_cache(maxsize=1)
def _sanitize_replacements() -> tuple[tuple[str, str], ...]:
    raw_roots = [
        (str(worktrees_base_dir()), "<worktrees>"),
        (str(REPO_ROOT), "<repo>"),
        (str(git_common_root()), "<git-root>"),
    ]
    replacements: list[tuple[str, str]] = []
    for raw_path, token in raw_roots:
        if not raw_path:
            continue
        fwd = raw_path.replace("\\", "/")
        bwd = raw_path.replace("/", "\\")
        replacements.append((fwd, token))
        replacements.append((bwd, token))
    return tuple(replacements)


def sanitize_for_output(obj: Any) -> Any:
    """Strip any accidental local absolute paths from serialized artifacts without touching regex/code escapes."""
    if not isinstance(obj, (str, list, dict)):
        return obj
    if isinstance(obj, str):
        out = obj
        for prefix, token in _sanitize_replacements():
            if prefix in out:
                out = out.replace(prefix, token)
        return out
    if isinstance(obj, list):
        return [sanitize_for_output(item) for item in obj]
    return {str(k): sanitize_for_output(v) for k, v in obj.items()}


def write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    clean = sanitize_for_output(payload)
    path.write_text(
        json.dumps(clean, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
