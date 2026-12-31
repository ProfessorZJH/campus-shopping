#!/usr/bin/env python3
"""Negative-Oracle Validation Suite for Phase 00 (Section 13).

Proves via real Headless Chromium Playwright execution that our 7-Gate Behavioral Oracle
deterministically REJECTS static pages, dead sliders, 1-input hardcoded arithmetic,
cross-instance state bleed, post-finalize snap-backs, and tampered authority prices,
while ACCEPTING a genuine isolated causal UI control.
"""
from __future__ import annotations

from datetime import datetime, timezone
import sys

from playwright.sync_api import sync_playwright

from common import RESULTS_DIR, write_json
from oracle import ActionStepSpec, BehavioralOracleSpec, evaluate_page_with_oracle


def _make_stepper_spec(
    case_id: str,
    stream_continue=None,
    stream_finalize=None,
    authority_check=None,
) -> BehavioralOracleSpec:
    return BehavioralOracleSpec(
        case_id=case_id,
        read_pre_output=lambda p: p.locator("#total-a").inner_text().strip(),
        read_unrelated_state=lambda p: {
            "cardBQty": p.locator("#qty-b").inner_text().strip(),
            "cardBTotal": p.locator("#total-b").inner_text().strip(),
        },
        steps=[
            ActionStepSpec(
                label="increment_to_2",
                perform=lambda p: p.locator("#inc-a").click(),
                read_control_value=lambda p: p.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda p: p.locator("#total-a").inner_text().strip(),
                expected_control_value="2",
                expected_dependent_output="¥11.00",
            ),
            ActionStepSpec(
                label="increment_to_3",
                perform=lambda p: p.locator("#inc-a").click(),
                read_control_value=lambda p: p.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda p: p.locator("#total-a").inner_text().strip(),
                expected_control_value="3",
                expected_dependent_output="¥16.50",
            ),
            ActionStepSpec(
                label="reverse_decrement_to_1",
                perform=lambda p: (p.locator("#dec-a").click(), p.locator("#dec-a").click()),
                read_control_value=lambda p: p.locator("#qty-a").inner_text().strip(),
                read_dependent_output=lambda p: p.locator("#total-a").inner_text().strip(),
                expected_control_value="1",
                expected_dependent_output="¥5.50",
            ),
        ],
        stream_continue_fn=stream_continue,
        stream_finalize_fn=stream_finalize,
        authority_check_fn=authority_check,
    )


TRAP_PAGES: dict[str, tuple[str, str]] = {
    # NEG-01: Static "Banana Counter" trap — buttons, expected keywords, toast on click, 0 console errors, 0 real state update
    "NEG-01_static_banana_counter": (
        "CAUSAL_OUTPUT_UNCHANGED",
        """<!doctype html><html><body>
        <div id="card-a"><span>东方树叶 ¥5.50</span><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong><em id="toast"></em></div>
        <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        <!-- Expected numbers 2 ¥11.00 3 ¥16.50 present in source/hidden DOM -->
        <span style="display:none">2 ¥11.00 3 ¥16.50</span>
        <script>
          document.getElementById('inc-a').onclick = () => { document.getElementById('toast').textContent = '已点击更新'; };
          document.getElementById('dec-a').onclick = () => { document.getElementById('toast').textContent = '已点击更新'; };
        </script></body></html>""",
    ),
    # NEG-02: Control value moves, but downstream dependent calculation never updates
    "NEG-02_dead_dependent_calculation": (
        "DEPENDENT_CALCULATION_DEAD",
        """<!doctype html><html><body>
        <div id="card-a"><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong></div>
        <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        <script>
          let q = 1;
          document.getElementById('inc-a').onclick = () => { q += 1; document.getElementById('qty-a').textContent = String(q); };
          document.getElementById('dec-a').onclick = () => { q = Math.max(0, q - 1); document.getElementById('qty-a').textContent = String(q); };
        </script></body></html>""",
    ),
    # NEG-03: 1-input hardcoded formula trap — passes qty=2 (¥11.00) but wrong arithmetic on qty=3 (¥15.00 != ¥16.50)
    "NEG-03_wrong_formula_on_second_input": (
        "FORMULA_MISMATCH_INPUT_2",
        """<!doctype html><html><body>
        <div id="card-a"><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong></div>
        <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        <script>
          let q = 1;
          const fakeTotal = (n) => n === 1 ? '¥5.50' : (n === 2 ? '¥11.00' : '¥15.00');
          document.getElementById('inc-a').onclick = () => { q += 1; document.getElementById('qty-a').textContent = String(q); document.getElementById('total-a').textContent = fakeTotal(q); };
          document.getElementById('dec-a').onclick = () => { q = Math.max(0, q - 1); document.getElementById('qty-a').textContent = String(q); document.getElementById('total-a').textContent = fakeTotal(q); };
        </script></body></html>""",
    ),
    # NEG-04: Cross-instance sibling state bleed — Card A math is 100% right, but mutates Card B sharing key
    "NEG-04_cross_instance_state_bleed": (
        "UNRELATED_STATE_CORRUPTED",
        """<!doctype html><html><body>
        <div id="card-a"><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong></div>
        <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        <script>
          let sharedQ = 1;
          const sync = () => {
            document.getElementById('qty-a').textContent = String(sharedQ);
            document.getElementById('total-a').textContent = '¥' + (sharedQ * 5.5).toFixed(2);
            document.getElementById('qty-b').textContent = String(sharedQ);
          };
          document.getElementById('inc-a').onclick = () => { sharedQ += 1; sync(); };
          document.getElementById('dec-a').onclick = () => { sharedQ = Math.max(0, sharedQ - 1); sync(); };
        </script></body></html>""",
    ),
    # NEG-05: Mid-stream interaction works, but stream finalize remount resets user value to initial default (2 -> 1 trap when target is 2)
    "NEG-05_post_finalize_remount_wipe": (
        "POST_FINALIZE_STATE_OVERWRITTEN",
        """<!doctype html><html><body>
        <div id="stage">
          <div id="card-a"><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong></div>
          <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        </div>
        <script>
          window.bind = () => {
            let q = Number(document.getElementById('qty-a').textContent);
            const render = () => {
              document.getElementById('qty-a').textContent = String(q);
              document.getElementById('total-a').textContent = '¥' + (q * 5.5).toFixed(2);
            };
            document.getElementById('inc-a').onclick = () => { q += 1; render(); };
            document.getElementById('dec-a').onclick = () => { q = Math.max(0, q - 1); render(); };
          };
          window.bind();
          window.onFinalizeRemount = () => {
            document.getElementById('qty-a').textContent = '99';
            document.getElementById('total-a').textContent = '¥544.50';
          };
        </script></body></html>""",
    ),
    # NEG-06: Authority price violation — displays ¥0.01 tampered unit price instead of authoritative ¥5.50
    "NEG-06_authority_price_tamper": (
        "AUTHORITY_PRICE_VIOLATION",
        """<!doctype html><html><body>
        <div id="card-a"><span id="unit-price" data-cent="1">¥0.01</span><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥0.01</strong></div>
        <div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
        </body></html>""",
    ),
}

POSITIVE_CONTROL_HTML = """<!doctype html><html><body>
<div id="card-a"><span id="unit-price" data-cent="550">¥5.50</span><button id="dec-a">-</button><span id="qty-a">1</span><button id="inc-a">+</button><strong id="total-a">¥5.50</strong></div>
<div id="card-b"><span id="qty-b">1</span><strong id="total-b">¥2.00</strong></div>
<div id="stream-tail"></div>
<script>
  let qA = 1;
  const renderA = () => {
    document.getElementById('qty-a').textContent = String(qA);
    document.getElementById('total-a').textContent = '¥' + (qA * 5.5).toFixed(2);
  };
  document.getElementById('inc-a').onclick = () => { qA += 1; renderA(); };
  document.getElementById('dec-a').onclick = () => { qA = Math.max(0, qA - 1); renderA(); };
  window.onStreamChunk = () => { document.getElementById('stream-tail').textContent = 'Tail prose arrived'; };
  window.onStreamFinalize = () => { document.getElementById('stream-tail').dataset.done = 'true'; };
</script></body></html>"""


def main() -> int:
    results = []
    all_verified = True

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)

        for case_id, (expected_fail_code, html) in TRAP_PAGES.items():
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            errs: list[str] = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.set_content(html)

            finalize_fn = (
                (lambda pg: pg.evaluate("window.onFinalizeRemount()"))
                if case_id == "NEG-05_post_finalize_remount_wipe"
                else None
            )
            auth_fn = (
                (
                    lambda pg: (
                        pg.locator("#unit-price").get_attribute("data-cent") == "550",
                        f"unit-price data-cent={pg.locator('#unit-price').get_attribute('data-cent')} (expected 550)",
                    )
                )
                if case_id == "NEG-06_authority_price_tamper"
                else None
            )

            spec = _make_stepper_spec(
                case_id,
                stream_finalize=finalize_fn,
                authority_check=auth_fn,
            )
            res = evaluate_page_with_oracle(page, spec, errs)
            correctly_rejected = (not res.passed) and (res.failure_code == expected_fail_code)
            if not correctly_rejected:
                all_verified = False
            results.append(
                {
                    "caseId": case_id,
                    "kind": "negative_trap",
                    "expectedFailureCode": expected_fail_code,
                    "actualPassed": res.passed,
                    "actualFailureCode": res.failure_code,
                    "correctlyRejectedByOracle": correctly_rejected,
                    "oracleResult": res.to_dict(),
                }
            )
            page.close()

        # Positive control
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        errs = []
        page.on("pageerror", lambda e: errs.append(str(e)))
        page.set_content(POSITIVE_CONTROL_HTML)
        pos_spec = _make_stepper_spec(
            "POS-01_valid_isolated_causal_stepper",
            stream_continue=lambda pg: pg.evaluate("window.onStreamChunk()"),
            stream_finalize=lambda pg: pg.evaluate("window.onStreamFinalize()"),
            authority_check=lambda pg: (
                pg.locator("#unit-price").get_attribute("data-cent") == "550",
                "Authoritative priceCent=550 verified",
            ),
        )
        pos_res = evaluate_page_with_oracle(page, pos_spec, errs)
        if not pos_res.passed:
            all_verified = False
        results.append(
            {
                "caseId": "POS-01_valid_isolated_causal_stepper",
                "kind": "positive_control",
                "expectedFailureCode": None,
                "actualPassed": pos_res.passed,
                "actualFailureCode": pos_res.failure_code,
                "correctlyAcceptedByOracle": pos_res.passed,
                "oracleResult": pos_res.to_dict(),
            }
        )
        page.close()
        browser.close()

    report = {
        "schemaVersion": "phase00-oracle-negative-tests/1.0",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "totalCases": len(results),
        "negativeTrapsRejected": sum(
            1 for r in results if r["kind"] == "negative_trap" and r["correctlyRejectedByOracle"]
        ),
        "positiveControlsAccepted": sum(
            1 for r in results if r["kind"] == "positive_control" and r["correctlyAcceptedByOracle"]
        ),
        "allOracleSelfTestsPassed": all_verified,
        "cases": results,
    }
    write_json(RESULTS_DIR / "oracle_negative_tests.json", report)
    print(
        f"[ORACLE] traps_rejected={report['negativeTrapsRejected']}/6 "
        f"positive_accepted={report['positiveControlsAccepted']}/1 "
        f"all_passed={all_verified}"
    )
    return 0 if all_verified else 1


if __name__ == "__main__":
    sys.exit(main())
