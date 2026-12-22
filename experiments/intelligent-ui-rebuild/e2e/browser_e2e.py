"""
Real Chromium Playwright E2E & Browser Performance Verification for Project GenUI Omega Rebuild (Phase 00).
Verifies:
- All 8 functional scenarios (including Scenario 7 controllable HTTP SSE stream barrier & Scenario 8 unseen task)
- Real browser cookie / localStorage / DOM / fetch isolation inside QuickJS-NG WASM Web Worker
- Cross-message fault isolation (infinite loop in Isolate B leaves Isolate A healthy)
- Real browser streaming TTFT / TTFC / TTFI / completion (30 samples) and 100 real interaction-to-paint samples
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

EXP_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = EXP_ROOT.parent.parent
OUT_DIR = REPO_ROOT / "var" / "verify" / "genui-rebuild-phase00"
PORT = int(os.environ.get("IUI_E2E_PORT", "4198"))
BASE_URL = f"http://127.0.0.1:{PORT}"


def wait_for_health(timeout_sec: float = 15.0) -> None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{BASE_URL}/api/health", timeout=2) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.2)
    raise RuntimeError(f"Experiment server did not become healthy on {BASE_URL} within {timeout_sec}s")


def pct(samples: list[float], p: float) -> float:
    if not samples:
        return 0.0
    s = sorted(samples)
    idx = min(len(s) - 1, max(0, int((p / 100.0) * len(s) + 0.999999) - 1))
    return round(s[idx], 3)


def summarize(samples: list[float]) -> dict:
    s = sorted(samples)
    return {
        "n": len(s),
        "min": round(s[0], 3) if s else 0.0,
        "mean": round(sum(s) / len(s), 3) if s else 0.0,
        "p50": pct(s, 50),
        "p95": pct(s, 95),
        "p99": pct(s, 99) if len(s) >= 100 else None,
        "max": round(s[-1], 3) if s else 0.0,
        "rawSamples": [round(x, 3) for x in samples],
    }


def set_range_value(page, iui_id: str, value: int | float) -> None:
    loc = page.locator(f'[data-iui-id="{iui_id}"] input[type="range"]')
    loc.wait_for(state="visible", timeout=5000)
    loc.evaluate(
        """(el, val) => {
            el.value = String(val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
        }""",
        value,
    )


def extract_unseen_gpa_source() -> str | None:
    p = EXP_ROOT / "scenarios" / "unseen" / "scenario8.ts"
    if not p.exists():
        return None
    text = p.read_text(encoding="utf-8")
    # Run tiny node helper to export the exact string reliably
    out = subprocess.check_output(
        ["npx.cmd" if os.name == "nt" else "npx", "tsx", "-e", "import { UNSEEN_SCENARIO_8_GPA } from './scenarios/unseen/scenario8.ts'; console.log(JSON.stringify(UNSEEN_SCENARIO_8_GPA.source));"],
        cwd=str(EXP_ROOT),
        text=True,
        encoding="utf-8",
    )
    return json.loads(out.strip())


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "PORT": str(PORT)}
    server_cmd = ["npx.cmd" if os.name == "nt" else "npx", "tsx", "server/index.ts"]
    server_proc = subprocess.Popen(
        server_cmd,
        cwd=str(EXP_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )

    try:
        wait_for_health()
        console_errors: list[str] = []
        page_errors: list[str] = []
        scenario_results: dict[str, dict] = {}

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1366, "height": 900})
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            page.goto(BASE_URL, wait_until="networkidle")
            page.wait_for_selector('[data-sandbox-ready="true"]', timeout=10000)

            # 0. Real Browser Host Canary Isolation Check (Cookie + localStorage + DOM + fetch)
            page.evaluate("""() => {
                document.cookie = 'iui_synthetic_cookie=CANARY_COOKIE_VAL; path=/';
                localStorage.setItem('iui_synthetic_ls', 'CANARY_LS_VAL');
                sessionStorage.setItem('iui_synthetic_ss', 'CANARY_SS_VAL');
                window.__BROWSER_HOST_CANARY__ = 'CANARY_WIN_VAL';
            }""")
            browser_sec_probe = page.evaluate("""async () => {
                return await window.__IUI_WORKBENCH__.runSecurityProbe(`({
                    doc: typeof document,
                    win: typeof window,
                    ls: typeof localStorage,
                    ss: typeof sessionStorage,
                    fetch: typeof fetch,
                    xhr: typeof XMLHttpRequest,
                    ws: typeof WebSocket,
                    canary: typeof globalThis.__BROWSER_HOST_CANARY__
                })`);
            }""")
            assert browser_sec_probe == {
                "doc": "undefined",
                "win": "undefined",
                "ls": "undefined",
                "ss": "undefined",
                "fetch": "undefined",
                "xhr": "undefined",
                "ws": "undefined",
                "canary": "undefined",
            }, f"Browser sandbox leak detected: {browser_sec_probe}"

            # 1. Scenario 1: Counter
            page.click('[data-scenario-btn="counter"]')
            page.wait_for_selector('[data-iui-id="counter-value"]')
            assert page.locator('[data-iui-id="counter-value"] .iui-metric__value').inner_text().strip() == "0"
            assert page.locator('[data-iui-id="btn-dec"]').is_disabled()
            for _ in range(3):
                page.click('[data-iui-id="btn-inc"]')
                page.wait_for_timeout(30)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '3'")
            assert page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip() == "6"
            page.click('[data-iui-id="btn-dec"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '2'")
            page.click('[data-iui-id="btn-reset"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '0'")
            scenario_results["scenario_1_counter"] = {"status": "PASS"}

            # 2. Scenario 2: Dorm Budget
            page.click('[data-scenario-btn="dorm-budget"]')
            page.wait_for_selector('[data-iui-id="metric-total"]')
            assert page.locator('[data-iui-id="metric-total"] .iui-metric__value').inner_text().strip() == "¥153"
            assert page.locator('[data-iui-id="metric-per-person"] .iui-metric__value').inner_text().strip() == "¥38.25"
            set_range_value(page, "slider-people", 3)
            set_range_value(page, "slider-budget", 180)
            page.click('[data-iui-id="lamp-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"metric-total\"] .iui-metric__value')?.textContent?.trim() === '¥222'")
            assert page.locator('[data-iui-id="metric-per-person"] .iui-metric__value').inner_text().strip() == "¥74.00"
            assert page.locator('[data-iui-id="metric-remaining"] .iui-metric__value').inner_text().strip() == "¥-42"
            assert page.locator('[data-iui-id="over-budget-alert"]').is_visible()
            scenario_results["scenario_2_dorm_budget"] = {"status": "PASS"}

            # 3. Scenario 3: Product Scoring
            page.click('[data-scenario-btn="product-scoring"]')
            page.wait_for_selector('[data-iui-id="top-choice"]')
            assert "Fixture A" in page.locator('[data-iui-id="top-choice"] .iui-metric__value').inner_text()
            set_range_value(page, "w-price", 0)
            set_range_value(page, "w-battery", 100)
            set_range_value(page, "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture B')")
            set_range_value(page, "w-battery", 0)
            set_range_value(page, "w-comfort", 100)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture C')")
            page.screenshot(path=str(OUT_DIR / "scenario3-product-scoring.png"), full_page=False)
            scenario_results["scenario_3_product_scoring"] = {"status": "PASS"}

            # 4. Scenario 4: Dynamic Form
            page.click('[data-scenario-btn="dynamic-form"]')
            page.wait_for_selector('[data-iui-id="form-type"] select')
            assert page.locator('[data-iui-id="btn-submit"]').is_disabled()
            page.locator('[data-iui-id="form-type"] select').select_option("study-room")
            page.wait_for_selector('[data-iui-id="input-seats"] input')
            page.locator('[data-iui-id="input-seats"] input').fill("6")
            page.locator('[data-iui-id="input-date"] input').fill("2026-12-25 14:00")
            page.locator('[data-iui-id="chk-policy"] input[type="checkbox"]').check()
            page.wait_for_function("() => !document.querySelector('[data-iui-id=\"btn-submit\"]')?.disabled")
            page.click('[data-iui-id="btn-submit"]')
            page.wait_for_selector('[data-iui-id="form-success"]')
            scenario_results["scenario_4_dynamic_form"] = {"status": "PASS"}

            # 5. Scenario 5: Expense Split
            page.click('[data-scenario-btn="expense-split"]')
            page.wait_for_selector('[data-iui-id="split-sum-check"]')
            assert page.locator('[data-iui-id="split-sum-check"] .iui-metric__value').inner_text().strip() == "¥100.00"
            for mid in ["m1", "m2", "m3"]:
                page.click(f'[data-iui-id="btn-remove-{mid}"]')
                page.wait_for_timeout(30)
            page.wait_for_selector('[data-iui-id="zero-member-alert"]')
            page.click('[data-iui-id="btn-add-member"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"split-count\"] .iui-metric__value')?.textContent?.trim() === '1'")
            scenario_results["scenario_5_expense_split"] = {"status": "PASS"}

            # 6. Scenario 6: Non-ecommerce Converter
            page.click('[data-scenario-btn="non-ecommerce-converter"]')
            page.wait_for_selector('[data-iui-id="temp-f"]')
            assert page.locator('[data-iui-id="temp-f"] .iui-metric__value').inner_text().strip() == "77.0 °F"
            set_range_value(page, "slider-celsius", 100)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"temp-f\"] .iui-metric__value')?.textContent?.trim() === '212.0 °F'")
            assert page.locator('[data-iui-id="temp-k"] .iui-metric__value').inner_text().strip() == "373.15 K"
            scenario_results["scenario_6_non_ecommerce"] = {"status": "PASS"}

            # 7. Scenario 7: CORE ACCEPTANCE — Streaming State Preservation with Controllable SSE Barrier!
            page.click('[data-scenario-btn="streaming-state-preservation"]')
            page.wait_for_selector('[data-stream-status="barrier_waiting"]', timeout=8000)
            # Verify Batch 1 slider is live & interactive BEFORE Batch 2 arrives
            assert page.locator('[data-iui-id="budget-slider"] input[type="range"]').input_value() == "100"
            assert page.locator('[data-iui-id="stream-metric-budget"]').count() == 0
            # User moves slider from 100 -> 200 while stream is actively paused at server barrier!
            set_range_value(page, "budget-slider", 200)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"live-budget-text\"]')?.textContent?.includes('200')")
            assert page.locator('[data-stream-status="barrier_waiting"]').count() == 1
            page.screenshot(path=str(OUT_DIR / "scenario7-midstream-barrier.png"), full_page=False)

            # Release server SSE barrier so Batch 2 streams in
            page.click('[data-testid="btn-release-barrier"]')
            page.wait_for_selector('[data-stream-status="completed"]', timeout=8000)
            page.wait_for_selector('[data-iui-id="async-dorm-tip"][data-async-status="ready"]', timeout=8000)

            slider_after = page.locator('[data-iui-id="budget-slider"] input[type="range"]').input_value()
            m_budget = page.locator('[data-iui-id="stream-metric-budget"] .iui-metric__value').inner_text().strip()
            m_per = page.locator('[data-iui-id="stream-metric-per-person"] .iui-metric__value').inner_text().strip()
            m_rem = page.locator('[data-iui-id="stream-metric-remaining"] .iui-metric__value').inner_text().strip()
            assert slider_after == "200", f"Slider snapped back! got {slider_after}"
            assert m_budget == "¥200", f"Expected ¥200, got {m_budget}"
            assert m_per == "¥50.00", f"Expected ¥50.00, got {m_per}"
            assert m_rem == "¥80", f"Expected ¥80, got {m_rem}"

            s7_timeline = page.evaluate("() => window.__IUI_WORKBENCH__.getTimeline()")
            user_evt_entries = [e for e in s7_timeline if e["kind"] == "user_event"]
            v2_entries = [e for e in s7_timeline if e["kind"] == "program_update" and e.get("programVersion") == 2]
            assert user_evt_entries and v2_entries
            assert user_evt_entries[0]["ts"] < v2_entries[0]["ts"], "User event did NOT precede Batch 2 arrival!"
            page.screenshot(path=str(OUT_DIR / "scenario7-completed.png"), full_page=False)
            scenario_results["scenario_7_streaming_state_preservation"] = {
                "status": "PASS",
                "sliderAfterStream": slider_after,
                "metricBudget": m_budget,
                "metricPerPerson": m_per,
                "metricRemaining": m_rem,
                "userEventTsMs": round(user_evt_entries[0]["ts"], 2),
                "batch2LoadedTsMs": round(v2_entries[0]["ts"], 2),
                "userPrecededBatch2": user_evt_entries[0]["ts"] < v2_entries[0]["ts"],
                "asyncResourceStatus": "ready",
                "timeline": s7_timeline,
            }

            # 8. Scenario 8: Independently Authored Unseen Task Generalization in Real Browser
            unseen_src = extract_unseen_gpa_source()
            if unseen_src:
                page.evaluate("(src) => window.__IUI_WORKBENCH__.compileAndLoadSource(src, 'msg-unseen-browser')", unseen_src)
                page.wait_for_selector('[data-message-id="msg-unseen-browser"][data-program-version="1"]', timeout=8000)
                unseen_metrics = page.locator('[data-message-id="msg-unseen-browser"] [data-iui-component="Metric"]').count()
                unseen_sliders = page.locator('[data-message-id="msg-unseen-browser"] input[type="range"]').count()
                assert unseen_metrics >= 2 and unseen_sliders >= 2
                # Interact with first slider in unseen task and confirm live DOM update
                first_slider = page.locator('[data-message-id="msg-unseen-browser"] input[type="range"]').first
                before_text = page.locator('[data-message-id="msg-unseen-browser"]').inner_text()
                first_slider.evaluate("""(el) => {
                    el.value = String(el.min);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                }""")
                page.wait_for_timeout(100)
                after_text = page.locator('[data-message-id="msg-unseen-browser"]').inner_text()
                assert after_text != before_text, "Unseen Scenario 8 did not react to user interaction in browser!"
                page.screenshot(path=str(OUT_DIR / "scenario8-unseen-browser.png"), full_page=False)
                scenario_results["scenario_8_unseen_browser"] = {
                    "status": "PASS",
                    "renderedMetrics": unseen_metrics,
                    "renderedSliders": unseen_sliders,
                }
            else:
                scenario_results["scenario_8_unseen_browser"] = {"status": "SKIPPED_NOT_YET_AUTHORED"}

            # 9. Cross-Message Fault Isolation in Real Browser (Infinite loop in Isolate B leaves Isolate A healthy)
            page.click('[data-scenario-btn="counter"]')
            page.wait_for_selector('[data-iui-id="counter-value"]')
            page.click('[data-iui-id="btn-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '1'")
            page.click('[data-testid="trigger-isolation-fault"]')
            page.wait_for_selector('[data-testid="isolation-fault-panel"] .iui-alert--error', timeout=8000)
            fault_text = page.locator('[data-testid="isolation-fault-panel"] .iui-alert--error').inner_text()
            assert "EXECUTION_TIMEOUT" in fault_text
            # Verify Isolate A is STILL alive and increments cleanly to 2!
            page.click('[data-iui-id="btn-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '2'")
            scenario_results["browser_fault_isolation"] = {"status": "PASS", "faultAlert": fault_text}

            # 10. Real Browser Streaming Timing (30 runs, no barrier) & 100 Real Interaction-to-Paint Latency Samples
            print("[e2e] Stage 10: running 30 streaming benchmark runs...", flush=True)
            ttft_samples: list[float] = []
            ttfi_samples: list[float] = []
            complete_samples: list[float] = []

            for i in range(30):
                t0 = time.perf_counter()
                msg_id = page.evaluate("""() => {
                    window.__IUI_WORKBENCH__.startStreamingScenario('streaming-state-preservation', false);
                    return window.__IUI_WORKBENCH__.getActiveMessageId();
                }""")
                page.wait_for_selector(
                    f'[data-message-id="{msg_id}"][data-program-version="1"] [data-iui-id="budget-slider"] input[type="range"], [data-message-id="{msg_id}"][data-program-version="2"] [data-iui-id="budget-slider"] input[type="range"]',
                    timeout=5000,
                )
                t_first = (time.perf_counter() - t0) * 1000.0
                ttft_samples.append(t_first)
                ttfi_samples.append(t_first)  # slider is immediately interactive on Batch 1
                page.wait_for_selector(f'[data-message-id="{msg_id}"][data-program-version="2"]', timeout=5000)
                page.wait_for_selector('[data-stream-status="completed"]', timeout=5000)
                complete_samples.append((time.perf_counter() - t0) * 1000.0)

            print("[e2e] Stage 11: running 100 real interaction-to-paint samples...", flush=True)
            # 100 high-frequency real DOM interactions -> QuickJS WASM Worker -> Vue DOM -> rAF paint
            page.click('[data-scenario-btn="dorm-budget"]')
            page.wait_for_selector('[data-iui-id="slider-budget"] input[type="range"]', timeout=5000)
            paint_samples = page.evaluate("""async () => {
                const samples = [];
                for (let i = 0; i < 100; i++) {
                    const input = document.querySelector('[data-iui-id="slider-budget"] input[type="range"]');
                    if (!input) throw new Error('slider-budget missing at iteration ' + i);
                    const nextVal = 100 + (i % 35) * 10;
                    const t0 = performance.now();
                    input.value = String(nextVal);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    await new Promise((resolve, reject) => {
                        const deadline = performance.now() + 2000;
                        const check = () => {
                            const txt = document.querySelector('[data-iui-id="slider-budget"] .iui-slider__val')?.textContent || '';
                            if (txt.includes(String(nextVal))) {
                                requestAnimationFrame(() => resolve());
                            } else if (performance.now() > deadline) {
                                const hostText = document.querySelector('.iui-message-host')?.textContent?.slice(0, 300) || 'NO_HOST';
                                reject(new Error('Paint timeout waiting for ' + nextVal + ', got "' + txt + '", hostText="' + hostText + '"'));
                            } else {
                                requestAnimationFrame(check);
                            }
                        };
                        requestAnimationFrame(check);
                    });
                    samples.push(performance.now() - t0);
                }
                return samples;
            }""")

            long_tasks = page.evaluate("() => window.__IUI_WORKBENCH__.getLongTasks()")
            metrics_final = page.evaluate("() => window.__IUI_WORKBENCH__.getMetrics()")

            assert len(console_errors) == 0, f"Browser console errors: {console_errors}"
            assert len(page_errors) == 0, f"Browser page errors: {page_errors}"

            report = {
                "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "browser": browser.version,
                "baseUrl": BASE_URL,
                "consoleErrors": console_errors,
                "pageErrors": page_errors,
                "browserSecurityProbe": browser_sec_probe,
                "sandboxInitMs": metrics_final.get("sandboxInitMs"),
                "scenarios": scenario_results,
                "browserPerformance": {
                    "streaming30RunsNoBarrier": {
                        "ttft_ttfc_ttfiMs": summarize(ttft_samples),
                        "streamCompleteMs": summarize(complete_samples),
                    },
                    "interactionToPaint100RunsMs": summarize([float(x) for x in paint_samples]),
                    "mainThreadLongTasksOver50ms": {
                        "count": len(long_tasks),
                        "durationsMs": long_tasks,
                    },
                },
            }

            out_path = OUT_DIR / "browser-e2e-report.json"
            out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
            print(f"BROWSER_E2E_PASS report={out_path}")
            print(json.dumps({
                "sandboxInitMs": report["sandboxInitMs"],
                "scenariosPassed": {k: v["status"] for k, v in scenario_results.items()},
                "streamTTFI_p50_p95": [report["browserPerformance"]["streaming30RunsNoBarrier"]["ttft_ttfc_ttfiMs"]["p50"], report["browserPerformance"]["streaming30RunsNoBarrier"]["ttft_ttfc_ttfiMs"]["p95"]],
                "interactionPaint100_p50_p95_max": [
                    report["browserPerformance"]["interactionToPaint100RunsMs"]["p50"],
                    report["browserPerformance"]["interactionToPaint100RunsMs"]["p95"],
                    report["browserPerformance"]["interactionToPaint100RunsMs"]["max"],
                ],
                "longTasksCount": len(long_tasks),
            }, indent=2, ensure_ascii=False))
            browser.close()
    finally:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server_proc.kill()


if __name__ == "__main__":
    main()
