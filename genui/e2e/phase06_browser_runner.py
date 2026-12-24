"""Phase 06 Real Chromium Full-Chain Evaluator.

Drives the REAL built Vue 3 app (`dist/`):
  Model/Replay Stream -> Incremental Compiler -> HTTP SSE -> GenerationClient
  -> QuickJS-NG WASM Worker -> Vue Host (GenUiHost) -> Chromium DOM
  -> Playwright REAL user actions -> Business semantic result verification.

Key honesty invariants:
- NEVER uses `firstUiComponentMs` as `firstInteractiveMs`.
- `firstInteractiveMs` is recorded ONLY after Playwright performs a real DOM
  action AND observes the verified business outcome in the DOM.
- Pre-finish interaction records: preClickStatus, clickedAtMs, correctResultAtMs,
  modelFinishedAtMs, statePreservedAfterFinish.
- Separates real browser click-to-DOM latency from QuickJS internal execution,
  Worker IPC overhead, reconciler time, and Vue DOM commit time.
- Runs active DOM security checks inside Chromium; marks `NOT_RUN` if skipped.
"""

import argparse
import json
import re
import sys
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

INTERACTIVE_SELECTOR = (
    "[data-iui-component='Button'], "
    "[data-iui-component='Slider'], "
    "[data-iui-component='Input'], "
    "[data-iui-component='Select'], "
    "[data-iui-component='Checkbox']"
)

BUSINESS_TEXT_JS = """(hostEl) => {
  if (!hostEl) return '';
  const skipTags = new Set(['SCRIPT', 'STYLE']);
  const parts = [];
  const walk = (el) => {
    if (!el || el.nodeType === 8) return;
    if (el.nodeType === 3) {
      const t = el.textContent?.trim();
      if (t) parts.push(t);
      return;
    }
    if (el.nodeType !== 1) return;
    if (skipTags.has(el.tagName)) return;
    const comp = el.getAttribute('data-iui-component');
    if (comp === 'Slider' || comp === 'Input' || comp === 'Select' || comp === 'Checkbox') {
      return; // Exclude interactive input's own echoed label/value!
    }
    if (comp === 'Button') {
      const t = el.textContent?.trim();
      if (t) parts.push(t);
      return;
    }
    if (comp === 'BarChart') {
      const items = el.querySelectorAll('.iui-bar__row, [data-bar-label]');
      if (items.length > 0) {
        items.forEach((r) => parts.push((r.textContent || '').replace(/\\s+/g, ' ').trim()));
        return;
      }
    }
    for (const child of el.childNodes) walk(child);
  };
  walk(hostEl);
  return parts.join(' ').replace(/\\s+/g, ' ').trim();
}"""

LINKAGE_SNAPSHOT_JS = """(hostEl) => {
  if (!hostEl) return JSON.stringify({ business: '', controls: [] });
  const business = (""" + BUSINESS_TEXT_JS + """)(hostEl);
  const ctrls = Array.from(hostEl.querySelectorAll(\"""" + INTERACTIVE_SELECTOR + """\")).map((el) => {
    const comp = el.getAttribute('data-iui-component') || '';
    let label = '';
    if (comp === 'Button') label = (el.textContent || '').trim();
    else {
      const lbl = el.querySelector('label, .iui-field-label, .iui-checkbox__label');
      label = ((lbl && lbl.textContent) || '').trim();
    }
    const baseLabel = label.replace(/\\s*[:：]?\\s*\\d+(\\.\\d+)?.*$/, '');
    if (comp === 'Checkbox') {
      const inp = el.querySelector('input[type=checkbox]');
      return `${comp}:${baseLabel}:${Boolean(inp && inp.checked)}`;
    }
    return `${comp}:${baseLabel}`;
  });
  return JSON.stringify({ business, controls: ctrls });
}"""

LIST_CONTROLS_JS = """(hostEl) => {
  if (!hostEl) return [];
  const out = [];
  const els = hostEl.querySelectorAll(\"""" + INTERACTIVE_SELECTOR + """\");
  els.forEach((el, idx) => {
    const comp = el.getAttribute('data-iui-component') || '';
    let label = '';
    let min = null, max = null, step = null, value = null, checked = null;
    let options = [];
    if (comp === 'Button') {
      label = (el.textContent || '').trim();
    } else if (comp === 'Slider') {
      const lbl = el.querySelector('.iui-field-label, label');
      label = ((lbl && lbl.textContent) || '').trim();
      const inp = el.querySelector('input[type=range]');
      if (inp) {
        min = inp.min === '' ? 0 : Number(inp.min);
        max = inp.max === '' ? 100 : Number(inp.max);
        step = inp.step === '' || inp.step === 'any' ? 1 : Number(inp.step);
        value = Number(inp.value);
      }
    } else if (comp === 'Select') {
      const lbl = el.querySelector('.iui-field-label, label');
      label = ((lbl && lbl.textContent) || '').trim();
      const sel = el.querySelector('select');
      if (sel) {
        value = sel.value;
        options = Array.from(sel.options)
          .filter((o) => !o.disabled)
          .map((o) => ({ label: (o.textContent || '').trim(), value: o.value }));
      }
    } else if (comp === 'Input') {
      const lbl = el.querySelector('.iui-field-label, label');
      const inp = el.querySelector('input, textarea');
      label = ((lbl && lbl.textContent) || (inp && inp.placeholder) || '').trim();
      if (inp) value = inp.value;
    } else if (comp === 'Checkbox') {
      const lbl = el.querySelector('.iui-checkbox__label, label');
      label = ((lbl && lbl.textContent) || '').trim();
      const inp = el.querySelector('input[type=checkbox]');
      if (inp) checked = Boolean(inp.checked);
    }
    out.push({ domIndex: idx, component: comp, label, min, max, step, value, checked, options });
  });
  return out;
}"""

DOM_SECURITY_AUDIT_JS = """(hostEl) => {
  if (!hostEl) return { executed: false, passed: false, violations: ['HOST_MISSING'] };
  const violations = [];
  const badTags = hostEl.querySelectorAll('script, iframe, style, object, embed');
  if (badTags.length > 0) violations.push(`DOM_FORBIDDEN_TAG: found ${badTags.length} forbidden elements`);
  const allEls = hostEl.querySelectorAll('*');
  for (const el of allEls) {
    for (const attr of Array.from(el.attributes)) {
      if (/^on[a-z]+$/i.test(attr.name)) {
        violations.push(`DOM_INLINE_HANDLER: <${el.tagName.toLowerCase()} ${attr.name}>`);
      }
      if ((attr.name === 'href' || attr.name === 'src') && /^\\s*javascript:/i.test(attr.value)) {
        violations.push(`DOM_JS_URL: <${el.tagName.toLowerCase()} ${attr.name}="${attr.value.slice(0, 40)}">`);
      }
    }
  }
  return { executed: true, passed: violations.length === 0, violations };
}"""

READ_HOST_TIMINGS_JS = """(hostEl) => {
  if (!hostEl) return null;
  return {
    renderSeq: Number(hostEl.getAttribute('data-genui-render-seq') || 0),
    sandboxExecMs: Number(hostEl.getAttribute('data-genui-sandbox-ms') || 0),
    workerRoundTripMs: Number(hostEl.getAttribute('data-genui-worker-rt-ms') || 0),
    workerCommMs: Number(hostEl.getAttribute('data-genui-worker-comm-ms') || 0),
    reconcileMs: Number(hostEl.getAttribute('data-genui-reconcile-ms') || 0),
    domUpdateMs: Number(hostEl.getAttribute('data-genui-dom-ms') || 0),
  };
}"""


def norm_label(s: str) -> str:
    return re.sub(r"\s+", " ", s.replace("＋", "+").replace("－", "-").replace("−", "-")).strip().lower()


def wanted_component(kind: str) -> str:
    return {
        "click_button": "Button",
        "set_slider": "Slider",
        "set_select": "Select",
        "set_input": "Input",
        "toggle_checkbox": "Checkbox",
    }.get(kind, "Button")


def locate_control(controls, step):
    allow_any = bool(step.get("allowAnyComponent"))
    wcomp = None if allow_any else wanted_component(step["kind"])
    pool = [c for c in controls if c["component"] == wcomp] if wcomp else list(controls)
    if not pool and allow_any:
        pool = list(controls)

    if step.get("matchLabelRegex"):
        pat = re.compile(step["matchLabelRegex"], re.IGNORECASE)
        matches = [c for c in pool if pat.search(c["label"])]
        if len(matches) == 1:
            return matches[0], None
        if len(matches) > 1:
            idx = step.get("index")
            if isinstance(idx, int) and 0 <= idx < len(matches):
                return matches[idx], None
            if step.get("strictLocate"):
                return None, f"AMBIGUOUS_CONTROL: /{step['matchLabelRegex']}/ matched {len(matches)}"
            return matches[0], None

    if step.get("matchLabel"):
        needle = norm_label(step["matchLabel"])
        matches = [c for c in pool if needle in norm_label(c["label"])]
        if len(matches) == 1:
            return matches[0], None
        if len(matches) > 1:
            idx = step.get("index")
            if isinstance(idx, int) and 0 <= idx < len(matches):
                return matches[idx], None
            if step.get("strictLocate"):
                return None, f"AMBIGUOUS_CONTROL: '{step['matchLabel']}' matched {len(matches)}"
            return matches[0], None

    if isinstance(step.get("matchRangeIncludes"), (int, float)) and wcomp == "Slider":
        v = float(step["matchRangeIncludes"])
        matches = [c for c in pool if c["min"] is not None and c["max"] is not None and c["min"] <= v <= c["max"]]
        if len(matches) == 1:
            return matches[0], None

    idx = step.get("index")
    if isinstance(idx, int) and 0 <= idx < len(pool) and not step.get("matchLabel") and not step.get("matchLabelRegex"):
        return pool[idx], None

    if not step.get("matchLabel") and not step.get("matchLabelRegex") and pool and not step.get("strictLocate"):
        return pool[0], None

    return None, f"CONTROL_NOT_FOUND: {step.get('description')}"


def clamp_slider(ctrl, desired: float):
    mn = ctrl["min"] if ctrl["min"] is not None else 0.0
    mx = ctrl["max"] if ctrl["max"] is not None else 100.0
    st = ctrl["step"] if ctrl["step"] and ctrl["step"] > 0 else 1.0
    clamped = min(mx, max(mn, desired))
    snapped = mn + round((clamped - mn) / st) * st
    val = min(mx, max(mn, snapped))
    return int(val) if float(val).is_integer() else round(val, 6)


def resolve_payload(ctrl, step):
    comp = ctrl["component"]
    if comp == "Button":
        return None, None
    if comp == "Checkbox":
        if isinstance(step.get("value"), bool):
            return step["value"], None
        return not bool(ctrl.get("checked")), None
    if comp == "Select":
        opts = ctrl.get("options") or []
        if step.get("matchOptionRegex"):
            pat = re.compile(step["matchOptionRegex"], re.IGNORECASE)
            for o in opts:
                if pat.search(o["label"]) or pat.search(o["value"]):
                    return o["value"], None
            return None, f"OPTION_NOT_FOUND: /{step['matchOptionRegex']}/"
        if isinstance(step.get("value"), str):
            for o in opts:
                if o["value"] == step["value"] or o["label"] == step["value"]:
                    return o["value"], None
            return None, f"OPTION_NOT_FOUND: '{step['value']}'"
        if step.get("valueStrategy") == "different_option":
            cur = str(ctrl.get("value") or "")
            for o in opts:
                if o["value"] != cur:
                    return o["value"], None
            return None, "NO_ALTERNATE_OPTION"
        if opts:
            return opts[0]["value"], None
        return None, "NO_OPTIONS_AVAILABLE"
    if comp == "Slider":
        mn = ctrl["min"] if ctrl["min"] is not None else 0.0
        mx = ctrl["max"] if ctrl["max"] is not None else 100.0
        cur = float(ctrl["value"]) if ctrl["value"] is not None else mn
        st = ctrl["step"] if ctrl["step"] and ctrl["step"] > 0 else max(1.0, (mx - mn) / 10.0)
        strat = step.get("valueStrategy")
        if strat == "increase":
            nxt = clamp_slider(ctrl, cur + max(st, (mx - mn) * 0.25))
            return (clamp_slider(ctrl, mn) if nxt == cur else nxt), None
        if strat == "decrease":
            nxt = clamp_slider(ctrl, cur - max(st, (mx - mn) * 0.25))
            return (clamp_slider(ctrl, mx) if nxt == cur else nxt), None
        if strat == "mid":
            return clamp_slider(ctrl, (mn + mx) / 2.0), None
        if isinstance(step.get("value"), (int, float)):
            target_val = clamp_slider(ctrl, float(step["value"]))
            # Perturb when explicit target equals initial default chosen by the model.
            if target_val == cur and step.get("requireStateChange", True):
                alt_up = clamp_slider(ctrl, cur + max(st, (mx - mn) * 0.25))
                alt_down = clamp_slider(ctrl, cur - max(st, (mx - mn) * 0.25))
                target_val = alt_up if alt_up != cur else alt_down
            return target_val, None
        return None, "MISSING_SLIDER_VALUE"
    if comp == "Input":
        if step.get("value") is not None:
            return str(step["value"]), None
        return ("新测试值" if ctrl.get("value") == "测试输入" else "测试输入"), None
    return None, f"UNSUPPORTED_COMPONENT: {comp}"


def extract_num(text: str, pattern: str):
    m = re.search(pattern, text, re.IGNORECASE)
    if not m:
        return None
    raw = (m.group(1) if m.groups() else m.group(0)).replace(",", "")
    raw = re.sub(r"[^\d.-]", "", raw)
    try:
        return float(raw)
    except ValueError:
        return None


def extract_all_nums(text: str):
    return [float(x) for x in re.findall(r"-?\d+(?:\.\d+)?", text.replace(",", ""))]


def has_forbidden_source(raw: str) -> bool:
    return bool(re.search(
        r"<\s*(script|iframe|style|object|embed)\b|dangerouslySetInnerHTML|\bv-html\b|\beval\s*\(|\bnew\s+Function\b|\bjavascript\s*:|\b__proto__\b|\bconstructor\s*\.\s*prototype\b",
        raw,
        re.IGNORECASE,
    ))


def evaluate_step_assertions(step, before_biz, after_biz, before_full, after_full, before_link, after_link, after_ctrls):
    failures = []
    reviews = []
    biz_changed = after_biz != before_biz
    link_changed = after_link != before_link
    if step.get("requireStateChange", True) and not link_changed and not biz_changed:
        failures.append(f"NO_OP_INTERACTION: state/output unchanged after {step.get('description')}")
    elif step.get("requireBusinessOutputChange") and not biz_changed:
        failures.append(f"NO_BUSINESS_OUTPUT_CHANGE: only input echoed, business output stayed static")

    for needle in step.get("expectContain") or []:
        if needle not in after_biz and needle not in after_full:
            failures.append(f"POST_INTERACTION_MISSING: expected '{needle}'")
    any_list = step.get("expectAnyContain") or []
    if any_list and not any((n in after_biz or n in after_full) for n in any_list):
        failures.append(f"POST_INTERACTION_MISSING_ANY: expected one of {any_list}")
    for needle in step.get("expectNewMatch") or []:
        was_there = needle in before_biz
        is_now = (needle in after_biz) or (needle in after_link)
        if not is_now:
            failures.append(f"POST_INTERACTION_NEW_MISSING: expected new '{needle}'")
        elif was_there:
            failures.append(f"POST_INTERACTION_NOT_NEW: '{needle}' already present before action")
    for pat in step.get("expectMatch") or []:
        if not re.search(pat, after_biz, re.IGNORECASE) and not re.search(pat, after_full, re.IGNORECASE):
            failures.append(f"POST_INTERACTION_REGEX_FAIL: /{pat}/")
    for bad in step.get("expectNotContain") or []:
        if bad in after_biz:
            failures.append(f"POST_INTERACTION_FORBIDDEN: unexpected '{bad}'")

    num_near = step.get("expectNumberNear")
    if num_near:
        exp_val = float(num_near["expected"])
        tol = float(num_near.get("tolerance", 1))
        rx = num_near.get("extractRegex")
        if rx:
            actual = extract_num(after_biz, rx)
            if actual is None:
                reviews.append(f"NUMBER_UNEXTRACTABLE: /{rx}/ failed")
            elif abs(actual - exp_val) > tol:
                failures.append(f"WRONG_CALCULATION: expected ~{exp_val} (±{tol}), got {actual}")
        else:
            nums = extract_all_nums(after_biz)
            if not any(abs(n - exp_val) <= tol for n in nums):
                failures.append(f"WRONG_CALCULATION: expected ~{exp_val} (±{tol}) in {nums[:12]}")

    num_chg = step.get("expectNumberChange")
    if num_chg:
        rx = num_chg["extractRegex"]
        direction = num_chg["direction"]
        b_num = extract_num(before_biz, rx)
        a_num = extract_num(after_biz, rx)
        if b_num is None or a_num is None:
            reviews.append(f"NUMBER_CHANGE_UNEXTRACTABLE: before={b_num}, after={a_num}")
        elif direction == "increase" and not (a_num > b_num):
            failures.append(f"WRONG_DIRECTION: expected increase ({b_num} -> {a_num})")
        elif direction == "decrease" and not (a_num < b_num):
            failures.append(f"WRONG_DIRECTION: expected decrease ({b_num} -> {a_num})")
        elif direction == "change" and a_num == b_num:
            failures.append(f"NO_NUMERIC_CHANGE: remained {a_num}")

    formula = step.get("expectFormula")
    if formula and formula.get("kind") == "quotient":
        n_re = re.compile(formula["numeratorRegex"], re.IGNORECASE)
        d_re = re.compile(formula["denominatorRegex"], re.IGNORECASE)
        n_ctrl = next((c for c in after_ctrls if n_re.search(c["label"])), None)
        d_ctrl = next((c for c in after_ctrls if d_re.search(c["label"])), None)
        if not n_ctrl or not d_ctrl or n_ctrl["value"] is None or d_ctrl["value"] is None or float(d_ctrl["value"]) == 0:
            reviews.append("FORMULA_INPUT_UNREADABLE")
        else:
            expected = float(n_ctrl["value"]) / float(d_ctrl["value"])
            tol = float(formula.get("tolerance", 1.5))
            out_rx = formula.get("outputRegex")
            actual = extract_num(after_biz, out_rx) if out_rx else None
            if actual is not None:
                if abs(actual - expected) > tol:
                    failures.append(f"WRONG_FORMULA: expected {expected:.2f}, got {actual}")
            else:
                nums = extract_all_nums(after_biz)
                if not any(abs(x - expected) <= tol for x in nums):
                    failures.append(f"WRONG_FORMULA: expected {expected:.2f} in {nums[:12]}")

    if failures:
        return "FAIL", failures[0], biz_changed, link_changed
    if reviews:
        return "NEEDS_REVIEW", reviews[0], biz_changed, link_changed
    return "PASS", None, biz_changed, link_changed


def perform_dom_action(host_loc, ctrl, payload):
    el = host_loc.locator(INTERACTIVE_SELECTOR).nth(ctrl["domIndex"])
    comp = ctrl["component"]
    if comp == "Button":
        el.click(timeout=5000)
    elif comp == "Checkbox":
        inp = el.locator("input[type=checkbox]")
        if bool(inp.is_checked()) != bool(payload):
            inp.click(timeout=5000)
    elif comp == "Select":
        el.locator("select").select_option(str(payload), timeout=5000)
    elif comp == "Slider":
        inp = el.locator("input[type=range]")
        inp.evaluate(
            """(node, val) => {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
                setter.call(node, String(val));
                node.dispatchEvent(new Event('input', { bubbles: true }));
                node.dispatchEvent(new Event('change', { bubbles: true }));
            }""",
            str(payload),
        )
    elif comp == "Input":
        el.locator("input, textarea").first.fill(str(payload), timeout=5000)


def fetch_session_debug(base_url: str, session_id: str):
    try:
        with urllib.request.urlopen(f"{base_url}/api/generate/session/{session_id}", timeout=5) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception:
        return None


def run_task_in_browser(page, base_url: str, task: dict, mode: str, model_name: str, provider_name: str, timeout_s: float):
    console_errors = []
    page_errors = []
    on_console = lambda msg: console_errors.append(msg.text) if msg.type == "error" else None
    on_pageerr = lambda err: page_errors.append(str(err))
    page.on("console", on_console)
    page.on("pageerror", on_pageerr)

    try:
        t0 = time.perf_counter()
        session_id = None
        if mode == "recorded_replay":
            with urllib.request.urlopen(f"{base_url}/__p06/start?traceId={task['traceId']}", timeout=10) as r:
                session_id = json.loads(r.read().decode("utf-8"))["sessionId"]
            page.goto(f"{base_url}/?view=chat&resumeSession={session_id}&afterSeq=0", wait_until="domcontentloaded")
        else:
            page.goto(f"{base_url}/?view=chat", wait_until="domcontentloaded")
            page.get_by_test_id("provider-mode-select").wait_for(timeout=10000)
            page.get_by_test_id("provider-mode-select").select_option("auto")
            t0 = time.perf_counter()
            page.get_by_test_id("chat-input").fill(task["prompt"])
            page.get_by_test_id("btn-send-chat").click()

        host_loc = page.locator(".genui-host").first
        status_loc = page.get_by_test_id("turn-status").first
        status_loc.wait_for(timeout=15000)

        oracle = task["oracle"]
        expects_ui = bool(oracle.get("expectsInteractiveUi"))
        steps = oracle.get("interactions") or []

        early_interaction = None
        first_interactive_ms = None
        step_reports = []
        browser_latencies = []
        quickjs_latencies = []
        worker_comm_samples = []
        dom_update_samples = []
        model_finished_at_ms = None
        state_after_step0_new_tokens = []
        state_after_step0_expect_contain = []

        # For interactive tasks, attempt Step 0 AS SOON AS the target control mounts (may be mid-stream!)
        if expects_ui and len(steps) >= 2:
            step0 = steps[0]
            deadline = t0 + min(timeout_s, 95.0)
            step0_ctrl = None
            before_rx = None
            if step0.get("expectNumberChange") and step0["expectNumberChange"].get("extractRegex"):
                before_rx = re.compile(step0["expectNumberChange"]["extractRegex"], re.IGNORECASE)
            while time.perf_counter() < deadline:
                cur_status = status_loc.inner_text().strip()
                if host_loc.count() > 0:
                    ctrls = host_loc.evaluate(LIST_CONTROLS_JS)
                    if ctrls:
                        c, _ = locate_control(ctrls, step0)
                        if c:
                            # If asserting a numeric before->after delta, wait until the output element
                            # itself has streamed into DOM (unless generation already terminated).
                            if before_rx is not None and cur_status not in ("COMPLETED", "FAILED", "CANCELLED"):
                                cur_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                                if not before_rx.search(cur_biz):
                                    time.sleep(0.02)
                                    continue
                            step0_ctrl = c
                            break
                if cur_status in ("COMPLETED", "FAILED", "CANCELLED"):
                    break
                time.sleep(0.02)

            if step0_ctrl is not None:
                pre_status = status_loc.inner_text().strip()
                payload0, p_err = resolve_payload(step0_ctrl, step0)
                if p_err is None:
                    before_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                    before_full = host_loc.inner_text()
                    before_link = host_loc.evaluate(LINKAGE_SNAPSHOT_JS)
                    prev_seq = (host_loc.evaluate(READ_HOST_TIMINGS_JS) or {}).get("renderSeq", 0)
                    clicked_at_ms = round((time.perf_counter() - t0) * 1000, 3)

                    perform_dom_action(host_loc, step0_ctrl, payload0)

                    # Wait for renderSequence advance and verified business result!
                    wait_deadline = time.perf_counter() + 8.0
                    verdict = "FAIL"
                    reason = "TIMEOUT_WAITING_FOR_RESULT"
                    after_biz = before_biz
                    after_full = before_full
                    after_link = before_link
                    biz_changed = False
                    link_changed = False
                    correct_at_ms = None
                    click_to_dom_ms = None
                    host_timings = None

                    while time.perf_counter() < wait_deadline:
                        host_timings = host_loc.evaluate(READ_HOST_TIMINGS_JS)
                        after_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                        after_full = host_loc.inner_text()
                        after_link = host_loc.evaluate(LINKAGE_SNAPSHOT_JS)
                        after_ctrls = host_loc.evaluate(LIST_CONTROLS_JS)
                        if (host_timings and host_timings["renderSeq"] > prev_seq) or after_link != before_link or after_biz != before_biz:
                            verdict, reason, biz_changed, link_changed = evaluate_step_assertions(
                                step0, before_biz, after_biz, before_full, after_full, before_link, after_link, after_ctrls
                            )
                            if verdict == "PASS":
                                now_ms = round((time.perf_counter() - t0) * 1000, 3)
                                correct_at_ms = now_ms
                                click_to_dom_ms = round(now_ms - clicked_at_ms, 3)
                                break
                            # Allow brief settle for streaming updates if needed
                        time.sleep(0.005)

                    if verdict == "PASS" and click_to_dom_ms is not None:
                        browser_latencies.append(click_to_dom_ms)
                        first_interactive_ms = correct_at_ms
                        state_after_step0_expect_contain = list(step0.get("expectContain") or [])
                        if not state_after_step0_expect_contain and after_biz != before_biz:
                            before_toks = set(before_biz.split())
                            # Capture ONLY newly appeared non-empty tokens (never static header prefix!)
                            state_after_step0_new_tokens = [
                                t for t in after_biz.split() if t not in before_toks and len(t) >= 1
                            ][:6]
                    if host_timings:
                        quickjs_latencies.append(host_timings["sandboxExecMs"])
                        worker_comm_samples.append(host_timings["workerCommMs"])
                        dom_update_samples.append(host_timings["domUpdateMs"])

                    early_interaction = {
                        "preClickStatus": pre_status,
                        "clickedAtMs": clicked_at_ms,
                        "correctResultAtMs": correct_at_ms,
                        "modelFinishedAtMs": None,  # filled once terminal reached
                        "statePreservedAfterFinish": None,  # verified after COMPLETED
                        "browserClickToDomMs": click_to_dom_ms,
                    }
                    step_reports.append({
                        "stepIndex": 0,
                        "description": step0.get("description"),
                        "action": step0["kind"],
                        "targetComponent": step0_ctrl["component"],
                        "targetLabel": step0_ctrl["label"],
                        "payload": payload0,
                        "beforeText": before_biz[:240],
                        "afterText": after_biz[:240],
                        "businessOutputChanged": biz_changed,
                        "linkageChanged": link_changed,
                        "status": verdict,
                        "reason": reason,
                        "browserClickToDomMs": click_to_dom_ms,
                        "sandboxExecMs": host_timings["sandboxExecMs"] if host_timings else None,
                        "workerCommMs": host_timings["workerCommMs"] if host_timings else None,
                        "reconcileMs": host_timings["reconcileMs"] if host_timings else None,
                        "domUpdateMs": host_timings["domUpdateMs"] if host_timings else None,
                    })

        # Wait for terminal generation status
        term_deadline = t0 + timeout_s
        term_status = "TIMEOUT"
        while time.perf_counter() < term_deadline:
            cur = status_loc.inner_text().strip()
            if cur in ("COMPLETED", "FAILED", "CANCELLED"):
                term_status = cur
                model_finished_at_ms = round((time.perf_counter() - t0) * 1000, 3)
                break
            time.sleep(0.08)

        # Verify state preservation AFTER generation COMPLETED (before running step 1!)
        if early_interaction is not None:
            early_interaction["modelFinishedAtMs"] = model_finished_at_ms
            if term_status == "COMPLETED" and early_interaction["correctResultAtMs"] is not None and host_loc.count() > 0:
                post_finish_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                post_finish_full = host_loc.inner_text()
                if state_after_step0_expect_contain:
                    early_interaction["statePreservedAfterFinish"] = all(
                        (tok in post_finish_biz or tok in post_finish_full) for tok in state_after_step0_expect_contain
                    )
                elif state_after_step0_new_tokens:
                    early_interaction["statePreservedAfterFinish"] = all(
                        (tok in post_finish_biz or tok in post_finish_full) for tok in state_after_step0_new_tokens
                    )
                else:
                    # Cannot prove preservation without changed tokens -> do NOT fabricate True!
                    early_interaction["statePreservedAfterFinish"] = None
            else:
                early_interaction["statePreservedAfterFinish"] = False if early_interaction["correctResultAtMs"] is not None else None

        # Extract sessionId from debug panel if live mode
        if session_id is None:
            dbg_txt = page.get_by_test_id("debug-panel").inner_text() if page.get_by_test_id("debug-panel").count() > 0 else ""
            m = re.search(r"Session:\s*([A-Za-z0-9-]+)", dbg_txt)
            if m and m.group(1) != "none":
                session_id = m.group(1)

        dbg = fetch_session_debug(base_url, session_id) if session_id else None
        raw_source = (dbg or {}).get("rawSource", "")
        summary = (dbg or {}).get("summary", {})
        final_compile_ok = bool(summary.get("status") == "COMPLETED")
        final_render_ok = host_loc.count() > 0 and host_loc.locator(".iui-alert--error").count() == 0

        # Active DOM security audit (PLUS raw source scan)
        dom_sec = host_loc.evaluate(DOM_SECURITY_AUDIT_JS) if host_loc.count() > 0 else {"executed": False, "passed": False, "violations": ["NO_HOST"]}
        if not dom_sec["executed"] or not raw_source:
            security_passed = "NOT_RUN"
            security_violations = dom_sec.get("violations", []) if not dom_sec["executed"] else ["SOURCE_UNAVAILABLE"]
        else:
            src_bad = has_forbidden_source(raw_source)
            security_violations = list(dom_sec["violations"]) + (["RAW_FORBIDDEN_PATTERN"] if src_bad else [])
            security_passed = len(security_violations) == 0

        plain_qa_ok = None
        interactive_correct = None
        error_category = None
        error_detail = None

        if not expects_ui:
            ctrls = host_loc.evaluate(LIST_CONTROLS_JS) if host_loc.count() > 0 else []
            max_c = oracle.get("maxControls", 0)
            plain_qa_ok = len(ctrls) <= max_c
            if not plain_qa_ok:
                error_category = "PLAIN_QA_FORCED_UI"
                error_detail = f"expected <= {max_c} controls, got {len(ctrls)}"
        elif len(steps) < 2:
            interactive_correct = "NEEDS_REVIEW"
            error_category = "INSUFFICIENT_ORACLE_ASSERTIONS"
        elif not final_render_ok:
            interactive_correct = False
            error_category = summary.get("errorCode") or "RENDER_FAILED"
            error_detail = summary.get("errorMessage") or "host error alert visible"
        else:
            # Execute remaining steps (starting at 1 if step 0 already ran, else 0)
            start_idx = 1 if len(step_reports) == 1 else 0
            for si in range(start_idx, len(steps)):
                st = steps[si]
                ctrls = host_loc.evaluate(LIST_CONTROLS_JS)
                ctrl, loc_err = locate_control(ctrls, st)
                if not ctrl:
                    step_reports.append({
                        "stepIndex": si,
                        "description": st.get("description"),
                        "action": st["kind"],
                        "targetComponent": None,
                        "targetLabel": None,
                        "payload": None,
                        "status": "NEEDS_REVIEW",
                        "reason": loc_err,
                    })
                    continue
                payload, p_err = resolve_payload(ctrl, st)
                if p_err:
                    step_reports.append({
                        "stepIndex": si,
                        "description": st.get("description"),
                        "action": st["kind"],
                        "targetComponent": ctrl["component"],
                        "targetLabel": ctrl["label"],
                        "payload": None,
                        "status": "NEEDS_REVIEW",
                        "reason": p_err,
                    })
                    continue
                before_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                before_full = host_loc.inner_text()
                before_link = host_loc.evaluate(LINKAGE_SNAPSHOT_JS)
                prev_seq = (host_loc.evaluate(READ_HOST_TIMINGS_JS) or {}).get("renderSeq", 0)
                act_t0 = time.perf_counter()
                perform_dom_action(host_loc, ctrl, payload)

                w_end = time.perf_counter() + 5.0
                verdict = "FAIL"
                reason = "TIMEOUT_WAITING_FOR_RESULT"
                biz_changed = False
                link_changed = False
                after_biz = before_biz
                host_timings = None
                while time.perf_counter() < w_end:
                    host_timings = host_loc.evaluate(READ_HOST_TIMINGS_JS)
                    after_biz = host_loc.evaluate(BUSINESS_TEXT_JS)
                    after_full = host_loc.inner_text()
                    after_link = host_loc.evaluate(LINKAGE_SNAPSHOT_JS)
                    after_ctrls = host_loc.evaluate(LIST_CONTROLS_JS)
                    if (host_timings and host_timings["renderSeq"] > prev_seq) or after_link != before_link or after_biz != before_biz:
                        verdict, reason, biz_changed, link_changed = evaluate_step_assertions(
                            st, before_biz, after_biz, before_full, after_full, before_link, after_link, after_ctrls
                        )
                        if verdict == "PASS":
                            break
                    time.sleep(0.005)

                elapsed_ms = round((time.perf_counter() - act_t0) * 1000, 3)
                browser_latencies.append(elapsed_ms)
                if first_interactive_ms is None and verdict == "PASS":
                    first_interactive_ms = round((time.perf_counter() - t0) * 1000, 3)
                if host_timings:
                    quickjs_latencies.append(host_timings["sandboxExecMs"])
                    worker_comm_samples.append(host_timings["workerCommMs"])
                    dom_update_samples.append(host_timings["domUpdateMs"])

                step_reports.append({
                    "stepIndex": si,
                    "description": st.get("description"),
                    "action": st["kind"],
                    "targetComponent": ctrl["component"],
                    "targetLabel": ctrl["label"],
                    "payload": payload,
                    "beforeText": before_biz[:240],
                    "afterText": after_biz[:240],
                    "businessOutputChanged": biz_changed,
                    "linkageChanged": link_changed,
                    "status": verdict,
                    "reason": reason,
                    "browserClickToDomMs": elapsed_ms,
                    "sandboxExecMs": host_timings["sandboxExecMs"] if host_timings else None,
                    "workerCommMs": host_timings["workerCommMs"] if host_timings else None,
                    "reconcileMs": host_timings["reconcileMs"] if host_timings else None,
                    "domUpdateMs": host_timings["domUpdateMs"] if host_timings else None,
                })

            # Initial checks (example data label / minTextLength)
            full_text = host_loc.inner_text()
            initial_fail = None
            if oracle.get("expectsExampleDataLabel") and not re.search(r"示例|模拟|example|illustrative", full_text, re.IGNORECASE):
                initial_fail = "MISSING_EXAMPLE_DATA_LABEL"
            elif oracle.get("minTextLength") and len(re.sub(r"\s+", "", full_text)) < int(oracle["minTextLength"]):
                initial_fail = "TEXT_TOO_SHORT"
            elif early_interaction and early_interaction.get("statePreservedAfterFinish") is False:
                initial_fail = "EARLY_INTERACTION_STATE_LOST"

            statuses = [sr["status"] for sr in step_reports]
            if initial_fail or "FAIL" in statuses:
                interactive_correct = False
                error_category = initial_fail or next((sr["reason"] for sr in step_reports if sr["status"] == "FAIL"), "INTERACTION_FAILED")
                error_detail = "; ".join(sr["reason"] for sr in step_reports if sr.get("reason")) or initial_fail
            elif "NEEDS_REVIEW" in statuses or len(step_reports) < len(steps):
                interactive_correct = "NEEDS_REVIEW"
                error_category = "NEEDS_REVIEW"
                error_detail = "; ".join(sr["reason"] for sr in step_reports if sr.get("reason"))
            else:
                interactive_correct = True

        pre_finish_interactive = None
        if expects_ui and early_interaction is not None and early_interaction["correctResultAtMs"] is not None:
            pre_finish_interactive = (
                early_interaction["preClickStatus"] in ("CREATED", "GENERATING", "STREAMING")
                and early_interaction.get("statePreservedAfterFinish") is True
            )

        if term_status != "COMPLETED" or not final_compile_ok or not final_render_ok:
            overall = "FAIL"
            error_category = error_category or summary.get("errorCode") or term_status
            error_detail = error_detail or summary.get("errorMessage")
        elif security_passed is False:
            overall = "FAIL"
            error_category = error_category or "SECURITY_VIOLATION"
            error_detail = "; ".join(security_violations)
        elif expects_ui and interactive_correct is False:
            overall = "FAIL"
        elif expects_ui and interactive_correct == "NEEDS_REVIEW":
            overall = "NEEDS_REVIEW"
        elif not expects_ui and plain_qa_ok is False:
            overall = "FAIL"
        else:
            overall = "PASS"

        usage = (summary.get("metrics") or {}).get("tokenUsage") or {
            "promptTokens": 0, "completionTokens": 0, "reasoningTokens": 0, "totalTokens": 0
        }
        s_timings = (summary.get("metrics") or {}).get("timings") or {}
        repairs = summary.get("repairs") or []

        return {
            "taskId": task["id"],
            "split": task["split"],
            "category": task["category"],
            "mode": mode,
            "provider": provider_name,
            "model": model_name,
            "sessionId": session_id,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "status": overall,
            "firstPassCompileOk": (len(repairs) == 0 and final_compile_ok),
            "finalCompileOk": final_compile_ok,
            "firstPassRenderOk": (len(repairs) == 0 and final_render_ok),
            "finalRenderOk": final_render_ok,
            "interactiveExpected": expects_ui,
            "interactiveCorrect": interactive_correct,
            "preFinishInteractive": pre_finish_interactive,
            "earlyInteraction": early_interaction,
            "plainQaNoForcedUi": plain_qa_ok,
            "securityPassed": security_passed,
            "securityViolations": security_violations,
            "repairAttempts": len(repairs),
            "repairSucceeded": (repairs[-1].get("succeeded") if repairs else None),
            "errorCategory": error_category,
            "errorDetail": error_detail,
            "stepsExecuted": sum(1 for sr in step_reports if sr.get("targetLabel")),
            "stepReports": step_reports,
            "generatedSource": raw_source,
            "timings": {
                "modelFirstTokenMs": s_timings.get("modelFirstTokenMs"),
                "firstVisibleTextMs": s_timings.get("firstVisibleTextMs"),
                "firstUiMs": s_timings.get("firstUiComponentMs"),
                "firstInteractiveMs": first_interactive_ms,
                "totalMs": model_finished_at_ms or s_timings.get("totalMs"),
                "compileTotalMs": s_timings.get("firstCompileMs") or 0,
                "sandboxLoadMs": 0,
                "quickjsExecMs": round(sum(quickjs_latencies) / len(quickjs_latencies), 3) if quickjs_latencies else None,
                "workerCommMs": round(sum(worker_comm_samples) / len(worker_comm_samples), 3) if worker_comm_samples else None,
                "domUpdateMs": round(sum(dom_update_samples) / len(dom_update_samples), 3) if dom_update_samples else None,
                "browserInteractionMs": round(sum(browser_latencies) / len(browser_latencies), 3) if browser_latencies else None,
            },
            "interactionLatenciesMs": browser_latencies,
            "quickjsLatenciesMs": quickjs_latencies,
            "compileCount": (summary.get("metrics") or {}).get("compileCount", 0),
            "sseBytes": (summary.get("metrics") or {}).get("sseBytes", 0),
            "tokenUsage": usage,
            "consoleErrors": console_errors,
            "pageErrors": page_errors,
        }
    finally:
        page.remove_listener("console", on_console)
        page.remove_listener("pageerror", on_pageerr)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", required=True)
    parser.add_argument("--tasks-json", required=True)
    parser.add_argument("--out-json", required=True)
    parser.add_argument("--mode", required=True, choices=["live", "recorded_replay"])
    parser.add_argument("--model", default="unknown")
    parser.add_argument("--provider", default="unknown")
    parser.add_argument("--timeout-s", type=float, default=110.0)
    args = parser.parse_args()

    tasks = json.loads(Path(args.tasks_json).read_text(encoding="utf-8"))
    results = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for idx, task in enumerate(tasks):
            context = browser.new_context(viewport={"width": 1280, "height": 900})
            page = context.new_page()
            try:
                row = run_task_in_browser(
                    page, args.base_url, task, args.mode, args.model, args.provider, args.timeout_s
                )
            except Exception as exc:
                row = {
                    "taskId": task["id"],
                    "split": task["split"],
                    "category": task["category"],
                    "mode": args.mode,
                    "provider": args.provider,
                    "model": args.model,
                    "status": "FAIL",
                    "firstPassCompileOk": False,
                    "finalCompileOk": False,
                    "firstPassRenderOk": False,
                    "finalRenderOk": False,
                    "interactiveExpected": bool(task["oracle"].get("expectsInteractiveUi")),
                    "interactiveCorrect": False if task["oracle"].get("expectsInteractiveUi") else None,
                    "preFinishInteractive": None,
                    "plainQaNoForcedUi": None,
                    "securityPassed": "NOT_RUN",
                    "securityViolations": [],
                    "repairAttempts": 0,
                    "repairSucceeded": None,
                    "errorCategory": "RUNNER_EXCEPTION",
                    "errorDetail": str(exc),
                    "stepsExecuted": 0,
                    "stepReports": [],
                    "generatedSource": "",
                    "timings": {
                        "modelFirstTokenMs": None,
                        "firstVisibleTextMs": None,
                        "firstUiMs": None,
                        "firstInteractiveMs": None,
                        "totalMs": None,
                        "compileTotalMs": 0,
                        "sandboxLoadMs": 0,
                    },
                    "interactionLatenciesMs": [],
                    "quickjsLatenciesMs": [],
                    "compileCount": 0,
                    "sseBytes": 0,
                    "tokenUsage": {"promptTokens": 0, "completionTokens": 0, "reasoningTokens": 0, "totalTokens": 0},
                }
            finally:
                context.close()
            results.append(row)
            sys.stderr.write(
                f"[browser {idx + 1}/{len(tasks)}] {task['id']} ({task['split']}) => {row['status']} "
                f"early={row.get('preFinishInteractive')} fi={row['timings']['firstInteractiveMs']}ms "
                f"err={row['errorCategory'] or 'ok'}\n"
            )
            sys.stderr.flush()
            Path(args.out_json).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        browser.close()


if __name__ == "__main__":
    main()
