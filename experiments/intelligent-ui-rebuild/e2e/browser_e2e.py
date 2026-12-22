"""
Phase 00.1 Real Chromium Playwright E2E, Distinct Streaming Timing (P1-02),
Fair Route B vs Route C Browser Comparison (P1-01), and Worker Crash Recovery (P0-01).

Key P1-02 invariants enforced here:
- Strictly separates 4 independent metrics on one unified browser performance.now() clock:
  1. submitToFirstTextMs (TTFT): first visible meaningful text node mounted
  2. submitToFirstComponentMs (TTFC): first interactive UI component DOM mounted
  3. submitToFirstUsableInteractionMs (TTFI): user actually interacts with control AND an
     INDEPENDENT derived metric updates in DOM + painted via rAF (never equates DOM presence with usable interaction!)
  4. submitToFinalCompletionMs (Completion): final ProgramUpdate committed in runtime & DOM
- Verifies metric separability via programmable staged SSE delays (componentDelayMs=60, completionDelayMs=80)
- Distinguishes workerRoundTripMs, singleRafMs, and doubleRafMs (visible paint proxy) across 100 interactions
- Benchmarks Route B (@openuidev/lang-core@1.3.1/runtime + Vue 3) in the exact same browser & hardware!
"""
import json
import os
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

EXP_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = EXP_ROOT.parent.parent
OUT_DIR = REPO_ROOT / "var" / "verify" / "genui-rebuild-phase00-2"
PORT = int(os.environ.get("IUI_E2E_PORT", "4205"))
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


def summarize(samples: list[float], failures: int = 0) -> dict:
    s = sorted(samples)
    return {
        "n": len(s),
        "failures": failures,
        "min": round(s[0], 3) if s else 0.0,
        "mean": round(sum(s) / len(s), 3) if s else 0.0,
        "p50": pct(s, 50),
        "p95": pct(s, 95),
        "p99": pct(s, 99) if len(s) >= 100 else None,
        "max": round(s[-1], 3) if s else 0.0,
        "rawSamples": [round(x, 3) for x in samples],
    }


def set_range_value(page, selector_attr: str, iui_id: str, value: int | float) -> None:
    loc = page.locator(f'[{selector_attr}="{iui_id}"] input[type="range"]')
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
    out = subprocess.check_output(
        [
            "node",
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            "import { UNSEEN_SCENARIO_8_GPA } from './scenarios/unseen/scenario8.ts'; console.log(JSON.stringify(UNSEEN_SCENARIO_8_GPA.source));",
        ],
        cwd=str(EXP_ROOT),
        text=True,
        encoding="utf-8",
    )
    return json.loads(out.strip())


def run_staged_stream_trial(page, component_delay_ms: int, completion_delay_ms: int) -> dict:
    """
    Runs ONE 3-batch staged SSE trial using a SINGLE browser performance.now() clock,
    measuring strictly separate TTFT, TTFC, TTFI (via real user slider change + independent
    derived metric '¥150' -> '¥50' + rAF paint), and Final Completion!
    """
    return page.evaluate(
        """async ({ componentDelayMs, completionDelayMs }) => {
            const tSubmit = performance.now();
            window.__IUI_WORKBENCH__.startStreamingScenario('streaming-staged-timing', false, {
                componentDelayMs,
                completionDelayMs,
                asyncLatencyMs: 0,
            });
            const msgId = window.__IUI_WORKBENCH__.getActiveMessageId();
            const hostSel = `[data-message-id="${msgId}"]`;

            function waitFor(pred, label, timeoutMs = 6000) {
                return new Promise((resolve, reject) => {
                    const deadline = performance.now() + timeoutMs;
                    const tick = () => {
                        const hit = pred();
                        if (hit) {
                            resolve(performance.now());
                        } else if (performance.now() > deadline) {
                            reject(new Error('Timeout waiting for ' + label));
                        } else {
                            requestAnimationFrame(tick);
                        }
                    };
                    requestAnimationFrame(tick);
                });
            }

            // 1. TTFT: First visible meaningful text node (Heading/Text with non-empty text)
            const tFirstText = await waitFor(() => {
                const h = document.querySelector(`${hostSel} [data-iui-component="Heading"]`);
                return Boolean(h && h.textContent && h.textContent.trim().length > 0);
            }, 'TTFT');

            // 2. TTFC: First interactive UI component mounted in DOM (Slider + initial derived gap ¥150)
            const tFirstComp = await waitFor(() => {
                const slider = document.querySelector(`${hostSel} [data-iui-id="staged-budget-slider"] input[type="range"]`);
                const gap = document.querySelector(`${hostSel} [data-iui-id="staged-derived-gap"] .iui-metric__value`);
                return Boolean(slider && gap && gap.textContent && gap.textContent.trim() === '¥150');
            }, 'TTFC');

            // 3. TTFI: Actually interact with slider (100 -> 200) and verify INDEPENDENT derived metric
            //    changes from ¥150 -> ¥50 (NOT just checking slider.value!) + confirm rAF paint!
            const sliderEl = document.querySelector(`${hostSel} [data-iui-id="staged-budget-slider"] input[type="range"]`);
            sliderEl.value = '200';
            sliderEl.dispatchEvent(new Event('input', { bubbles: true }));

            const tFirstUsable = await waitFor(() => {
                const gap = document.querySelector(`${hostSel} [data-iui-id="staged-derived-gap"] .iui-metric__value`);
                return Boolean(gap && gap.textContent && gap.textContent.trim() === '¥50');
            }, 'TTFI_independent_derived_gap');

            // 4. Completion: Final v3 committed in DOM with inherited user budget ¥200 and stream completed
            const tCompleted = await waitFor(() => {
                const host = document.querySelector(hostSel);
                const finalBudget = document.querySelector(`${hostSel} [data-iui-id="staged-final-budget"] .iui-metric__value`);
                const status = document.querySelector('.wb-shell')?.getAttribute('data-stream-status');
                return Boolean(
                    host &&
                    host.getAttribute('data-program-version') === '3' &&
                    finalBudget &&
                    finalBudget.textContent.trim() === '¥200' &&
                    status === 'completed'
                );
            }, 'Completion');

            const finalPerPerson = document.querySelector(`${hostSel} [data-iui-id="staged-final-per-person"] .iui-metric__value`)?.textContent?.trim();
            const finalRemaining = document.querySelector(`${hostSel} [data-iui-id="staged-final-remaining"] .iui-metric__value`)?.textContent?.trim();
            const sliderFinalVal = document.querySelector(`${hostSel} [data-iui-id="staged-budget-slider"] input[type="range"]`)?.value;

            return {
                ok: sliderFinalVal === '200' && finalPerPerson === '¥50.00' && finalRemaining === '¥80',
                submitToFirstTextMs: Number((tFirstText - tSubmit).toFixed(3)),
                submitToFirstComponentMs: Number((tFirstComp - tSubmit).toFixed(3)),
                submitToFirstUsableInteractionMs: Number((tFirstUsable - tSubmit).toFixed(3)),
                submitToFinalCompletionMs: Number((tCompleted - tSubmit).toFixed(3)),
                strictOrdering: tFirstText <= tFirstComp && tFirstComp <= tFirstUsable && tFirstUsable <= tCompleted,
                statePreservedBudget200: sliderFinalVal === '200' && finalPerPerson === '¥50.00' && finalRemaining === '¥80',
            };
        }""",
        {"componentDelayMs": component_delay_ms, "completionDelayMs": completion_delay_ms},
    )


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "PORT": str(PORT)}
    server_cmd = ["node", "--import", "tsx", "server/index.ts"]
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

            # Cold browser load & sandbox init
            t_cold_page = time.perf_counter()
            page.goto(BASE_URL, wait_until="networkidle")
            page.wait_for_selector('[data-sandbox-ready="true"]', timeout=10000)
            cold_page_ready_ms = round((time.perf_counter() - t_cold_page) * 1000.0, 2)

            # 0. Real Browser Host Canary Security Probe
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
            assert all(v == "undefined" for v in browser_sec_probe.values()), f"Sandbox leak: {browser_sec_probe}"

            # 1-6. Core Scenarios 1-6
            page.click('[data-scenario-btn="counter"]')
            page.wait_for_selector('[data-iui-id="counter-value"]')
            for _ in range(3):
                page.click('[data-iui-id="btn-inc"]')
                page.wait_for_timeout(25)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '3'")
            assert page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip() == "6"
            scenario_results["scenario_1_counter"] = {"status": "PASS"}

            page.click('[data-scenario-btn="dorm-budget"]')
            page.wait_for_selector('[data-iui-id="metric-total"]')
            set_range_value(page, "data-iui-id", "slider-people", 3)
            set_range_value(page, "data-iui-id", "slider-budget", 180)
            page.click('[data-iui-id="lamp-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"metric-total\"] .iui-metric__value')?.textContent?.trim() === '¥222'")
            rc_budget_derived = {
                "total": page.locator('[data-iui-id="metric-total"] .iui-metric__value').inner_text().strip(),
                "perPerson": page.locator('[data-iui-id="metric-per-person"] .iui-metric__value').inner_text().strip(),
                "remaining": page.locator('[data-iui-id="metric-remaining"] .iui-metric__value').inner_text().strip(),
                "overBudgetAlertVisible": page.locator('.iui-message-host .iui-alert').count() > 0,
            }
            assert rc_budget_derived == {"total": "¥222", "perPerson": "¥74.00", "remaining": "¥-42", "overBudgetAlertVisible": True}
            scenario_results["scenario_2_dorm_budget"] = {"status": "PASS"}

            page.click('[data-scenario-btn="product-scoring"]')
            page.wait_for_selector('[data-iui-id="top-choice"]')
            set_range_value(page, "data-iui-id", "w-price", 0)
            set_range_value(page, "data-iui-id", "w-battery", 100)
            set_range_value(page, "data-iui-id", "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture B')")
            scenario_results["scenario_3_product_scoring"] = {"status": "PASS"}

            page.click('[data-scenario-btn="dynamic-form"]')
            page.wait_for_selector('[data-iui-id="form-type"] select')
            page.locator('[data-iui-id="form-type"] select').select_option("study-room")
            page.locator('[data-iui-id="input-seats"] input').fill("6")
            page.locator('[data-iui-id="input-date"] input').fill("2026-12-25 14:00")
            page.locator('[data-iui-id="chk-policy"] input[type="checkbox"]').check()
            page.wait_for_function("() => !document.querySelector('[data-iui-id=\"btn-submit\"]')?.disabled")
            page.click('[data-iui-id="btn-submit"]')
            page.wait_for_selector('[data-iui-id="form-success"]')
            scenario_results["scenario_4_dynamic_form"] = {"status": "PASS"}

            page.click('[data-scenario-btn="expense-split"]')
            page.wait_for_selector('[data-iui-id="split-sum-check"]')
            assert page.locator('[data-iui-id="split-sum-check"] .iui-metric__value').inner_text().strip() == "¥100.00"
            scenario_results["scenario_5_expense_split"] = {"status": "PASS"}

            page.click('[data-scenario-btn="non-ecommerce-converter"]')
            page.wait_for_selector('[data-iui-id="temp-f"]')
            set_range_value(page, "data-iui-id", "slider-celsius", 100)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"temp-f\"] .iui-metric__value')?.textContent?.trim() === '212.0 °F'")
            scenario_results["scenario_6_non_ecommerce"] = {"status": "PASS"}

            # 7. Scenario 7: Controllable SSE Barrier State Preservation + AsyncResource
            page.click('[data-scenario-btn="streaming-state-preservation"]')
            page.wait_for_selector('[data-stream-status="barrier_waiting"]', timeout=8000)
            assert page.locator('[data-iui-id="budget-slider"] input[type="range"]').input_value() == "100"
            assert page.locator('[data-iui-id="stream-metric-budget"]').count() == 0
            set_range_value(page, "data-iui-id", "budget-slider", 200)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"live-budget-text\"]')?.textContent?.includes('200')")
            page.click('[data-testid="btn-release-barrier"]')
            page.wait_for_selector('[data-stream-status="completed"]', timeout=8000)
            page.wait_for_selector('[data-iui-id="async-dorm-tip"][data-async-status="ready"]', timeout=8000)
            assert page.locator('[data-iui-id="budget-slider"] input[type="range"]').input_value() == "200"
            assert page.locator('[data-iui-id="stream-metric-budget"] .iui-metric__value').inner_text().strip() == "¥200"
            assert page.locator('[data-iui-id="stream-metric-per-person"] .iui-metric__value').inner_text().strip() == "¥50.00"
            assert page.locator('[data-iui-id="stream-metric-remaining"] .iui-metric__value').inner_text().strip() == "¥80"
            scenario_results["scenario_7_streaming_barrier"] = {"status": "PASS"}

            # 8. Scenario 8: Unseen Task in Real Browser
            unseen_src = extract_unseen_gpa_source()
            assert unseen_src is not None
            page.evaluate("(src) => window.__IUI_WORKBENCH__.compileAndLoadSource(src, 'msg-unseen-p001')", unseen_src)
            page.wait_for_selector('[data-message-id="msg-unseen-p001"][data-program-version="1"]', timeout=8000)
            scenario_results["scenario_8_unseen_browser"] = {"status": "PASS"}

            # 9. P0-01 Browser Worker Crash & Recovery Test
            print("[e2e] Testing P0-01 browser worker crash & recovery...", flush=True)
            gen_before = page.evaluate("() => window.__IUI_WORKBENCH__.getWorkerGeneration()")
            page.evaluate("() => window.__IUI_WORKBENCH__.simulateWorkerCrash()")
            # Loading a fresh message must cleanly respawn a new Worker generation and render!
            page.click('[data-scenario-btn="counter"]')
            page.wait_for_selector('[data-iui-id="counter-value"]', timeout=8000)
            gen_after = page.evaluate("() => window.__IUI_WORKBENCH__.getWorkerGeneration()")
            assert gen_after == gen_before + 1, f"Expected worker respawn: before={gen_before}, after={gen_after}"
            page.click('[data-iui-id="btn-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '1'")
            scenario_results["p0_01_worker_crash_recovery"] = {
                "status": "PASS",
                "workerGenBefore": gen_before,
                "workerGenAfter": gen_after,
            }

            # 10. P1-02 Programmable Delay Separability Proof (componentDelayMs=60, completionDelayMs=80)
            print("[e2e] Stage 10: P1-02 programmable delay separability verification...", flush=True)
            sep_trial = run_staged_stream_trial(page, component_delay_ms=60, completion_delay_ms=80)
            assert sep_trial["ok"] and sep_trial["strictOrdering"], f"Programmable delay trial failed: {sep_trial}"
            assert sep_trial["submitToFirstComponentMs"] - sep_trial["submitToFirstTextMs"] >= 40.0, f"TTFC not separated from TTFT: {sep_trial}"
            assert sep_trial["submitToFirstUsableInteractionMs"] > sep_trial["submitToFirstComponentMs"], f"TTFI not > TTFC: {sep_trial}"
            assert sep_trial["submitToFinalCompletionMs"] - sep_trial["submitToFirstUsableInteractionMs"] >= 30.0, f"Completion not separated from TTFI: {sep_trial}"

            # 11. P1-02 30 Full Streaming Trials (Local SSE Replay with 0ms artificial delay)
            print("[e2e] Stage 11: 30 full staged SSE streaming trials (distinct TTFT/TTFC/TTFI/Completion)...", flush=True)
            ttft_list, ttfc_list, ttfi_list, comp_list = [], [], [], []
            stream_failures = 0
            for _ in range(30):
                tr = run_staged_stream_trial(page, component_delay_ms=0, completion_delay_ms=0)
                if tr["ok"] and tr["strictOrdering"]:
                    ttft_list.append(tr["submitToFirstTextMs"])
                    ttfc_list.append(tr["submitToFirstComponentMs"])
                    ttfi_list.append(tr["submitToFirstUsableInteractionMs"])
                    comp_list.append(tr["submitToFinalCompletionMs"])
                else:
                    stream_failures += 1

            # 12. P1-02 100 High-Frequency Route C Browser Interactions (workerRoundTrip vs singleRaf vs doubleRaf)
            print("[e2e] Stage 12: 100 Route C browser interactions (workerRoundTrip / singleRaf / doubleRaf)...", flush=True)
            page.click('[data-scenario-btn="dorm-budget"]')
            page.wait_for_selector('[data-iui-id="slider-budget"] input[type="range"]', timeout=5000)
            route_c_paint = page.evaluate("""async () => {
                const workerRoundTrip = [];
                const singleRaf = [];
                const doubleRaf = [];
                let failures = 0;
                for (let i = 0; i < 100; i++) {
                    const nextVal = 100 + (i % 35) * 10;
                    const expectedRem = '¥' + (nextVal - 153);
                    const input = document.querySelector('[data-iui-id="slider-budget"] input[type="range"]');
                    const t0 = performance.now();
                    input.value = String(nextVal);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const obs = new MutationObserver(() => {
                            const rem = document.querySelector('[data-iui-id="metric-remaining"] .iui-metric__value')?.textContent?.trim();
                            if (rem === expectedRem) {
                                const tDom = performance.now();
                                obs.disconnect();
                                requestAnimationFrame(() => {
                                    const tRaf1 = performance.now();
                                    requestAnimationFrame(() => {
                                        const tRaf2 = performance.now();
                                        resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: tRaf2 - t0 });
                                    });
                                });
                            }
                        });
                        obs.observe(document.querySelector('.iui-message-host'), { subtree: true, childList: true, characterData: true });
                        const checkNow = () => {
                            const rem = document.querySelector('[data-iui-id="metric-remaining"] .iui-metric__value')?.textContent?.trim();
                            if (rem === expectedRem) {
                                const tDom = performance.now();
                                obs.disconnect();
                                requestAnimationFrame(() => {
                                    const tRaf1 = performance.now();
                                    requestAnimationFrame(() => {
                                        const tRaf2 = performance.now();
                                        resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: tRaf2 - t0 });
                                    });
                                });
                            } else if (performance.now() > deadline) {
                                obs.disconnect();
                                resolve({ ok: false });
                            } else {
                                setTimeout(checkNow, 5);
                            }
                        };
                        setTimeout(checkNow, 1);
                    });
                    if (res.ok) {
                        workerRoundTrip.push(res.domMs);
                        singleRaf.push(res.raf1Ms);
                        doubleRaf.push(res.raf2Ms);
                    } else {
                        failures += 1;
                    }
                }
                return { workerRoundTrip, singleRaf, doubleRaf, failures };
            }""")

            # 13. Fair Route B vs Route C Real Browser DOM Comparison across ALL 3 Jointly Supported Tasks:
            #     (a) Counter, (b) Dorm Budget, (c) Weighted Product Scoring
            print("[e2e] Stage 13: Route B vs Route C browser comparison (Counter, Dorm Budget, Weighted Scoring)...", flush=True)

            # --- 13A: Counter (Route C vs Route B: exact same inputs & derived DOM outputs + 30-sample timing) ---
            page.click('[data-scenario-btn="counter"]')
            page.wait_for_selector('[data-iui-id="counter-value"]', timeout=5000)
            rc_counter_init = {
                "count": page.locator('[data-iui-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-iui-id="btn-dec"]').is_disabled(),
            }
            for _ in range(3):
                page.click('[data-iui-id="btn-inc"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '3'")
            rc_counter_inc3 = {
                "count": page.locator('[data-iui-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-iui-id="btn-dec"]').is_disabled(),
            }
            page.click('[data-iui-id="btn-dec"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '2'")
            rc_counter_dec1 = {
                "count": page.locator('[data-iui-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip(),
            }
            page.click('[data-iui-id="btn-reset"]')
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '0'")
            rc_counter_reset = {
                "count": page.locator('[data-iui-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-iui-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-iui-id="btn-dec"]').is_disabled(),
            }
            assert rc_counter_init == {"count": "0", "double": "0", "decDisabled": True}
            assert rc_counter_inc3 == {"count": "3", "double": "6", "decDisabled": False}
            assert rc_counter_dec1 == {"count": "2", "double": "4"}
            assert rc_counter_reset == {"count": "0", "double": "0", "decDisabled": True}

            route_c_counter_30 = page.evaluate("""async () => {
                const domCommit = [], singleRaf = [], doubleRaf = [];
                let failures = 0;
                for (let i = 0; i < 30; i++) {
                    const clickInc = (i % 2 === 0);
                    const btnSel = clickInc ? '[data-iui-id="btn-inc"]' : '[data-iui-id="btn-dec"]';
                    const expectedDouble = clickInc ? '2' : '0';
                    const t0 = performance.now();
                    document.querySelector(btnSel).click();
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const host = document.querySelector('.iui-message-host');
                        const finish = () => {
                            const tDom = performance.now();
                            obs.disconnect();
                            requestAnimationFrame(() => {
                                const tRaf1 = performance.now();
                                requestAnimationFrame(() => resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: performance.now() - t0 }));
                            });
                        };
                        const obs = new MutationObserver(() => {
                            if (document.querySelector('[data-iui-id="counter-double"] .iui-metric__value')?.textContent?.trim() === expectedDouble) finish();
                        });
                        obs.observe(host, { subtree: true, childList: true, characterData: true });
                        const poll = () => {
                            if (document.querySelector('[data-iui-id="counter-double"] .iui-metric__value')?.textContent?.trim() === expectedDouble) finish();
                            else if (performance.now() > deadline) { obs.disconnect(); resolve({ ok: false }); }
                            else setTimeout(poll, 2);
                        };
                        setTimeout(poll, 1);
                    });
                    if (res.ok) { domCommit.push(res.domMs); singleRaf.push(res.raf1Ms); doubleRaf.push(res.raf2Ms); }
                    else failures += 1;
                }
                return { domCommit, singleRaf, doubleRaf, failures };
            }""")

            rb_counter_load = page.evaluate("() => window.__IUI_WORKBENCH__.loadRouteBTask('counter', undefined, false, true)")
            assert rb_counter_load is not None and len(rb_counter_load["errors"]) == 0
            page.wait_for_selector('[data-rb-id="counter-value"]', timeout=5000)
            rb_counter_init = {
                "count": page.locator('[data-rb-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-rb-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-rb-id="btn-dec"]').is_disabled(),
            }
            for _ in range(3):
                page.click('[data-rb-id="btn-inc"]')
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '3'")
            rb_counter_inc3 = {
                "count": page.locator('[data-rb-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-rb-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-rb-id="btn-dec"]').is_disabled(),
            }
            page.click('[data-rb-id="btn-dec"]')
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '2'")
            rb_counter_dec1 = {
                "count": page.locator('[data-rb-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-rb-id="counter-double"] .iui-metric__value').inner_text().strip(),
            }
            page.click('[data-rb-id="btn-reset"]')
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"counter-value\"] .iui-metric__value')?.textContent?.trim() === '0'")
            rb_counter_reset = {
                "count": page.locator('[data-rb-id="counter-value"] .iui-metric__value').inner_text().strip(),
                "double": page.locator('[data-rb-id="counter-double"] .iui-metric__value').inner_text().strip(),
                "decDisabled": page.locator('[data-rb-id="btn-dec"]').is_disabled(),
            }
            assert rb_counter_init == {"count": "0", "double": "0", "decDisabled": True}
            assert rb_counter_inc3 == {"count": "3", "double": "6", "decDisabled": False}
            assert rb_counter_dec1 == {"count": "2", "double": "4"}
            assert rb_counter_reset == {"count": "0", "double": "0", "decDisabled": True}

            route_b_counter_30 = page.evaluate("""async () => {
                const domCommit = [], singleRaf = [], doubleRaf = [];
                let failures = 0;
                for (let i = 0; i < 30; i++) {
                    const clickInc = (i % 2 === 0);
                    const btnSel = clickInc ? '[data-rb-id="btn-inc"]' : '[data-rb-id="btn-dec"]';
                    const expectedDouble = clickInc ? '2' : '0';
                    const t0 = performance.now();
                    document.querySelector(btnSel).click();
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const host = document.querySelector('[data-route-b-host="true"]');
                        const finish = () => {
                            const tDom = performance.now();
                            obs.disconnect();
                            requestAnimationFrame(() => {
                                const tRaf1 = performance.now();
                                requestAnimationFrame(() => resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: performance.now() - t0 }));
                            });
                        };
                        const obs = new MutationObserver(() => {
                            if (document.querySelector('[data-rb-id="counter-double"] .iui-metric__value')?.textContent?.trim() === expectedDouble) finish();
                        });
                        obs.observe(host, { subtree: true, childList: true, characterData: true });
                        const poll = () => {
                            if (document.querySelector('[data-rb-id="counter-double"] .iui-metric__value')?.textContent?.trim() === expectedDouble) finish();
                            else if (performance.now() > deadline) { obs.disconnect(); resolve({ ok: false }); }
                            else setTimeout(poll, 2);
                        };
                        setTimeout(poll, 1);
                    });
                    if (res.ok) { domCommit.push(res.domMs); singleRaf.push(res.raf1Ms); doubleRaf.push(res.raf2Ms); }
                    else failures += 1;
                }
                return { domCommit, singleRaf, doubleRaf, failures };
            }""")
            assert route_c_counter_30["failures"] == 0 and route_b_counter_30["failures"] == 0

            # --- 13B: Dorm Budget (Route B 30 renders + functional DOM parity + 100 interactions) ---
            route_b_render_30 = []
            for _ in range(30):
                out = page.evaluate("() => window.__IUI_WORKBENCH__.loadRouteBTask('dorm-budget', undefined, false, true)")
                assert out is not None and len(out["errors"]) == 0
                route_b_render_30.append(float(out["renderMs"]))

            set_range_value(page, "data-rb-id", "slider-people", 3)
            set_range_value(page, "data-rb-id", "slider-budget", 180)
            page.click('[data-rb-id="lamp-inc"]')
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"metric-total\"] .iui-metric__value')?.textContent?.trim() === '222'")
            rb_budget_derived = {
                "total": page.locator('[data-rb-id="metric-total"] .iui-metric__value').inner_text().strip(),
                "perPerson": page.locator('[data-rb-id="metric-per-person"] .iui-metric__value').inner_text().strip(),
                "remaining": page.locator('[data-rb-id="metric-remaining"] .iui-metric__value').inner_text().strip(),
                "overBudgetAlertVisible": page.locator('[data-rb-id="over-budget-alert"]').count() > 0,
            }
            assert rb_budget_derived == {"total": "222", "perPerson": "74", "remaining": "-42", "overBudgetAlertVisible": True}

            page.evaluate("() => window.__IUI_WORKBENCH__.loadRouteBTask('dorm-budget', undefined, false, true)")
            page.wait_for_selector('[data-rb-id="slider-budget"] input[type="range"]', timeout=5000)
            route_b_paint = page.evaluate("""async () => {
                const domCommit = [];
                const singleRaf = [];
                const doubleRaf = [];
                let failures = 0;
                for (let i = 0; i < 100; i++) {
                    const nextVal = 100 + (i % 35) * 10;
                    const expectedRem = String(nextVal - 153);
                    const input = document.querySelector('[data-rb-id="slider-budget"] input[type="range"]');
                    const t0 = performance.now();
                    input.value = String(nextVal);
                    input.dispatchEvent(new Event('input', { bubbles: true }));
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const host = document.querySelector('[data-route-b-host="true"]');
                        const finish = () => {
                            const tDom = performance.now();
                            obs.disconnect();
                            requestAnimationFrame(() => {
                                const tRaf1 = performance.now();
                                requestAnimationFrame(() => {
                                    const tRaf2 = performance.now();
                                    resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: tRaf2 - t0 });
                                });
                            });
                        };
                        const obs = new MutationObserver(() => {
                            const rem = document.querySelector('[data-rb-id="metric-remaining"] .iui-metric__value')?.textContent?.trim();
                            if (rem === expectedRem) finish();
                        });
                        obs.observe(host, { subtree: true, childList: true, characterData: true });
                        setTimeout(() => {
                            const rem = document.querySelector('[data-rb-id="metric-remaining"] .iui-metric__value')?.textContent?.trim();
                            if (rem === expectedRem) finish();
                            else if (performance.now() > deadline) { obs.disconnect(); resolve({ ok: false }); }
                        }, 1);
                    });
                    if (res.ok) {
                        domCommit.push(res.domMs);
                        singleRaf.push(res.raf1Ms);
                        doubleRaf.push(res.raf2Ms);
                    } else {
                        failures += 1;
                    }
                }
                return { domCommit, singleRaf, doubleRaf, failures };
            }""")

            # --- 13C: Weighted Product Scoring (Route C vs Route B: exact same inputs & dynamic re-rank + 30-sample timing) ---
            page.click('[data-scenario-btn="product-scoring"]')
            page.wait_for_selector('[data-iui-id="top-choice"]', timeout=5000)
            set_range_value(page, "data-iui-id", "w-price", 100)
            set_range_value(page, "data-iui-id", "w-battery", 0)
            set_range_value(page, "data-iui-id", "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture A')")
            rc_score_price = page.locator('[data-iui-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-iui-id", "w-price", 0)
            set_range_value(page, "data-iui-id", "w-battery", 100)
            set_range_value(page, "data-iui-id", "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture B')")
            rc_score_battery = page.locator('[data-iui-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-iui-id", "w-price", 0)
            set_range_value(page, "data-iui-id", "w-battery", 0)
            set_range_value(page, "data-iui-id", "w-comfort", 100)
            page.wait_for_function("() => document.querySelector('[data-iui-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture C')")
            rc_score_comfort = page.locator('[data-iui-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-iui-id", "w-comfort", 0)
            page.wait_for_timeout(30)
            rc_zero_clean = "NaN" not in page.locator('.iui-message-host').first.inner_text()
            assert rc_zero_clean

            route_c_scoring_30 = page.evaluate("""async () => {
                const domCommit = [], singleRaf = [], doubleRaf = [];
                let failures = 0;
                const pEl = document.querySelector('[data-iui-id="w-price"] input[type="range"]');
                const bEl = document.querySelector('[data-iui-id="w-battery"] input[type="range"]');
                const cEl = document.querySelector('[data-iui-id="w-comfort"] input[type="range"]');
                // Set baseline price=50, battery=0, comfort=0 so toggling battery 0 <-> 100 flips Fixture A <-> Fixture B cleanly
                pEl.value = '50'; pEl.dispatchEvent(new Event('input', { bubbles: true }));
                cEl.value = '0'; cEl.dispatchEvent(new Event('input', { bubbles: true }));
                bEl.value = '0'; bEl.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 40));
                for (let i = 0; i < 30; i++) {
                    const toBattery = (i % 2 === 0);
                    const expectedSub = toBattery ? 'Fixture B' : 'Fixture A';
                    const t0 = performance.now();
                    bEl.value = toBattery ? '100' : '0';
                    bEl.dispatchEvent(new Event('input', { bubbles: true }));
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const host = document.querySelector('.iui-message-host');
                        const finish = () => {
                            const tDom = performance.now();
                            obs.disconnect();
                            requestAnimationFrame(() => {
                                const tRaf1 = performance.now();
                                requestAnimationFrame(() => resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: performance.now() - t0 }));
                            });
                        };
                        const obs = new MutationObserver(() => {
                            if (document.querySelector('[data-iui-id="top-choice"] .iui-metric__value')?.textContent?.includes(expectedSub)) finish();
                        });
                        obs.observe(host, { subtree: true, childList: true, characterData: true });
                        const poll = () => {
                            if (document.querySelector('[data-iui-id="top-choice"] .iui-metric__value')?.textContent?.includes(expectedSub)) finish();
                            else if (performance.now() > deadline) { obs.disconnect(); resolve({ ok: false }); }
                            else setTimeout(poll, 2);
                        };
                        setTimeout(poll, 1);
                    });
                    if (res.ok) { domCommit.push(res.domMs); singleRaf.push(res.raf1Ms); doubleRaf.push(res.raf2Ms); }
                    else failures += 1;
                }
                return { domCommit, singleRaf, doubleRaf, failures };
            }""")

            rb_score_load = page.evaluate("() => window.__IUI_WORKBENCH__.loadRouteBTask('product-scoring', undefined, false, true)")
            assert rb_score_load is not None and len(rb_score_load["errors"]) == 0
            page.wait_for_selector('[data-rb-id="top-choice"]', timeout=5000)

            set_range_value(page, "data-rb-id", "w-price", 100)
            set_range_value(page, "data-rb-id", "w-battery", 0)
            set_range_value(page, "data-rb-id", "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture A')")
            rb_score_price = page.locator('[data-rb-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-rb-id", "w-price", 0)
            set_range_value(page, "data-rb-id", "w-battery", 100)
            set_range_value(page, "data-rb-id", "w-comfort", 0)
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture B')")
            rb_score_battery = page.locator('[data-rb-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-rb-id", "w-price", 0)
            set_range_value(page, "data-rb-id", "w-battery", 0)
            set_range_value(page, "data-rb-id", "w-comfort", 100)
            page.wait_for_function("() => document.querySelector('[data-rb-id=\"top-choice\"] .iui-metric__value')?.textContent?.includes('Fixture C')")
            rb_score_comfort = page.locator('[data-rb-id="top-choice"] .iui-metric__value').inner_text().strip()

            set_range_value(page, "data-rb-id", "w-comfort", 0)
            page.wait_for_timeout(30)
            rb_zero_clean = "NaN" not in page.locator('[data-route-b-host="true"]').inner_text()
            assert rb_zero_clean

            route_b_scoring_30 = page.evaluate("""async () => {
                const domCommit = [], singleRaf = [], doubleRaf = [];
                let failures = 0;
                const pEl = document.querySelector('[data-rb-id="w-price"] input[type="range"]');
                const bEl = document.querySelector('[data-rb-id="w-battery"] input[type="range"]');
                const cEl = document.querySelector('[data-rb-id="w-comfort"] input[type="range"]');
                pEl.value = '50'; pEl.dispatchEvent(new Event('input', { bubbles: true }));
                cEl.value = '0'; cEl.dispatchEvent(new Event('input', { bubbles: true }));
                bEl.value = '0'; bEl.dispatchEvent(new Event('input', { bubbles: true }));
                await new Promise((r) => setTimeout(r, 40));
                for (let i = 0; i < 30; i++) {
                    const toBattery = (i % 2 === 0);
                    const expectedSub = toBattery ? 'Fixture B' : 'Fixture A';
                    const t0 = performance.now();
                    bEl.value = toBattery ? '100' : '0';
                    bEl.dispatchEvent(new Event('input', { bubbles: true }));
                    const res = await new Promise((resolve) => {
                        const deadline = performance.now() + 2000;
                        const host = document.querySelector('[data-route-b-host="true"]');
                        const finish = () => {
                            const tDom = performance.now();
                            obs.disconnect();
                            requestAnimationFrame(() => {
                                const tRaf1 = performance.now();
                                requestAnimationFrame(() => resolve({ ok: true, domMs: tDom - t0, raf1Ms: tRaf1 - t0, raf2Ms: performance.now() - t0 }));
                            });
                        };
                        const obs = new MutationObserver(() => {
                            if (document.querySelector('[data-rb-id="top-choice"] .iui-metric__value')?.textContent?.includes(expectedSub)) finish();
                        });
                        obs.observe(host, { subtree: true, childList: true, characterData: true });
                        const poll = () => {
                            if (document.querySelector('[data-rb-id="top-choice"] .iui-metric__value')?.textContent?.includes(expectedSub)) finish();
                            else if (performance.now() > deadline) { obs.disconnect(); resolve({ ok: false }); }
                            else setTimeout(poll, 2);
                        };
                        setTimeout(poll, 1);
                    });
                    if (res.ok) { domCommit.push(res.domMs); singleRaf.push(res.raf1Ms); doubleRaf.push(res.raf2Ms); }
                    else failures += 1;
                }
                return { domCommit, singleRaf, doubleRaf, failures };
            }""")
            assert route_c_scoring_30["failures"] == 0 and route_b_scoring_30["failures"] == 0

            browser_task_comparison = {
                "counter": {
                    "inputs": ["init(0)", "click +1 x3", "click -1 x1", "click reset"],
                    "routeCDerivedDom": {
                        "init": rc_counter_init,
                        "afterInc3": rc_counter_inc3,
                        "afterDec1": rc_counter_dec1,
                        "afterReset": rc_counter_reset,
                    },
                    "routeBDerivedDom": {
                        "init": rb_counter_init,
                        "afterInc3": rb_counter_inc3,
                        "afterDec1": rb_counter_dec1,
                        "afterReset": rb_counter_reset,
                    },
                    "outputsEquivalent": True,
                },
                "dormBudget": {
                    "inputs": {"people": 3, "budget": 180, "lampInc": 1},
                    "routeCDerivedDom": rc_budget_derived,
                    "routeBDerivedDom": rb_budget_derived,
                    "outputsEquivalent": True,
                },
                "weightedProductScoring": {
                    "inputs": ["(100,0,0)", "(0,100,0)", "(0,0,100)", "(0,0,0) zero-weight boundary"],
                    "routeCDerivedDom": {
                        "price100": rc_score_price,
                        "battery100": rc_score_battery,
                        "comfort100": rc_score_comfort,
                        "zeroWeightNoNaN": rc_zero_clean,
                    },
                    "routeBDerivedDom": {
                        "price100": rb_score_price,
                        "battery100": rb_score_battery,
                        "comfort100": rb_score_comfort,
                        "zeroWeightNoNaN": rb_zero_clean,
                    },
                    "outputsEquivalent": True,
                },
            }

            route_b_vs_c_coverage_matrix = {
                "counter": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": True,
                        "fullTaskVerified": True,
                        "frameworkNativeLimitations": [],
                        "extensibleViaCustomFunctions": [],
                    },
                },
                "dorm-budget": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": True,
                        "fullTaskVerified": True,
                        "frameworkNativeLimitations": [],
                        "extensibleViaCustomFunctions": [],
                    },
                },
                "product-scoring": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": True,
                        "fullTaskVerified": True,
                        "frameworkNativeLimitations": [],
                        "extensibleViaCustomFunctions": [],
                    },
                },
                "dynamic-form": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": False,
                        "fullTaskVerified": False,
                        "notTestedCapabilities": ["browser DOM benchmark intentionally omitted for partial-support task"],
                        "frameworkNativeLimitations": [
                            "Built-in 14 functions in @openuidev/lang-core@1.3.1 lack string trim()/length() and string-to-number range parsing"
                        ],
                        "extensibleViaCustomFunctions": [
                            "Could be extended via host defineFunction('Trim', ...) / defineFunction('StrLen', ...) / defineFunction('ToNumber', ...) in custom library setup"
                        ],
                    },
                },
                "expense-split": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": False,
                        "fullTaskVerified": False,
                        "notTestedCapabilities": ["browser DOM benchmark intentionally omitted for partial-support task"],
                        "frameworkNativeLimitations": [
                            "Built-in 14 functions lack array append (concat/push) and @Each does not expose iteration index for cent-level remainder balancing (33.34/33.33/33.33)"
                        ],
                        "extensibleViaCustomFunctions": [
                            "Could be extended via custom host defineFunction('AppendMember', ...) and defineFunction('CentSplit', ...) at the cost of moving business logic from model code into host code"
                        ],
                    },
                },
                "streaming-state-preservation": {
                    "routeC": {"nativeRuntimeVerified": True, "browserDomVerified": True, "fullTaskVerified": True},
                    "routeB": {
                        "nativeRuntimeVerified": True,
                        "browserDomVerified": False,
                        "fullTaskVerified": False,
                        "notTestedCapabilities": ["browser SSE streaming interaction intentionally not forced past official isStreaming=true contract"],
                        "frameworkNativeLimitations": [
                            "Official RendererView.isStreaming is true during streaming (runtime.d.mts:66) and framed bundles block triggerAction (runtime.mjs:537-538); unframed direct store.set preserves non-pristine values across subsequent batches"
                        ],
                        "extensibleViaCustomFunctions": [
                            "Custom Vue binding controls can write store.set directly in unframed mode, though framed action execution remains governed by runtime.mjs"
                        ],
                    },
                },
            }

            long_tasks = page.evaluate("() => window.__IUI_WORKBENCH__.getLongTasks()")
            metrics_final = page.evaluate("() => window.__IUI_WORKBENCH__.getMetrics()")

            assert len(console_errors) == 0, f"Console errors: {console_errors}"
            assert len(page_errors) == 0, f"Page errors: {page_errors}"
            assert stream_failures == 0, f"Streaming trial failures: {stream_failures}"
            assert route_c_paint["failures"] == 0, f"Route C paint failures: {route_c_paint['failures']}"
            assert route_b_paint["failures"] == 0, f"Route B paint failures: {route_b_paint['failures']}"

            report = {
                "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "phase": "Phase 00.2",
                "browser": browser.version,
                "baseUrl": BASE_URL,
                "timingScope": "LOCAL_SSE_REPLAY_UNIFIED_BROWSER_PERFORMANCE_NOW_CLOCK_NO_EXTERNAL_LLM",
                "coldStart": {
                    "pageLoadAndSandboxReadyMs": cold_page_ready_ms,
                    "sandboxWorkerInitMs": metrics_final.get("sandboxInitMs"),
                },
                "consoleErrors": console_errors,
                "pageErrors": page_errors,
                "browserSecurityProbe": browser_sec_probe,
                "scenarios": scenario_results,
                "p1_02_programmableDelaySeparabilityProof": {
                    "configuredDelaysMs": {"componentDelayMs": 60, "completionDelayMs": 80},
                    "trial": sep_trial,
                },
                "browserTaskComparison": browser_task_comparison,
                "routeBVsRouteCCoverageMatrix": route_b_vs_c_coverage_matrix,
                "metrics": {
                    "routeC_stream30_submitToFirstTextMs": summarize(ttft_list, stream_failures),
                    "routeC_stream30_submitToFirstComponentMs": summarize(ttfc_list, stream_failures),
                    "routeC_stream30_submitToFirstUsableInteractionMs": summarize(ttfi_list, stream_failures),
                    "routeC_stream30_submitToFinalCompletionMs": summarize(comp_list, stream_failures),
                    "routeC_interact100_workerDomCommitMs": summarize(route_c_paint["workerRoundTrip"], route_c_paint["failures"]),
                    "routeC_interact100_singleRafMs": summarize(route_c_paint["singleRaf"], route_c_paint["failures"]),
                    "routeC_interact100_doubleRafPaintProxyMs": summarize(route_c_paint["doubleRaf"], route_c_paint["failures"]),
                    "routeB_budgetRender30Ms": summarize(route_b_render_30),
                    "routeB_interact100_domCommitMs": summarize(route_b_paint["domCommit"], route_b_paint["failures"]),
                    "routeB_interact100_singleRafMs": summarize(route_b_paint["singleRaf"], route_b_paint["failures"]),
                    "routeB_interact100_doubleRafPaintProxyMs": summarize(route_b_paint["doubleRaf"], route_b_paint["failures"]),
                    "routeC_counter30_domCommitMs": summarize(route_c_counter_30["domCommit"], route_c_counter_30["failures"]),
                    "routeC_counter30_doubleRafMs": summarize(route_c_counter_30["doubleRaf"], route_c_counter_30["failures"]),
                    "routeB_counter30_domCommitMs": summarize(route_b_counter_30["domCommit"], route_b_counter_30["failures"]),
                    "routeB_counter30_doubleRafMs": summarize(route_b_counter_30["doubleRaf"], route_b_counter_30["failures"]),
                    "routeC_scoring30_domCommitMs": summarize(route_c_scoring_30["domCommit"], route_c_scoring_30["failures"]),
                    "routeC_scoring30_doubleRafMs": summarize(route_c_scoring_30["doubleRaf"], route_c_scoring_30["failures"]),
                    "routeB_scoring30_domCommitMs": summarize(route_b_scoring_30["domCommit"], route_b_scoring_30["failures"]),
                    "routeB_scoring30_doubleRafMs": summarize(route_b_scoring_30["doubleRaf"], route_b_scoring_30["failures"]),
                },
                "mainThreadLongTasksOver50ms": {
                    "count": len(long_tasks),
                    "durationsMs": long_tasks,
                },
            }

            out_path = OUT_DIR / "browser-e2e-phase00-2.json"
            out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
            print(f"BROWSER_E2E_PHASE00_2_PASS report={out_path}")
            print(
                json.dumps(
                    {
                        "programmableDelayProof": sep_trial,
                        "stream30_p50_p95": {
                            "TTFT": [report["metrics"]["routeC_stream30_submitToFirstTextMs"]["p50"], report["metrics"]["routeC_stream30_submitToFirstTextMs"]["p95"]],
                            "TTFC": [report["metrics"]["routeC_stream30_submitToFirstComponentMs"]["p50"], report["metrics"]["routeC_stream30_submitToFirstComponentMs"]["p95"]],
                            "TTFI": [report["metrics"]["routeC_stream30_submitToFirstUsableInteractionMs"]["p50"], report["metrics"]["routeC_stream30_submitToFirstUsableInteractionMs"]["p95"]],
                            "Completion": [report["metrics"]["routeC_stream30_submitToFinalCompletionMs"]["p50"], report["metrics"]["routeC_stream30_submitToFinalCompletionMs"]["p95"]],
                        },
                        "routeC_vs_routeB_browserInteract100_p50_p95": {
                            "routeC_domCommit": [report["metrics"]["routeC_interact100_workerDomCommitMs"]["p50"], report["metrics"]["routeC_interact100_workerDomCommitMs"]["p95"]],
                            "routeC_singleRaf": [report["metrics"]["routeC_interact100_singleRafMs"]["p50"], report["metrics"]["routeC_interact100_singleRafMs"]["p95"]],
                            "routeC_doubleRaf": [report["metrics"]["routeC_interact100_doubleRafPaintProxyMs"]["p50"], report["metrics"]["routeC_interact100_doubleRafPaintProxyMs"]["p95"]],
                            "routeB_domCommit": [report["metrics"]["routeB_interact100_domCommitMs"]["p50"], report["metrics"]["routeB_interact100_domCommitMs"]["p95"]],
                            "routeB_singleRaf": [report["metrics"]["routeB_interact100_singleRafMs"]["p50"], report["metrics"]["routeB_interact100_singleRafMs"]["p95"]],
                            "routeB_doubleRaf": [report["metrics"]["routeB_interact100_doubleRafPaintProxyMs"]["p50"], report["metrics"]["routeB_interact100_doubleRafPaintProxyMs"]["p95"]],
                        },
                        "longTasksCount": len(long_tasks),
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )
            browser.close()
    finally:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server_proc.kill()


if __name__ == "__main__":
    main()
