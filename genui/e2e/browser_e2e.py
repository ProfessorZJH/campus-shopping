#!/usr/bin/env python3
"""
Phase 01 real Chromium E2E verification for the standalone GenUI Protocol Workbench.

Exercises:
- All 6 required interactive examples (Bake sale, Budget calculator, Weighted comparison,
  Knowledge quiz, Dynamic form, Parametric chart with clickable bars)
- Plain Markdown fallback
- Illegal input security rejection banner
- Protocol Inspector JSON verification
- Captures crisp screenshots to docs/architecture/genui-rebuild-phase-01/screenshots/
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

GENUI_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = GENUI_DIR.parent
SHOT_DIR = REPO_ROOT / "docs" / "architecture" / "genui-rebuild-phase-01" / "screenshots"
SHOT_DIR.mkdir(parents=True, exist_ok=True)


def pick_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url: str, timeout: float = 20.0) -> None:
    import urllib.request

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.25)
    raise RuntimeError(f"Preview server did not become ready at {url}")


def main() -> int:
    port = pick_port()
    url = f"http://127.0.0.1:{port}/"
    proc = subprocess.Popen(
        ["npx", "vite", "preview", "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
        cwd=str(GENUI_DIR),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        shell=(os.name == "nt"),
    )

    console_errors: list[str] = []
    page_errors: list[str] = []
    results: dict[str, dict] = {}

    try:
        wait_http(url)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1360, "height": 900})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(url, wait_until="networkidle")
            page.wait_for_selector("text=$20 raised", timeout=15000)

            # 1. Bake sale
            page.get_by_role("button", name="Sell a cookie").click()
            page.wait_for_selector("text=$22 raised", timeout=5000)
            for _ in range(4):
                page.get_by_role("button", name="Sell a cookie").click()
            page.wait_for_selector("text=$30 raised", timeout=5000)
            page.wait_for_selector("text=Goal milestone reached", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "01-bake-sale.png"), full_page=True)
            results["bake-sale"] = {"ok": True, "verified": "$20 -> $22 -> $30 + milestone alert"}

            # 2. Budget calculator
            page.get_by_test_id("scenario-budget-calculator").click()
            page.wait_for_selector("text=Budget Healthy", timeout=10000)
            slider = page.get_by_label("Dining & Food")
            slider.fill("2000")
            slider.dispatch_event("input")
            page.wait_for_selector("text=Over Budget Warning", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "02-budget-calculator.png"), full_page=True)
            results["budget-calculator"] = {"ok": True, "verified": "Budget Healthy -> Over Budget Warning"}

            # 3. Weighted comparison (nested local component)
            page.get_by_test_id("scenario-weighted-comparison").click()
            page.wait_for_selector("text=Weighted Study Laptop Comparison", timeout=10000)
            w_slider = page.get_by_label("Price Weight")
            w_slider.fill("100")
            w_slider.dispatch_event("input")
            page.wait_for_selector("text=Top: CampusBook 14", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "03-weighted-comparison.png"), full_page=True)
            results["weighted-comparison"] = {"ok": True, "verified": "Re-ranked live to Top: CampusBook 14"}

            # 4. Knowledge quiz
            page.get_by_test_id("scenario-knowledge-quiz").click()
            page.wait_for_selector("text=Question 1 / 3", timeout=10000)
            page.get_by_role("button", name="Inside an isolated sandbox with zero host DOM access").click()
            page.wait_for_selector("text=Correct!", timeout=5000)
            page.get_by_role("button", name="Next Question").click()
            page.wait_for_selector("text=Question 2 / 3", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "04-knowledge-quiz.png"), full_page=True)
            results["knowledge-quiz"] = {"ok": True, "verified": "Instant feedback + step advance Q1 -> Q2"}

            # 5. Dynamic form
            page.get_by_test_id("scenario-dynamic-form").click()
            page.wait_for_selector("text=Student ID", timeout=10000)
            page.get_by_label("Attendee Type").select_option("team")
            page.wait_for_selector("text=Team Size", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "05-dynamic-form.png"), full_page=True)
            results["dynamic-form"] = {"ok": True, "verified": "Conditional fields swapped Student ID -> Team Size"}

            # 6. Parametric chart (clickable bars)
            page.get_by_test_id("scenario-parametric-chart").click()
            page.wait_for_selector("text=Selected: M6", timeout=10000)
            page.locator('[data-bar-label="M2"]').click()
            page.wait_for_selector("text=Selected: M2", timeout=5000)
            page.screenshot(path=str(SHOT_DIR / "06-parametric-chart.png"), full_page=True)
            results["parametric-chart"] = {"ok": True, "verified": "Clicked M2 bar -> Selected: M2"}

            # 7. Plain Markdown fallback
            page.get_by_test_id("scenario-plain-markdown").click()
            page.wait_for_selector("text=Why Plain Markdown Still Matters", timeout=10000)
            results["plain-markdown"] = {"ok": True, "verified": "Rendered pure Markdown fallback"}

            # 8. Protocol Inspector check
            page.get_by_test_id("tab-protocol").click()
            inspector_txt = page.get_by_test_id("protocol-inspector").inner_text()
            assert '"protocolVersion": "genui-proto/1.0.0"' in inspector_txt, "Missing protocolVersion in inspector"
            page.get_by_test_id("tab-render").click()

            # 9. Illegal input security reject check
            page.get_by_test_id("btn-illegal-probe").click()
            page.wait_for_selector('[data-testid="compile-error-banner"]', timeout=5000)
            err_txt = page.get_by_test_id("compile-error-banner").inner_text()
            assert "COMPILER_SECURITY_REJECT" in err_txt, f"Unexpected banner text: {err_txt}"
            page.screenshot(path=str(SHOT_DIR / "07-illegal-input-rejected.png"), full_page=True)
            results["illegal-input"] = {"ok": True, "verified": "COMPILER_SECURITY_REJECT banner shown"}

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
