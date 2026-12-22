#!/usr/bin/env python3
"""
Targeted PR #149 Round-1 Review Acceptance E2E (Real Chromium):
Verifies local component instance state isolation & lifecycle end-to-end:
1. Exact repro: ItemCard A & B -> click Add A -> A=1, B=0 (click Add B twice -> A=1, B=2)
2. Reorder: Swap Order -> B=2, A=1 (state follows entity key)
3. Unmount/Remount: Toggle A off then on -> A=0 fresh, B=2 preserved
4. Worker crash & recovery: Kill interactive Worker -> click Add B -> B=3, A=0 preserved
5. 100 local ItemCard instances: click Add item-37 -> item-37=1, all 99 others remain 0,
   100/100 Row DOM refs preserved, minimal incremental patch wire bytes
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
REPO_DIR = GENUI_DIR.parent
SHOT_DIR = REPO_DIR / "docs" / "architecture" / "genui-rebuild-phase-04" / "screenshots"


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
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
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
    results: dict = {}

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

            # 1. Exact review repro: ItemCard A/B isolation + reorder + unmount/remount + crash recovery
            page.get_by_test_id("btn-p4-item-cards").click()
            card_j = page.locator("section.p3-card").last
            card_j.get_by_role("button", name="Add A").wait_for(state="visible", timeout=10000)

            card_j.get_by_role("button", name="Add A").click()
            card_j.locator("text=A=1").wait_for(timeout=10000)
            t1 = card_j.inner_text()
            results["reproAB_afterAddA"] = {
                "hasA1": "A=1" in t1,
                "hasB0": "B=0" in t1,
                "passed": "A=1" in t1 and "B=0" in t1,
            }

            card_j.get_by_role("button", name="Add B").click()
            card_j.get_by_role("button", name="Add B").click()
            card_j.locator("text=B=2").wait_for(timeout=10000)
            card_j.screenshot(path=str(SHOT_DIR / "09-scenario-j-itemcard-isolated.png"))

            # Reorder [A, B] -> [B, A]
            card_j.get_by_role("button", name="Swap Order").click()
            page.wait_for_timeout(150)
            t_swap = card_j.inner_text()
            results["reorderAB"] = {
                "bBeforeA": t_swap.find("B=2") != -1 and t_swap.find("A=1") != -1 and t_swap.find("B=2") < t_swap.find("A=1"),
                "passed": t_swap.find("B=2") != -1 and t_swap.find("A=1") != -1 and t_swap.find("B=2") < t_swap.find("A=1"),
            }

            # Unmount A then remount A -> fresh A=0, B=2 intact
            card_j.get_by_role("button", name="Toggle A").click()
            page.wait_for_timeout(150)
            t_unmount = card_j.inner_text()
            card_j.get_by_role("button", name="Toggle A").click()
            card_j.locator("text=A=0").wait_for(timeout=10000)
            t_remount = card_j.inner_text()
            results["unmountRemount"] = {
                "aRemoved": "A=" not in t_unmount and "B=2" in t_unmount,
                "aResetTo0": "A=0" in t_remount and "B=2" in t_remount,
                "passed": "A=" not in t_unmount and "A=0" in t_remount and "B=2" in t_remount,
            }

            # Worker crash recovery keeps B=2 and A=0, then Add B -> B=3
            page.get_by_test_id("btn-kill-worker").click()
            page.wait_for_timeout(500)
            card_j.get_by_role("button", name="Add B").click()
            card_j.locator("text=B=3").wait_for(timeout=10000)
            t_rec = card_j.inner_text()
            results["crashRecovery"] = {
                "hasA0": "A=0" in t_rec,
                "hasB3": "B=3" in t_rec,
                "passed": "A=0" in t_rec and "B=3" in t_rec,
            }
            card_j.get_by_role("button", name="Dispose").click()

            # 2. 100 local ItemCard instances
            page.get_by_test_id("btn-p4-item-cards-100").click()
            card_k = page.locator("section.p3-card").last
            card_k.get_by_role("button", name="Add item-37").wait_for(state="visible", timeout=15000)
            card_k.evaluate(
                """(el) => {
                    window.__p4KRows = Array.from(el.querySelectorAll('[data-iui-component="Row"]'));
                }"""
            )
            card_k.get_by_role("button", name="Add item-37").click()
            card_k.locator("text=item-37=1").wait_for(timeout=10000)
            page.wait_for_timeout(120)
            k_res = card_k.evaluate(
                """(el) => {
                    const rows = Array.from(el.querySelectorAll('[data-iui-component="Row"]'));
                    let sameRows = 0;
                    for (let i = 0; i < Math.min(rows.length, window.__p4KRows.length); i++) {
                        if (rows[i] === window.__p4KRows[i]) sameRows++;
                    }
                    const texts = Array.from(el.querySelectorAll('[data-iui-component="Text"]')).map(t => t.textContent.trim());
                    const nonZero = texts.filter(t => /^item-\\d+=\\d+$/.test(t) && !t.endsWith('=0'));
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return {
                        rowCount: rows.length,
                        sameRows,
                        nonZero,
                        reconcile: host ? host.getReconcileTelemetry() : null,
                    };
                }"""
            )
            results["itemCards100"] = {
                "rowCount": k_res["rowCount"],
                "sameRows": k_res["sameRows"],
                "nonZero": k_res["nonZero"],
                "lastKind": k_res["reconcile"]["lastKind"],
                "appliedOps": k_res["reconcile"]["appliedOps"],
                "lastWireBytes": k_res["reconcile"]["lastWireBytes"],
                "unmountedNodes": k_res["reconcile"]["unmountedNodes"],
                "passed": (
                    k_res["rowCount"] == 100
                    and k_res["sameRows"] == 100
                    and k_res["nonZero"] == ["item-37=1"]
                    and k_res["reconcile"]["lastKind"] == "patch"
                    and k_res["reconcile"]["unmountedNodes"] == 0
                ),
            }
            card_k.get_by_role("button", name="Dispose").click()

            # 3. Round-2 Repro: same key="sku1" in two different native Stack containers
            page.get_by_test_id("btn-p4-same-key-parents").click()
            card_l = page.locator("section.p3-card").last
            card_l.get_by_role("button", name="Add A").wait_for(state="visible", timeout=10000)

            card_l.get_by_role("button", name="Add A").click()
            card_l.locator("text=A=1").wait_for(timeout=10000)
            card_l.get_by_role("button", name="Toggle").click()
            page.wait_for_timeout(150)
            t_hidden = card_l.inner_text()
            card_l.get_by_role("button", name="Toggle").click()
            card_l.locator("text=A=0").wait_for(timeout=10000)
            t_restored = card_l.inner_text()
            results["sameKeyDifferentParents"] = {
                "bStayed0AfterHideA": "A=" not in t_hidden and "B=0" in t_hidden,
                "aReset0AndBStayed0": "A=0" in t_restored and "B=0" in t_restored,
                "passed": "A=" not in t_hidden and "B=0" in t_hidden and "A=0" in t_restored and "B=0" in t_restored,
            }
            card_l.get_by_role("button", name="Dispose").click()

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    all_passed = all(v.get("passed", False) for v in results.values()) and not console_errors and not page_errors
    print(json.dumps({"allPassed": all_passed, "consoleErrors": console_errors, "pageErrors": page_errors, "results": results}, indent=2, ensure_ascii=False))
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
