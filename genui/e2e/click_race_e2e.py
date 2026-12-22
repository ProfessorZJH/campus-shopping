#!/usr/bin/env python3
"""
Targeted PR #148 Round-3 independent review acceptance E2E test:
1. Same-message streaming Bake sale + ~4000 chars of ordinary Markdown prose
   streamed via the real Phase 02 Node SSE server (`charsPerChunk=45, delayMs=25`).
   As soon as `Sell A` is visible (mid-stream, NO wait for completion, NO button
   disabling, NO artificial delay), rapidly clicks `Sell A` 24 times.
   Repeats for 10 consecutive independent trials.
   Asserts EVERY trial captures 24 real DOM clicks, executes strictly 24 clicks,
   settles strictly at `$68` (34 cookies), and emits zero REVOKED_EVENT_VERSION errors.
2. Mixed discrete clicks + continuous slider drags during active streaming
   program upgrades (`charsPerChunk=45, delayMs=25`).
   Asserts exact click total (`$60`, 20 clicks) AND final slider value (`¥420`, left `¥360`).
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

BAKE_SALE_BASE = """## Bake sale

:::js
const [n, setN] = useState(10);
const raised = n * 2;
:::

<Stack variant="card" padding={14} gap={10}>
  <Grid columns={2} gap={10}>
    <Metric label="Cookies (A)" value={String(n)} />
    <Metric label="Raised (A)" value={"$" + raised} />
  </Grid>
  <Row gap={8}>
    <button onClick={() => setN(n + 1)}>Sell A</button>
    <Button variant="ghost" size="sm" onClick={() => setN(10)}>Reset A</Button>
  </Row>
</Stack>"""

PROSE_TAIL = "\n\n".join(
    f"Section {i + 1}: This trailing paragraph simulates a long explanation streamed after the interactive Bake sale widget so multiple incremental program updates arrive while the user rapidly clicks."
    for i in range(25)
) + "\n\nSTREAM_TAIL_END"

BAKE_SALE_STREAM_SOURCE = f"{BAKE_SALE_BASE}\n\n{PROSE_TAIL}"

MIXED_STREAM_SOURCE = """## Mixed Click and Slider Stream

:::js
const [n, setN] = useState(10);
const [budget, setBudget] = useState(100);
const raised = n * 2;
const spent = 60;
const left = budget - spent;
:::

<Stack variant="card" padding={14} gap={10}>
  <Grid columns={2} gap={10}>
    <Metric label="Mixed Raised" value={"$" + raised} />
    <Metric label="Mixed Cap" value={"¥" + budget} />
  </Grid>
  <Metric label="Mixed Left" value={"¥" + left} />
  <Slider label="Mixed Budget" min={50} max={500} step={10} value={budget} unit="CNY" onChange={(v) => setBudget(v)} />
  <Row gap={8}>
    <button onClick={() => setN(n + 1)}>Sell M</button>
  </Row>
</Stack>

""" + "\n\n".join(
    f"Note {i + 1}: Additional guidance text keeps the stream actively producing incremental program versions while discrete button clicks and slider drags interleave."
    for i in range(20)
) + "\n\nMIXED_TAIL_END"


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


def parse_raised(text: str, marker: str = "$") -> int | None:
    import re

    m = re.search(rf"\{marker}(\d+)", text)
    return int(m.group(1)) if m else None


def main() -> int:
    assert len(PROSE_TAIL) >= 4000, f"Expected >=4000 prose chars, got {len(PROSE_TAIL)}"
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

    override_state = {"source": None, "charsPerChunk": 45, "delayMs": 25}
    bake_trials: list[dict] = []
    console_errors: list[str] = []
    page_errors: list[str] = []
    mixed_result: dict = {}

    try:
        wait_health(url)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1440, "height": 960})
            page = context.new_page()
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            def intercept_stream(route):
                if override_state["source"] is not None:
                    req = route.request
                    try:
                        body = json.loads(req.post_data or "{}")
                    except Exception:
                        body = {}
                    body["source"] = override_state["source"]
                    body["charsPerChunk"] = override_state["charsPerChunk"]
                    body["delayMs"] = override_state["delayMs"]
                    body["transport"] = "delta"
                    route.continue_(post_data=json.dumps(body))
                else:
                    route.continue_()

            page.route("**/api/compile/stream", intercept_stream)
            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_selector("text=$20", timeout=20000)

            # Part 1: 10 consecutive Bake sale + >=4000-char streaming 24-click trials
            override_state["source"] = BAKE_SALE_STREAM_SOURCE
            override_state["charsPerChunk"] = 45
            override_state["delayMs"] = 25

            for trial in range(1, 11):
                page.get_by_test_id("btn-add-unknown").click()
                card = page.locator("section.p3-card").last
                sell_btn = card.get_by_role("button", name="Sell A")
                sell_btn.wait_for(state="visible", timeout=10000)

                # Attach DOM capture counter directly on the card before firing 24 rapid clicks
                card.evaluate(
                    """(el) => {
                        el.__capturedSellClicks = 0;
                        el.__captureListener = (ev) => {
                            const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
                            if (btn && btn.textContent && btn.textContent.trim() === 'Sell A') {
                                el.__capturedSellClicks += 1;
                            }
                        };
                        el.addEventListener('click', el.__captureListener, true);
                    }"""
                )

                started_while_streaming = "STREAM_TAIL_END" not in card.inner_text()

                # Fire 24 real browser clicks immediately while stream continues
                for _ in range(24):
                    sell_btn.click()

                captured = card.evaluate("(el) => el.__capturedSellClicks")

                # Wait for stream completion marker so ALL incremental updates have committed
                card.locator("text=STREAM_TAIL_END").wait_for(timeout=20000)
                page.wait_for_timeout(150)

                final_text = card.inner_text()
                final_raised = parse_raised(final_text, "$")
                executed = None if final_raised is None else (final_raised - 20) // 2
                has_revoked = "REVOKED_EVENT_VERSION" in final_text
                log_text = page.get_by_test_id("runtime-logs").inner_text()
                revoked_in_logs = "REVOKED_EVENT_VERSION" in log_text

                passed = (
                    started_while_streaming
                    and captured == 24
                    and final_raised == 68
                    and executed == 24
                    and not has_revoked
                    and not revoked_in_logs
                )
                bake_trials.append(
                    {
                        "trial": trial,
                        "startedWhileStreaming": started_while_streaming,
                        "browserCapturedClicks": captured,
                        "executedClicks": executed,
                        "finalRaised": final_raised,
                        "revokedInCard": has_revoked,
                        "revokedInLogs": revoked_in_logs,
                        "passed": passed,
                    }
                )
                card.get_by_role("button", name="Dispose").click()

            # Part 2: Mixed discrete clicks + continuous slider during streaming upgrades
            override_state["source"] = MIXED_STREAM_SOURCE
            override_state["charsPerChunk"] = 45
            override_state["delayMs"] = 25

            page.get_by_test_id("btn-add-unknown").click()
            mcard = page.locator("section.p3-card").last
            msell = mcard.get_by_role("button", name="Sell M")
            mslider = mcard.get_by_label("Mixed Budget")
            msell.wait_for(state="visible", timeout=10000)
            mslider.wait_for(state="attached", timeout=10000)

            mcard.evaluate(
                """(el) => {
                    el.__capturedMixedClicks = 0;
                    el.addEventListener('click', (ev) => {
                        const btn = ev.target && ev.target.closest ? ev.target.closest('button') : null;
                        if (btn && btn.textContent && btn.textContent.trim() === 'Sell M') {
                            el.__capturedMixedClicks += 1;
                        }
                    }, true);
                }"""
            )
            mixed_started_mid_stream = "MIXED_TAIL_END" not in mcard.inner_text()

            for _ in range(10):
                msell.click()
            for v in ("180", "260", "340"):
                mslider.fill(v)
                mslider.dispatch_event("input")
            for _ in range(10):
                msell.click()
            mslider.fill("420")
            mslider.dispatch_event("input")

            mixed_captured = mcard.evaluate("(el) => el.__capturedMixedClicks")
            mcard.locator("text=MIXED_TAIL_END").wait_for(timeout=20000)
            page.wait_for_timeout(150)

            mtext = mcard.inner_text()
            m_raised = parse_raised(mtext, "$")
            m_executed = None if m_raised is None else (m_raised - 20) // 2
            m_log = page.get_by_test_id("runtime-logs").inner_text()
            mixed_passed = (
                mixed_started_mid_stream
                and mixed_captured == 20
                and m_raised == 60
                and m_executed == 20
                and "¥420" in mtext
                and "¥360" in mtext
                and "REVOKED_EVENT_VERSION" not in mtext
                and "REVOKED_EVENT_VERSION" not in m_log
            )
            mixed_result = {
                "startedWhileStreaming": mixed_started_mid_stream,
                "browserCapturedClicks": mixed_captured,
                "executedClicks": m_executed,
                "finalRaised": m_raised,
                "hasBudget420": "¥420" in mtext,
                "hasLeft360": "¥360" in mtext,
                "revokedInCard": "REVOKED_EVENT_VERSION" in mtext,
                "revokedInLogs": "REVOKED_EVENT_VERSION" in m_log,
                "passed": mixed_passed,
            }
            mcard.get_by_role("button", name="Dispose").click()

            browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()

    bake_passes = sum(1 for t in bake_trials if t["passed"])
    summary = {
        "proseTailChars": len(PROSE_TAIL),
        "bakeSaleTrials": len(bake_trials),
        "bakeSalePasses": bake_passes,
        "bakeSaleResults": bake_trials,
        "mixedClickSlider": mixed_result,
        "consoleErrors": console_errors,
        "pageErrors": page_errors,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    if bake_passes != 10 or not mixed_result.get("passed") or console_errors or page_errors:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
