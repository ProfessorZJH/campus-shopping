#!/usr/bin/env python3
"""
Phase 04 State Management & Custom Reconciler — Real Chromium E2E Acceptance (Scenarios A–I).

Exercises the real Phase 02 Node SSE compile server, QuickJS-NG WASM Workers,
P0-01 causal coalescing barrier, atomic copy-on-write PatchOp reconciler,
and real Vue 3 fine-grained keyed rendering with zero business-specific components.

Writes JSON report to `var/verify/genui-rebuild-phase04/phase04-e2e-results.json`
and screenshots to `docs/architecture/genui-rebuild-phase-04/screenshots/`.
"""
from __future__ import annotations

import json
import os
import re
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
REPORT_PATH = REPO_DIR / "var" / "verify" / "genui-rebuild-phase04" / "phase04-e2e-results.json"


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


def parse_metric(card_text: str, label: str) -> str | None:
    lines = [ln.strip() for ln in card_text.splitlines() if ln.strip()]
    for i, ln in enumerate(lines):
        if ln == label and i + 1 < len(lines):
            return lines[i + 1]
    return None


def main() -> int:
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)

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

    results: dict = {}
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

            # ------------------------------------------------------------------
            # Scenario A (P0-01): Slider 180 -> Confirm -> Slider 420 (rapid burst, 5 trials)
            # ------------------------------------------------------------------
            a_trials = []
            for trial in range(1, 6):
                page.get_by_test_id("btn-p4-budget-confirm").click()
                card_a = page.locator("section.p3-card").last
                slider = card_a.get_by_label("Target Budget")
                confirm_btn = card_a.get_by_role("button", name="Confirm Budget")
                slider.wait_for(state="attached", timeout=10000)
                confirm_btn.wait_for(state="visible", timeout=10000)

                # Fire 180 -> Confirm -> 420 back-to-back with ZERO waits
                card_a.evaluate(
                    """(el) => {
                        const range = el.querySelector('input[type="range"]');
                        const btn = Array.from(el.querySelectorAll('button'))
                            .find(b => b.textContent.trim() === 'Confirm Budget');
                        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                        setter.call(range, '180');
                        range.dispatchEvent(new Event('input', { bubbles: true }));
                        btn.click();
                        setter.call(range, '420');
                        range.dispatchEvent(new Event('input', { bubbles: true }));
                    }"""
                )
                page.wait_for_timeout(350)
                text_a = card_a.inner_text()
                cur_val = parse_metric(text_a, "Current Budget")
                conf_val = parse_metric(text_a, "Confirmed Budget")
                a_trials.append({
                    "trial": trial,
                    "confirmedBudget": conf_val,
                    "currentBudget": cur_val,
                    "passed": conf_val == "180" and cur_val == "420",
                })
                if trial == 1:
                    card_a.screenshot(path=str(SHOT_DIR / "01-scenario-a-p0-01-budget.png"))
                card_a.get_by_role("button", name="Dispose").click()

            results["scenarioA_P0_01"] = {
                "trials": a_trials,
                "passed": all(t["passed"] for t in a_trials),
            }

            # ------------------------------------------------------------------
            # Scenario B: 100 items, mutate #37 -> verify 99 untouched DOM nodes + A/B wire bytes
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-products-100").click()
            card_b = page.locator("section.p3-card").last
            card_b.get_by_role("button", name="+1 sku-37").wait_for(state="visible", timeout=15000)
            card_b_key = card_b.get_attribute("data-card-key")

            # Capture DOM element references & start MutationObserver before clicking item #37
            b_before = card_b.evaluate(
                """(el) => {
                    const rows = Array.from(el.querySelectorAll('[data-iui-component="Row"]'));
                    window.__p4RowsBefore = rows;
                    window.__p4Mutations = [];
                    window.__p4Mo = new MutationObserver((recs) => {
                        for (const r of recs) {
                            window.__p4Mutations.push({
                                type: r.type,
                                target: r.target.nodeName,
                                added: r.addedNodes.length,
                                removed: r.removedNodes.length,
                            });
                        }
                    });
                    window.__p4Mo.observe(el.querySelector('.genui-host'), {
                        childList: true,
                        characterData: true,
                        attributes: true,
                        subtree: true,
                    });
                    return { rowCount: rows.length };
                }"""
            )

            t_b0 = time.perf_counter()
            card_b.get_by_role("button", name="+1 sku-37").click()
            card_b.locator("text=Item #37 · ¥15 · Qty 2").wait_for(timeout=10000)
            b_latency_ms = round((time.perf_counter() - t_b0) * 1000, 2)
            page.wait_for_timeout(120)

            b_after = card_b.evaluate(
                """(el) => {
                    window.__p4Mo.disconnect();
                    const rowsAfter = Array.from(el.querySelectorAll('[data-iui-component="Row"]'));
                    const before = window.__p4RowsBefore;
                    let sameRowRefs = 0;
                    for (let i = 0; i < Math.min(before.length, rowsAfter.length); i++) {
                        if (before[i] === rowsAfter[i]) sameRowRefs++;
                    }
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return {
                        rowCountAfter: rowsAfter.length,
                        sameRowRefs,
                        mutationCount: window.__p4Mutations.length,
                        reconcile: host ? host.getReconcileTelemetry() : null,
                    };
                }"""
            )

            # Fair A/B comparison: same 100-item card in snapshot mode
            page.get_by_test_id("btn-p4-products-100-snap").click()
            card_bs = page.locator("section.p3-card").last
            card_bs.get_by_role("button", name="+1 sku-37").wait_for(state="visible", timeout=15000)
            t_bs0 = time.perf_counter()
            card_bs.get_by_role("button", name="+1 sku-37").click()
            card_bs.locator("text=Item #37 · ¥15 · Qty 2").wait_for(timeout=10000)
            bs_latency_ms = round((time.perf_counter() - t_bs0) * 1000, 2)
            page.wait_for_timeout(100)
            bs_stats = card_bs.evaluate(
                """(el) => {
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return host ? host.getReconcileTelemetry() : null;
                }"""
            )
            card_b.screenshot(path=str(SHOT_DIR / "02-scenario-b-100-items-patch.png"))

            patch_wire = b_after["reconcile"]["lastWireBytes"] if b_after["reconcile"] else 0
            snap_wire = bs_stats["lastWireBytes"] if bs_stats else 0
            results["scenarioB_100Items"] = {
                "cardKey": card_b_key,
                "rowCount": b_before["rowCount"],
                "sameRowDomRefs": b_after["sameRowRefs"],
                "domMutationCount": b_after["mutationCount"],
                "patchMode": {
                    "interactionToDomMs": b_latency_ms,
                    "lastWireBytes": patch_wire,
                    "lastKind": b_after["reconcile"]["lastKind"],
                    "appliedOps": b_after["reconcile"]["appliedOps"],
                    "unmountedNodes": b_after["reconcile"]["unmountedNodes"],
                    "lastCycleUpdates": b_after["reconcile"]["lastCycleUpdates"],
                    "patchApplyMs": b_after["reconcile"]["patchApplyMs"],
                },
                "snapshotBaseline": {
                    "interactionToDomMs": bs_latency_ms,
                    "lastWireBytes": snap_wire,
                    "lastKind": bs_stats["lastKind"],
                    "unmountedNodes": bs_stats["unmountedNodes"],
                    "patchApplyMs": bs_stats["patchApplyMs"],
                },
                "wireByteReductionPct": round(((snap_wire - patch_wire) / max(1, snap_wire)) * 100, 1),
                "passed": (
                    b_before["rowCount"] == 100
                    and b_after["sameRowRefs"] == 100
                    and b_after["reconcile"]["lastKind"] == "patch"
                    and patch_wire < snap_wire
                    and b_after["reconcile"]["unmountedNodes"] == 0
                ),
            }
            card_b.get_by_role("button", name="Dispose").click()
            card_bs.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario C: Reorder list -> entity qty, checked state & DOM nodes follow business key
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-reorder").click()
            card_c = page.locator("section.p3-card").last
            card_c.get_by_role("button", name="Add p1").wait_for(state="visible", timeout=10000)

            card_c.get_by_role("button", name="Add p1").click()
            card_c.get_by_role("button", name="Add p1").click()
            card_c.get_by_label("Notebook (¥18)").check()
            page.wait_for_timeout(150)

            # Record DOM refs by data-iui-id for p1 and p2 rows
            card_c.evaluate(
                """(el) => {
                    const topRows = Array.from(el.querySelectorAll('[data-iui-id*=":Row:p"]'))
                        .filter(r => !r.parentElement?.closest('[data-iui-id*=":Row:p"]'));
                    window.__p4C_p1 = topRows.find(r => r.getAttribute('data-iui-id').includes(':Row:p1@'));
                    window.__p4C_p2 = topRows.find(r => r.getAttribute('data-iui-id').includes(':Row:p2@'));
                }"""
            )

            card_c.get_by_role("button", name="Order: Reverse").click()
            page.wait_for_timeout(200)
            c_rev = card_c.evaluate(
                """(el) => {
                    const rows = Array.from(el.querySelectorAll('[data-iui-id*=":Row:p"]'))
                        .filter(r => !r.parentElement?.closest('[data-iui-id*=":Row:p"]'));
                    const p1 = rows.find(r => r.getAttribute('data-iui-id').includes(':Row:p1@'));
                    const p2 = rows.find(r => r.getAttribute('data-iui-id').includes(':Row:p2@'));
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return {
                        order: rows.map(r => r.getAttribute('data-iui-id').split(':')[2].split('@')[0]),
                        p1SameDom: p1 === window.__p4C_p1,
                        p2SameDom: p2 === window.__p4C_p2,
                        p1Text: p1 ? p1.innerText : '',
                        p2Checked: p2 ? p2.querySelector('input[type="checkbox"]').checked : false,
                        reconcile: host ? host.getReconcileTelemetry() : null,
                    };
                }"""
            )
            card_c.screenshot(path=str(SHOT_DIR / "03-scenario-c-reorder.png"))
            results["scenarioC_Reorder"] = {
                **c_rev,
                "passed": (
                    c_rev["order"] == ["p4", "p3", "p2", "p1"]
                    and c_rev["p1SameDom"]
                    and c_rev["p2SameDom"]
                    and "Qty=3" in c_rev["p1Text"]
                    and c_rev["p2Checked"] is True
                    and c_rev["reconcile"]["unmountedNodes"] == 0
                ),
            }
            card_c.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario D: Chinese IME composition + focus + caret during active streaming
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-ime-form").click()
            card_d = page.locator("section.p3-card").last
            inp_d = card_d.get_by_label("Chinese Note")
            inp_d.wait_for(state="visible", timeout=10000)

            d_started_mid_stream = "IME_STREAM_END" not in card_d.inner_text()
            inp_d.focus()
            inp_d.evaluate(
                """(el) => {
                    window.__p4D_inputEl = el;
                    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
                    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                    setter.call(el, '校园');
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    setter.call(el, '校园导购');
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.setSelectionRange(2, 2);
                }"""
            )
            # Wait briefly while SSE stream keeps emitting new program versions mid-composition
            page.wait_for_timeout(300)
            mid_comp = inp_d.evaluate(
                """(el) => ({
                    value: el.value,
                    focused: document.activeElement === el,
                    sameDom: el === window.__p4D_inputEl,
                    selStart: el.selectionStart,
                    selEnd: el.selectionEnd,
                })"""
            )
            inp_d.evaluate(
                """(el) => {
                    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '校园导购' }));
                }"""
            )
            card_d.locator("text=IME_STREAM_END").wait_for(timeout=20000)
            page.wait_for_timeout(200)
            final_d = inp_d.evaluate(
                """(el) => ({
                    value: el.value,
                    focused: document.activeElement === el,
                    sameDom: el === window.__p4D_inputEl,
                })"""
            )
            final_d_text = card_d.inner_text()
            card_d.screenshot(path=str(SHOT_DIR / "04-scenario-d-ime-stream.png"))
            results["scenarioD_IMEStream"] = {
                "startedMidStream": d_started_mid_stream,
                "midComposition": mid_comp,
                "afterStreamDone": final_d,
                "metricSynced": "校园导购" in final_d_text,
                "passed": (
                    d_started_mid_stream
                    and mid_comp["value"] == "校园导购"
                    and mid_comp["focused"]
                    and mid_comp["sameDom"]
                    and mid_comp["selStart"] == 2
                    and final_d["value"] == "校园导购"
                    and final_d["focused"]
                    and final_d["sameDom"]
                    and "校园导购" in final_d_text
                ),
            }
            card_d.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario E: Scoped budget change updates only stats, chart & alert
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-budget-partial").click()
            card_e = page.locator("section.p3-card").last
            slider_e = card_e.get_by_label("Food Budget")
            slider_e.wait_for(state="attached", timeout=10000)

            card_e.evaluate(
                """(el) => {
                    const intro = el.querySelector('[data-iui-id*="static-intro"]');
                    window.__p4E_intro = intro;
                    window.__p4E_introMutations = 0;
                    window.__p4E_mo = new MutationObserver((recs) => {
                        window.__p4E_introMutations += recs.length;
                    });
                    window.__p4E_mo.observe(intro, { childList: true, characterData: true, attributes: true, subtree: true });
                }"""
            )
            slider_e.fill("200")
            slider_e.dispatch_event("input")
            card_e.locator("text=Over budget").first.wait_for(timeout=10000)
            page.wait_for_timeout(150)

            e_res = card_e.evaluate(
                """(el) => {
                    window.__p4E_mo.disconnect();
                    const intro = el.querySelector('[data-iui-id*="static-intro"]');
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return {
                        introSameDom: intro === window.__p4E_intro,
                        introMutations: window.__p4E_introMutations,
                        text: el.innerText,
                        reconcile: host ? host.getReconcileTelemetry() : null,
                    };
                }"""
            )
            card_e.screenshot(path=str(SHOT_DIR / "05-scenario-e-scoped-budget.png"))
            results["scenarioE_ScopedBudget"] = {
                "introSameDom": e_res["introSameDom"],
                "introMutations": e_res["introMutations"],
                "hasTotal330": "¥330" in e_res["text"],
                "hasOverBudget": "Over budget" in e_res["text"],
                "unmountedNodes": e_res["reconcile"]["unmountedNodes"],
                "passed": (
                    e_res["introSameDom"]
                    and e_res["introMutations"] == 0
                    and "¥330" in e_res["text"]
                    and "Over budget" in e_res["text"]
                    and e_res["reconcile"]["unmountedNodes"] == 0
                ),
            }
            card_e.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario F: Delete dynamic form field -> old eventId cannot execute
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-dynamic-form").click()
            card_f = page.locator("section.p3-card").last
            card_f.get_by_role("button", name="Ping fieldB").wait_for(state="visible", timeout=10000)

            old_evt_id = card_f.evaluate(
                """(el) => {
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    const tree = host.currentTree;
                    let found = null;
                    const walk = (n) => {
                        if (found) return;
                        if (n.component === 'Button' && n.props.label === 'Ping fieldB' && n.events?.onClick) {
                            found = n.events.onClick;
                            return;
                        }
                        (n.children || []).forEach(walk);
                    };
                    walk(tree);
                    return found;
                }"""
            )
            card_f.get_by_role("button", name="Ping fieldB").click()
            page.wait_for_timeout(120)
            card_f.get_by_role("button", name="Delete fieldB").click()
            card_f.locator("text=Active Fields").wait_for(timeout=10000)
            page.wait_for_timeout(150)

            # Attempt to invoke deleted fieldB's old eventId directly through host
            f_dead = card_f.evaluate(
                """async (el, evtId) => {
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    const liveBefore = host.isEventLive(evtId);
                    await host.dispatchRawEvent(evtId, null);
                    return {
                        liveAfterDelete: liveBefore,
                        reconcile: host.getReconcileTelemetry(),
                        text: el.innerText,
                    };
                }""",
                old_evt_id,
            )
            card_f.screenshot(path=str(SHOT_DIR / "06-scenario-f-deleted-field.png"))
            results["scenarioF_DeletedField"] = {
                "oldEventId": old_evt_id,
                "liveAfterDelete": f_dead["liveAfterDelete"],
                "rejectedDeadEvents": f_dead["reconcile"]["rejectedDeadEvents"],
                "totalClicksStill1": parse_metric(f_dead["text"], "Total Clicks") == "1",
                "activeFields2": parse_metric(f_dead["text"], "Active Fields") == "2",
                "passed": (
                    f_dead["liveAfterDelete"] is False
                    and f_dead["reconcile"]["rejectedDeadEvents"] >= 1
                    and parse_metric(f_dead["text"], "Total Clicks") == "1"
                    and parse_metric(f_dead["text"], "Active Fields") == "2"
                ),
            }
            card_f.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario G: Worker crash & recovery -> monotonic baseline + preserved state
            # ------------------------------------------------------------------
            card_alpha = page.locator("section.p3-card").first
            card_alpha.get_by_role("button", name="Sell A").click()
            card_alpha.get_by_role("button", name="Sell A").click()
            page.wait_for_timeout(150)
            seq_before_crash = card_alpha.evaluate(
                """(el) => window.__genuiHosts.get(el.getAttribute('data-card-key')).getReconcileTelemetry().renderSequence"""
            )
            page.get_by_test_id("btn-kill-worker").click()
            page.wait_for_timeout(500)
            card_alpha.get_by_role("button", name="Sell A").click()
            page.wait_for_timeout(200)
            g_after = card_alpha.evaluate(
                """(el) => {
                    const host = window.__genuiHosts.get(el.getAttribute('data-card-key'));
                    return {
                        seqAfter: host.getReconcileTelemetry().renderSequence,
                        text: el.innerText,
                    };
                }"""
            )
            page.screenshot(path=str(SHOT_DIR / "07-scenario-g-worker-recovery.png"), full_page=False)
            results["scenarioG_WorkerRecovery"] = {
                "seqBeforeCrash": seq_before_crash,
                "seqAfterRecoveryAndClick": g_after["seqAfter"],
                "hasRaised26": "$26" in g_after["text"],
                "passed": g_after["seqAfter"] > seq_before_crash and "$26" in g_after["text"],
            }

            # ------------------------------------------------------------------
            # Scenario H: Long streaming response + concurrent click, input, slider
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-p4-long-stream").click()
            card_h = page.locator("section.p3-card").last
            btn_h = card_h.get_by_role("button", name="Stream Click")
            slider_h = card_h.get_by_label("Stream Slider")
            input_h = card_h.get_by_label("Stream Memo")
            btn_h.wait_for(state="visible", timeout=10000)

            h_started_mid_stream = "LONG_STREAM_DONE" not in card_h.inner_text()
            for _ in range(10):
                btn_h.click()
            slider_h.fill("380")
            slider_h.dispatch_event("input")
            input_h.fill("并发输入测试")
            for _ in range(10):
                btn_h.click()
            card_h.locator("text=LONG_STREAM_DONE").wait_for(timeout=25000)
            page.wait_for_timeout(200)

            h_text = card_h.inner_text()
            h_logs = page.get_by_test_id("runtime-logs").inner_text()
            results["scenarioH_LongStream"] = {
                "startedMidStream": h_started_mid_stream,
                "streamClicks": parse_metric(h_text, "Stream Clicks"),
                "streamBudget": parse_metric(h_text, "Stream Budget"),
                "memoValue": input_h.input_value(),
                "revokedErrors": "REVOKED_EVENT_VERSION" in h_text or "REVOKED_EVENT_VERSION" in h_logs,
                "passed": (
                    h_started_mid_stream
                    and parse_metric(h_text, "Stream Clicks") == "20"
                    and parse_metric(h_text, "Stream Budget") == "¥380"
                    and input_h.input_value() == "并发输入测试"
                    and "REVOKED_EVENT_VERSION" not in h_text
                    and "REVOKED_EVENT_VERSION" not in h_logs
                ),
            }
            card_h.get_by_role("button", name="Dispose").click()

            # ------------------------------------------------------------------
            # Scenario I: Custom unknown interactive source (no business components)
            # ------------------------------------------------------------------
            page.get_by_test_id("btn-add-unknown").click()
            card_i = page.locator("section.p3-card").last
            slider_i = card_i.get_by_label("Celsius")
            slider_i.wait_for(state="attached", timeout=10000)
            slider_i.fill("100")
            slider_i.dispatch_event("input")
            card_i.locator("text=212 F").wait_for(timeout=10000)
            card_i.screenshot(path=str(SHOT_DIR / "08-scenario-i-unknown-converter.png"))
            results["scenarioI_UnknownInteractive"] = {
                "has212F": "212 F" in card_i.inner_text(),
                "has373_1K": "373.2 K" in card_i.inner_text() or "373.15 K" in card_i.inner_text(),
                "passed": "212 F" in card_i.inner_text(),
            }
            card_i.get_by_role("button", name="Dispose").click()

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    all_passed = all(v.get("passed", False) for v in results.values()) and not console_errors and not page_errors
    summary = {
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
