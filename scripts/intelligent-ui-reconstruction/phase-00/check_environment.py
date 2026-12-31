#!/usr/bin/env python3
"""Check local runtime, browser, worktree, and model availability for Phase 00.

Strictly redacts all credentials: records only boolean availability and upstream model IDs.
"""
from __future__ import annotations

from datetime import datetime, timezone
import platform
import shutil
import subprocess
import sys

from common import FIXED_BASELINES, RESULTS_DIR, baseline_dir, load_private_env, write_json


def _cmd_version(cmd: list[str]) -> str:
    try:
        out = subprocess.check_output(cmd, text=True, encoding="utf-8", stderr=subprocess.STDOUT)
        return out.strip().splitlines()[0]
    except Exception as exc:
        return f"UNAVAILABLE ({type(exc).__name__})"


def check_chromium() -> dict[str, object]:
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ver = browser.version
            browser.close()
        return {"available": True, "browser": "chromium", "version": ver}
    except Exception as exc:
        return {"available": False, "errorType": type(exc).__name__}


def check_openai_models(env: dict[str, str]) -> dict[str, object]:
    api_key = env.get("IUI_LLM_API_KEY") or env.get("OPENAI_API_KEY") or ""
    base_url = (env.get("IUI_LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    configured_model = env.get("IUI_LLM_MODEL") or "gpt-4.1"
    if not api_key:
        return {
            "keyPresent": False,
            "reachable": False,
            "configuredIuiModel": configured_model,
            "reason": "MISSING_OPENAI_API_KEY",
        }
    try:
        import httpx

        with httpx.Client(timeout=15.0) as client:
            resp = client.get(
                f"{base_url}/models",
                headers={"Authorization": f"Bearer {api_key}"},
            )
        if resp.status_code != 200:
            return {
                "keyPresent": True,
                "reachable": False,
                "httpStatus": resp.status_code,
                "configuredIuiModel": configured_model,
            }
        all_ids = sorted(m.get("id", "") for m in resp.json().get("data", []) if m.get("id"))
        candidate_ids = [
            mid
            for mid in all_ids
            if any(tag in mid for tag in ("gpt-4.1", "gpt-4o", "gpt-5.4", "gpt-5.3-codex"))
        ]
        return {
            "keyPresent": True,
            "reachable": True,
            "httpStatus": 200,
            "configuredIuiModel": configured_model,
            "configuredModelAvailable": configured_model in all_ids,
            "candidateModels": candidate_ids[:25],
        }
    except Exception as exc:
        return {
            "keyPresent": True,
            "reachable": False,
            "configuredIuiModel": configured_model,
            "errorType": type(exc).__name__,
        }


def main() -> int:
    env = load_private_env()
    worktree_checks = {}
    for slug in FIXED_BASELINES:
        wt = baseline_dir(slug)
        worktree_checks[slug] = {
            "exists": wt.exists(),
            "genuiEngineNodeModules": (wt / "genui-engine" / "node_modules").exists(),
            "frontendNodeModules": (wt / "frontend" / "node_modules").exists(),
        }

    report = {
        "schemaVersion": "phase00-env/1.0",
        "checkedAtUtc": datetime.now(timezone.utc).isoformat(),
        "platform": {
            "system": platform.system(),
            "release": platform.release(),
            "machine": platform.machine(),
            "python": platform.python_version(),
            "node": _cmd_version(["node", "-v"]),
            "npm": _cmd_version([shutil.which("npm") or "npm", "-v"]),
            "java": _cmd_version(["java", "-version"]),
        },
        "playwrightChromium": check_chromium(),
        "openaiApi": check_openai_models(env),
        "worktrees": worktree_checks,
    }
    write_json(RESULTS_DIR / "environment_manifest.json", report)
    print(
        f"[ENV] Python={report['platform']['python']} Node={report['platform']['node']} "
        f"Chromium={report['playwrightChromium']} OpenAI_reachable={report['openaiApi']['reachable']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
