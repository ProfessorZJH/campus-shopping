#!/usr/bin/env python3
"""
Phase 05 Real Chromium End-to-End Acceptance & Fault Injection Suite.

IMPORTANT: This E2E script explicitly runs against `providerMode: "mock"`
(DeterministicMockStreamProvider, clearly badged "MOCK TEST (NOT LIVE LLM)" in the UI).
Live LLM testing is kept strictly separate in `scripts/eval-phase05-live.mjs`.

Covers:
1. Unconfigured live guard (refuses silent mock fallback -> PROVIDER_UNCONFIGURED)
2. Explicit mock conversational generation (Scenario A dorm budget) + mid-stream interaction
3. Normal prose Q&A (Scenario H — no forced UI)
4. Dual independent calculators + linked chart (Scenario G)
5. Mid-stream network disconnect + automatic resume (resumed >= 1, completes cleanly)
6. Duplicate SSE events deduplicated cleanly (`dupDropped >= 1`)
7. Missing delta gap recovery (`reconnects >= 1`, completes cleanly)
8. Syntax error + bounded auto-repair (`Repairs: 1`, completes cleanly)
9. Security rejection (`COMPILER_SECURITY_REJECT`, zero auto-repair bypass)
10. Provider timeout & HTTP 429 rate limit surfaced clearly
11. Stop / Cancel button aborts slow stream (`CANCELLED`)
12. Developer debug panel separation & screenshots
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
SHOT_DIR = REPO_DIR / "docs" / "architecture" / "genui-rebuild-phase-05" / "screenshots"
REPORT_PATH = REPO_DIR / "var" / "verify" / "genui-rebuild-phase05" / "phase05-e2e-results.json"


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
    raise RuntimeError(f"Server did not start at {url}")


def main() -> int:
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)

    port = pick_port()
    url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env["GENUI_COMPILE_PORT"] = str(port)
    env["GENUI_COMPILE_HOST"] = "127.0.0.1"
    # Ensure unconfigured live guard is testable deterministically
    for k in ("GENUI_LLM_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "LLM_API_KEY"):
        env.pop(k, None)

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
            # Filter expected HTTP 4xx/5xx console noise from deliberate error-mode tests
            page.on(
                "console",
                lambda m: console_errors.append(m.text)
                if m.type == "error" and "Failed to load resource" not in m.text
                else None,
            )
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(f"{url}/?view=chat", wait_until="domcontentloaded")
            page.get_by_test_id("chat-workbench").wait_for(state="visible", timeout=15000)

            # 1. Verify honest UNCONFIGURED live guard (NO silent fallback to mock!)
            badge_text = page.get_by_test_id("provider-badge").inner_text()
            page.get_by_test_id("chat-input").fill("Test live unconfigured")
            page.get_by_test_id("btn-send-chat").click()
            turn1 = page.locator("article.cw-turn").last
            turn1.get_by_test_id("turn-error").wait_for(state="visible", timeout=10000)
            err_txt = turn1.get_by_test_id("turn-error").inner_text()
            results["unconfiguredGuard"] = {
                "badge": badge_text,
                "hasProviderUnconfigured": "PROVIDER_UNCONFIGURED" in err_txt,
                "passed": "UNCONFIGURED" in badge_text and "PROVIDER_UNCONFIGURED" in err_txt,
            }

            # 2. Switch EXPLICITLY to Mock Fault Test mode & run Scenario A (dorm budget)
            page.get_by_test_id("provider-mode-select").select_option("mock")
            page.get_by_test_id("mock-fault-select").select_option("none")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_a = page.locator("article.cw-turn").last
            turn_a.get_by_role("button", name="Add Lamp (1)").wait_for(state="visible", timeout=10000)
            # Interact WHILE stream may still be active
            turn_a.get_by_role("button", name="Add Lamp (1)").click()
            turn_a.locator("text=COMPLETED").wait_for(timeout=15000)
            turn_a.locator("text=Add Lamp (2)").wait_for(timeout=10000)
            page.screenshot(path=str(SHOT_DIR / "01-chat-workbench-dorm-budget.png"))
            results["dormBudgetMock"] = {
                "lampIncremented": "Add Lamp (2)" in turn_a.inner_text(),
                "badgeShowsMock": "MOCK TEST" in page.get_by_test_id("provider-badge").inner_text(),
                "debugHasSource": "Dorm Opening Budget" in page.get_by_test_id("debug-panel").inner_text(),
                "passed": "Add Lamp (2)" in turn_a.inner_text() and "MOCK TEST" in page.get_by_test_id("provider-badge").inner_text(),
            }

            # 3. Scenario G: dual independent counters + chart
            page.get_by_test_id("quick-mixed_dual_calc").click()
            turn_g = page.locator("article.cw-turn").last
            turn_g.locator("text=COMPLETED").wait_for(timeout=15000)
            turn_g.get_by_role("button", name="Add Coffee").click()
            page.wait_for_timeout(150)
            tg_txt = turn_g.inner_text()
            page.screenshot(path=str(SHOT_DIR / "02-chat-dual-calc-chart.png"))
            results["dualCalcChartMock"] = {
                "coffee2": "Coffee: 2" in tg_txt,
                "notebookStill1": "Notebook: 1" in tg_txt,
                "passed": "Coffee: 2" in tg_txt and "Notebook: 1" in tg_txt,
            }

            # 4. Scenario H: plain Q&A (no forced UI controls)
            page.get_by_test_id("quick-plain_qa").click()
            turn_h = page.locator("article.cw-turn").last
            turn_h.locator("text=COMPLETED").wait_for(timeout=15000)
            controls_count = turn_h.locator(".genui-host button, .genui-host input, .genui-host select").count()
            results["plainQaNoForcedUi"] = {
                "interactiveControls": controls_count,
                "passed": controls_count == 0 and "Incremental compilation" in turn_h.inner_text(),
            }

            # 5. Fault: mid_disconnect + automatic resume
            page.get_by_test_id("mock-fault-select").select_option("mid_disconnect")
            page.get_by_test_id("quick-compound_interest").click()
            turn_disc = page.locator("article.cw-turn").last
            turn_disc.locator("text=COMPLETED").wait_for(timeout=20000)
            resumed_tag = turn_disc.get_by_test_id("turn-reconnects").inner_text() if turn_disc.get_by_test_id("turn-reconnects").count() > 0 else ""
            page.screenshot(path=str(SHOT_DIR / "03-chat-mid-disconnect-resumed.png"))
            results["faultMidDisconnect"] = {
                "resumedTag": resumed_tag,
                "passed": "Resumed" in resumed_tag,
            }

            # 6. Fault: duplicate_events deduplicated cleanly
            page.get_by_test_id("mock-fault-select").select_option("duplicate_events")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_dup = page.locator("article.cw-turn").last
            turn_dup.locator("text=COMPLETED").wait_for(timeout=15000)
            dbg_dup = page.get_by_test_id("debug-panel").inner_text()
            results["faultDuplicateEvents"] = {
                "passed": "dupDropped=0" not in dbg_dup and "dupDropped=" in dbg_dup,
            }

            # 7. Fault: missing_delta gap recovery
            page.get_by_test_id("mock-fault-select").select_option("missing_delta")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_gap = page.locator("article.cw-turn").last
            turn_gap.locator("text=COMPLETED").wait_for(timeout=15000)
            results["faultMissingDelta"] = {
                "passed": turn_gap.get_by_test_id("turn-reconnects").count() > 0,
            }

            # 8. Fault: syntax error + bounded auto-repair
            page.get_by_test_id("mock-fault-select").select_option("bad_syntax_then_repair")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_rep = page.locator("article.cw-turn").last
            turn_rep.locator("text=COMPLETED").wait_for(timeout=15000)
            turn_rep.locator("text=Recovered Calculator").wait_for(timeout=10000)
            results["faultAutoRepair"] = {
                "hasRepairsBadge": turn_rep.get_by_test_id("turn-repairs").count() > 0,
                "passed": turn_rep.get_by_test_id("turn-repairs").count() > 0 and "Recovered Calculator" in turn_rep.inner_text(),
            }

            # 9. Fault: security reject (NO repair bypass!)
            page.get_by_test_id("mock-fault-select").select_option("forbidden_code")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_sec = page.locator("article.cw-turn").last
            turn_sec.get_by_test_id("turn-status").filter(has_text="FAILED").wait_for(timeout=15000)
            results["faultSecurityReject"] = {
                "noRepairs": turn_sec.get_by_test_id("turn-repairs").count() == 0,
                "passed": "COMPILER_SECURITY_REJECT" in turn_sec.inner_text() and turn_sec.get_by_test_id("turn-repairs").count() == 0,
            }

            # 10. Fault: rate limit 429 & timeout
            page.get_by_test_id("mock-fault-select").select_option("rate_limit")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_429 = page.locator("article.cw-turn").last
            turn_429.get_by_test_id("turn-status").filter(has_text="FAILED").wait_for(timeout=10000)
            results["faultRateLimit"] = {
                "passed": "PROVIDER_RATE_LIMITED" in turn_429.inner_text(),
            }

            page.get_by_test_id("mock-fault-select").select_option("timeout")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_to = page.locator("article.cw-turn").last
            turn_to.get_by_test_id("turn-status").filter(has_text="FAILED").wait_for(timeout=10000)
            results["faultTimeout"] = {
                "passed": "PROVIDER_TIMEOUT" in turn_to.inner_text(),
            }

            # 11. Client Stop / Cancel slow generation
            page.get_by_test_id("mock-fault-select").select_option("slow")
            page.get_by_test_id("quick-dorm_budget").click()
            turn_cancel = page.locator("article.cw-turn").last
            turn_cancel.get_by_test_id("btn-stop-generation").wait_for(state="visible", timeout=10000)
            turn_cancel.get_by_test_id("btn-stop-generation").click()
            turn_cancel.get_by_test_id("turn-status").filter(has_text="CANCELLED").wait_for(timeout=10000)
            results["clientCancel"] = {
                "passed": "CANCELLED" in turn_cancel.get_by_test_id("turn-status").inner_text(),
            }

            # 12. Burst high-speed tokens + verify debug panel toggle
            page.get_by_test_id("mock-fault-select").select_option("burst")
            page.get_by_test_id("quick-mixed_dual_calc").click()
            turn_burst = page.locator("article.cw-turn").last
            turn_burst.locator("text=COMPLETED").wait_for(timeout=15000)
            page.screenshot(path=str(SHOT_DIR / "04-chat-debug-and-history.png"))
            page.get_by_test_id("toggle-debug-btn").click()
            debug_hidden = page.get_by_test_id("debug-panel").count() == 0
            results["burstAndDebugToggle"] = {
                "debugHiddenAfterToggle": debug_hidden,
                "passed": debug_hidden and "COMPLETED" in turn_burst.get_by_test_id("turn-status").inner_text(),
            }

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    all_passed = all(v.get("passed", False) for v in results.values()) and not console_errors and not page_errors
    summary = {
        "providerNotice": "All E2E tests above ran against explicit mock-test provider (DeterministicMockStreamProvider), NOT live external LLM.",
        "liveLlmStatus": "NOT_RUN (no authorized API key injected)",
        "allPassed": all_passed,
        "consoleErrors": console_errors,
        "pageErrors": page_errors,
        "scenarios": results,
    }
    REPORT_PATH.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(main())
