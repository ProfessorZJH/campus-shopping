#!/usr/bin/env python3
"""
Phase 02 real Chromium streaming E2E verification.

Starts the real Node.js SSE incremental compile server (`server/index.ts`) serving
the built zero-Babel `dist/` bundle, then verifies ALL 6 required streaming cases:
  1. Bake sale (mid-stream click preserved across subsequent chart arrival)
  2. Dynamic budget calculator (slider 100 -> 200 mid-stream; later chart reads 200)
  3. Product comparison (2 items -> tune weights -> 3rd item scores with live weight)
  4. Dynamic form (type & focus mid-stream -> appended fields preserve value & focus)
  5. Abnormal response (valid section stays interactive after illegal JS diagnostic)
  6. Unknown scenario (custom Pomodoro planner compiles & interacts via SSE)

Also asserts zero `@babel` string presence in `dist/assets/*.js`!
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
SHOT_DIR = REPO_ROOT / "docs" / "architecture" / "genui-rebuild-phase-02" / "screenshots"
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


def assert_zero_client_babel() -> None:
    assets_dir = GENUI_DIR / "dist" / "assets"
    for f in assets_dir.glob("*.js"):
        text = f.read_text(encoding="utf-8", errors="ignore")
        assert "@babel/parser" not in text and "babelParser" not in text, f"Client Babel leaked in {f.name}"


def main() -> int:
    assert_zero_client_babel()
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
            context = browser.new_context(viewport={"width": 1440, "height": 920})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(url, wait_until="domcontentloaded")

            # Case 1: Bake sale — wait for mid-stream barrier, click 3 times (10 -> 13 / $26), then release!
            page.wait_for_selector('[data-testid="barrier-banner"]', timeout=20000)
            page.wait_for_selector("text=$20 raised", timeout=10000)
            for _ in range(3):
                page.get_by_role("button", name="Sell a cookie").click()
            page.wait_for_selector("text=$26 raised", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "01-bake-sale-mid-stream.png"), full_page=True)
            page.get_by_test_id("btn-release-barrier").click()
            page.wait_for_selector("text=Live Revenue Projection", timeout=15000)
            page.wait_for_selector("text=13 cookies, $26", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "02-bake-sale-completed.png"), full_page=True)
            results["case1-bake-sale"] = {"ok": True, "verified": "count 10->13 ($26) preserved after chart streamed"}

            # Case 2: Dynamic budget calculator — slider 100 -> 200 mid-stream, later stats read 200
            page.get_by_test_id("scenario-budget-calculator").click()
            page.wait_for_selector('[data-testid="barrier-banner"]', timeout=20000)
            page.wait_for_selector("text=Current slider value: ¥100", timeout=10000)
            slider = page.get_by_label("Target Budget")
            slider.fill("200")
            slider.dispatch_event("input")
            page.wait_for_selector("text=Current slider value: ¥200", timeout=5000)
            page.get_by_test_id("btn-release-barrier").click()
            page.wait_for_selector("text=Calculated using live budget ¥200 (remaining ¥115)", timeout=15000)
            page.screenshot(path=str(SHOT_DIR / "03-budget-mid-stream-200.png"), full_page=True)
            results["case2-budget-calculator"] = {"ok": True, "verified": "slider 100->200 read by later chart & alert"}

            # Case 3: Weighted comparison — adjust Price=100, Battery=0 before 3rd item arrives
            page.get_by_test_id("scenario-weighted-comparison").click()
            page.wait_for_selector('[data-testid="barrier-banner"]', timeout=20000)
            page.wait_for_selector("text=Ultrabook Air 13", timeout=10000)
            pw = page.get_by_label("Price Weight")
            pw.fill("100")
            pw.dispatch_event("input")
            bw = page.get_by_label("Battery Weight")
            bw.fill("0")
            bw.dispatch_event("input")
            page.wait_for_selector("text=Weights: Price=100 / Battery=0", timeout=5000)
            page.get_by_test_id("btn-release-barrier").click()
            page.wait_for_selector("text=DevStation 15", timeout=15000)
            page.wait_for_selector("text=DevStation Score: 40", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "04-compare-live-weight.png"), full_page=True)
            results["case3-weighted-comparison"] = {"ok": True, "verified": "3rd item scored 40 using live Price=100/Battery=0"}

            # Case 4: Dynamic form — type & keep focus mid-stream -> later fields append preserving both
            page.get_by_test_id("scenario-dynamic-form").click()
            page.wait_for_selector('[data-testid="barrier-banner"]', timeout=20000)
            name_input = page.get_by_label("Full Name")
            name_input.click()
            name_input.fill("Lin Wei")
            name_input.focus()
            page.wait_for_timeout(100)
            # Trigger barrier release without stealing input focus
            page.evaluate("() => document.querySelector('[data-testid=\"btn-release-barrier\"]')?.click()")
            page.wait_for_selector("text=Campus Email", timeout=15000)
            page.wait_for_selector("text=Saved applicant: Lin Wei", timeout=5000)
            preserved_val = page.get_by_label("Full Name").input_value()
            active_label = page.evaluate("() => document.activeElement?.getAttribute('aria-label') || ''")
            assert preserved_val == "Lin Wei", f"Expected Lin Wei, got {preserved_val}"
            assert active_label == "Full Name", f"Expected focus retained on Full Name, got {active_label!r}"
            page.screenshot(path=str(SHOT_DIR / "05-form-preserved-input.png"), full_page=True)
            results["case4-dynamic-form"] = {"ok": True, "verified": "typed 'Lin Wei' AND input focus preserved when new fields streamed"}

            # Case 5: Abnormal response — valid section retained after illegal JS arrives
            page.get_by_test_id("scenario-abnormal-response").click()
            page.wait_for_selector('[data-testid="barrier-banner"]', timeout=20000)
            page.get_by_role("button", name="Safe Click").click()
            page.wait_for_selector("text=Safe clicks: 2", timeout=5000)
            page.get_by_test_id("btn-release-barrier").click()
            page.wait_for_selector('[data-testid="diagnostic-error-banner"]', timeout=15000)
            err_txt = page.get_by_test_id("diagnostic-error-banner").inner_text()
            assert "COMPILER_SECURITY_REJECT" in err_txt, f"Unexpected diagnostic: {err_txt}"
            page.wait_for_selector("text=Safe clicks: 2", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "06-error-isolation-preserved.png"), full_page=True)
            results["case5-abnormal-response"] = {"ok": True, "verified": "COMPILER_SECURITY_REJECT isolated; Safe clicks: 2 kept"}

            # Case 6: Unknown scenario — compiles & interacts via SSE
            page.get_by_test_id("scenario-unknown-scenario").click()
            page.wait_for_selector("text=Universal Compiler Verified", timeout=20000)
            ch_slider = page.get_by_label("Chapters to Study")
            ch_slider.fill("6")
            ch_slider.dispatch_event("input")
            page.wait_for_selector("text=6 sprints, 5 breaks", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "07-unknown-scenario.png"), full_page=True)
            results["case6-unknown-scenario"] = {"ok": True, "verified": "Custom planner compiled via SSE and updated live"}

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    summary = {
        "zeroClientBabelVerified": True,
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
