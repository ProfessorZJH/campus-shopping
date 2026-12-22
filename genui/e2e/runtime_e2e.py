#!/usr/bin/env python3
"""
Phase 03 real Chromium multi-message runtime E2E verification (Scenarios A–H).

Runs against the real Phase 02 Node.js SSE compile server serving the zero-Babel `dist/`
bundle and the formal Phase 03 2-lane QuickJS-NG WASM Worker scheduler.
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = GENUI_DIR.parent
SHOT_DIR = REPO_ROOT / "docs" / "architecture" / "genui-rebuild-phase-03" / "screenshots"
SHOT_DIR.mkdir(parents=True, exist_ok=True)


def pick_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_health(url: str, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url}/api/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Compile server did not become ready at {url}")


def main() -> int:
    port = pick_port()
    url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env["GENUI_COMPILE_PORT"] = str(port)
    env["GENUI_COMPILE_HOST"] = "127.0.0.1"

    proc = subprocess.Popen(
        ["node", "--import", "tsx", "server/index.ts"],
        cwd=str(GENUI_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    console_errors: list[str] = []
    page_errors: list[str] = []
    results: dict[str, dict] = {}

    try:
        wait_health(url)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 960})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(url, wait_until="domcontentloaded")

            # Scenario A: Multiple independent interactive messages side-by-side
            page.wait_for_selector("text=$20", timeout=20000)
            page.wait_for_selector("text=¥100", timeout=20000)
            page.get_by_role("button", name="Sell A").click()
            page.get_by_role("button", name="Sell A").click()
            page.wait_for_selector("text=$24", timeout=5000)
            budget_slider = page.get_by_label("Budget (B)")
            budget_slider.fill("260")
            budget_slider.dispatch_event("input")
            page.wait_for_selector("text=¥260", timeout=5000)
            page.wait_for_selector("text=$24", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "01-scenario-a-multi-message.png"), full_page=True)
            results["A-multi-message-isolation"] = {"ok": True, "verified": "A=$24 and B=¥260 independently"}

            # Scenario B: CPU timeout bomb isolated on streaming lane
            page.get_by_test_id("btn-add-timeout").click()
            page.wait_for_selector("text=EXECUTION_TIMEOUT", timeout=15000)
            page.get_by_role("button", name="Sell A").click()
            page.wait_for_selector("text=$26", timeout=5000)
            results["B-cpu-timeout-isolated"] = {"ok": True, "verified": "Timeout caught; A incremented $24->$26"}

            # Scenario C: Memory limit bomb isolated
            page.get_by_test_id("btn-add-oom").click()
            page.wait_for_selector("text=MEMORY_LIMIT_EXCEEDED", timeout=15000)
            page.wait_for_selector("text=¥260", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "02-scenario-bc-fault-isolation.png"), full_page=True)
            results["C-memory-bomb-isolated"] = {"ok": True, "verified": "OOM caught; B kept ¥260"}

            # Scenario D: Kill interactive Worker 5 CONSECUTIVE times -> every recovery restores A & B cleanly!
            recovery_runs = []
            expected_a = 26
            for i in range(5):
                target_gen = 2 + i
                page.get_by_test_id("btn-kill-worker").click()
                page.wait_for_selector(f"text=Recovered Worker gen={target_gen}", timeout=15000)
                # Confirm 0 failed restores reported in log
                log_txt = page.get_by_test_id("runtime-logs").inner_text()
                assert f"gen={target_gen}" in log_txt and "restored 2, failed 0" in log_txt, log_txt
                expected_a += 2
                page.get_by_role("button", name="Sell A").click()
                page.wait_for_selector(f"text=${expected_a}", timeout=5000)
                page.wait_for_selector("text=¥260", timeout=5000)
                recovery_runs.append({"gen": target_gen, "afterClickA": f"${expected_a}", "keptB": "¥260"})
            page.screenshot(path=str(SHOT_DIR / "03-scenario-d-worker-recovery.png"), full_page=True)
            results["D-worker-crash-recovery-5x"] = {"ok": True, "runs": recovery_runs}

            # Scenario E: Concurrent streaming feed while clicking A
            page.get_by_test_id("btn-add-stream").click()
            page.get_by_role("button", name="Sell A").click()
            page.wait_for_selector(f"text=${expected_a + 2}", timeout=5000)
            page.wait_for_selector("text=final recommendation completed", timeout=15000)
            results["E-concurrent-stream"] = {"ok": True, "verified": f"A hit ${expected_a + 2} while streaming feed completed"}

            # Scenario F: Stress 30 messages (create -> hibernate -> dispose)
            page.get_by_test_id("btn-stress-30").click()
            page.wait_for_selector("text=30 created/disposed", timeout=30000)
            stress_txt = page.get_by_test_id("stress-summary").inner_text()
            assert "peakWorkers=2" in stress_txt or "peakWorkers=1" in stress_txt, stress_txt
            page.screenshot(path=str(SHOT_DIR / "04-scenario-f-stress-30.png"), full_page=True)
            results["F-stress-30-lifecycle"] = {"ok": True, "verified": stress_txt}

            # Scenario G: Runtime error rollback + recovery
            page.get_by_test_id("btn-add-error").click()
            page.wait_for_selector("text=Safe Count: 1", timeout=15000)
            page.get_by_role("button", name="Safe Increment").click()
            page.wait_for_selector("text=Safe Count: 2", timeout=5000)
            page.get_by_role("button", name="Trigger Error").click()
            page.wait_for_selector("text=Simulated handler boom", timeout=5000)
            page.wait_for_selector("text=Safe Count: 2", timeout=5000)
            page.get_by_role("button", name="Safe Increment").click()
            page.wait_for_selector("text=Safe Count: 3", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "05-scenario-g-error-rollback.png"), full_page=True)
            results["G-runtime-error-recovery"] = {"ok": True, "verified": "Rolled back to 2, recovered to 3"}

            # Scenario H: Custom unknown card compiled via SSE server
            page.get_by_test_id("btn-add-unknown").click()
            page.wait_for_selector("text=Temperature Converter", timeout=15000)
            c_slider = page.get_by_label("Celsius")
            c_slider.fill("100")
            c_slider.dispatch_event("input")
            page.wait_for_selector("text=212 F", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "06-scenario-h-unknown-card.png"), full_page=True)
            results["H-unknown-custom-card"] = {"ok": True, "verified": "100 C -> 212 F"}

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    summary = {
        "results": results,
        "consoleErrors": console_errors,
        "pageErrors": page_errors,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if console_errors or page_errors:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
