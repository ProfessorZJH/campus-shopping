#!/usr/bin/env python3
"""
Targeted race-condition stress test for PR #148 round-2 review:
- Adds the Temperature Converter immediately while streaming (NO wait for stream finish!)
  and drags Celsius to 100 across 30 consecutive independent cards -> expects 30/30 == 212 F!
- Verifies rapid budget slider drags keep the final value (¥420).
- Verifies rapid counter clicks never drop or duplicate (exact +5 delta).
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

    temp_passes = 0
    temp_failures: list[dict] = []
    console_errors: list[str] = []
    page_errors: list[str] = []

    try:
        wait_health(url)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 960})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_selector("text=$20", timeout=20000)

            # 1. Rapid counter clicks: 5 clicks -> exact $30 (no dropped or duplicated clicks)
            for _ in range(5):
                page.get_by_role("button", name="Sell A").click()
            page.wait_for_selector("text=$30", timeout=5000)
            page.wait_for_timeout(150)
            assert "$30" in page.inner_text("body"), "Counter did not settle at exact $30"
            assert "$32" not in page.inner_text("body"), "Duplicate click detected!"

            # 2. Rapid budget slider drags -> final value ¥420
            budget = page.get_by_label("Budget (B)")
            for v in ("180", "310", "90", "420"):
                budget.fill(v)
                budget.dispatch_event("input")
            page.wait_for_selector("text=¥420", timeout=5000)

            # 3. Temperature converter mid-stream race: 30 consecutive trials (NO waiting for stream completion!)
            for trial in range(1, 31):
                page.get_by_test_id("btn-add-unknown").click()
                # Wait only for the slider to exist in DOM (still mid-stream!)
                slider = page.get_by_label("Celsius").last
                slider.wait_for(state="attached", timeout=10000)
                slider.fill("100")
                slider.dispatch_event("input")
                card = page.locator("section.p3-card").last
                try:
                    card.locator("text=212 F").wait_for(timeout=5000)
                    page.wait_for_timeout(80)
                    final_txt = card.inner_text()
                    if "212 F" in final_txt and "REVOKED_EVENT_VERSION" not in final_txt:
                        temp_passes += 1
                    else:
                        temp_failures.append({"trial": trial, "text": final_txt[:200]})
                except Exception as exc:
                    temp_failures.append({"trial": trial, "error": str(exc)})
                # Cleanly dispose to keep DOM lean across 30 trials
                card.get_by_role("button", name="Dispose").click()

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    summary = {
        "rapidClicksExact5": True,
        "rapidBudgetFinal420": True,
        "tempConverterTrials": 30,
        "tempConverterPasses": temp_passes,
        "tempConverterFailures": temp_failures,
        "consoleErrors": console_errors,
        "pageErrors": page_errors,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if temp_failures or console_errors or page_errors:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
