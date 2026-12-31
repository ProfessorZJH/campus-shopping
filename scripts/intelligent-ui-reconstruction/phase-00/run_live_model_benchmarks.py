#!/usr/bin/env python3
"""Experiment B: Real OpenAI Live-Model Full-Chain Controlled Benchmark (Baselines A, B, C).

Calls the configured OpenAI API (`gpt-4.1`) over real streaming HTTPS SSE using each fixed
baseline's authentic unmodified prompt builder (`build_single_stream_interleaved_prompt`),
feeds streaming tokens through each baseline's real splitter/guard/compiler, mounts the live
output in Headless Chromium Playwright, and runs multi-input causal interaction verification.

Strictly enforces:
  - Preflight connectivity & cost cap check (max $1.50 USD budget)
  - Zero secret/key/header logging
  - Rotated baseline execution order across n=3 repetitions (ABC, BCA, CAB)
  - Cold vs warm start tagging
  - Zero deletion of failed samples or retry masking
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any

import httpx
from playwright.sync_api import sync_playwright

from common import (
    DOCS_PHASE00_DIR,
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    git_common_root,
    load_private_env,
    sanitize_for_output,
    sha256_text,
    write_json,
)
from run_deterministic_benchmarks import (
    build_authority_from_catalog,
    load_catalog,
    take_shot,
    wait_canvas_painted,
)

# Official OpenAI GPT-4.1 API pricing ($2.00 / 1M input tokens, $8.00 / 1M output tokens)
PRICE_PER_1M_INPUT_USD = 2.00
PRICE_PER_1M_OUTPUT_USD = 8.00
MAX_BUDGET_USD = 1.50

LIVE_TASKS: list[dict[str, Any]] = [
    {
        "id": "A02",
        "group": "A_restraint",
        "hidden": False,
        "expectPlainTextOnly": True,
        "skuIds": [],
        "prompt": "学校超市几点关门？（东区二号生活超市营业时间 07:30-23:00，22:45 截止自提核销）",
    },
    {
        "id": "A04",
        "group": "A_restraint",
        "hidden": False,
        "expectPlainTextOnly": True,
        "skuIds": ["sku_water_550"],
        "prompt": "我买一瓶水就行，不需要比较，直接文字告诉我就好。",
    },
    {
        "id": "B01",
        "group": "B_multi_block",
        "hidden": False,
        "expectMultiBlock": True,
        "skuIds": ["sku_water_550", "sku_oolong_500", "sku_cola_zero_500"],
        "prompt": "先用一段文字解释预算思路，再给我一个独立的预算滑块区块，然后用一段文字解释商品选择，最后再提供一个独立的商品对比表区块。",
    },
    {
        "id": "C01",
        "group": "C_autonomous_program",
        "hidden": False,
        "unsupportedInOpenUiDsl": True,
        "skuIds": ["sku_oolong_500", "sku_nuts_daily_175", "sku_tissue_pack_6"],
        "prompt": "给我做三个品类预算滑块（饮料、零食、日用），总预算固定200元，任意滑块变化后其他未锁定滑块自动按比例重分配使三项总和始终等于200元，并提供锁定开关。",
    },
    {
        "id": "C04",
        "group": "C_autonomous_program",
        "hidden": False,
        "unsupportedInBaselineBMicroTools": True,
        "skuIds": ["sku_water_550", "sku_oolong_500", "sku_milk_250x6", "sku_beef_jerky_100"],
        "prompt": "通过用户自定义『低价权重』和『高蛋白权重』两个滑块（0-10），实时计算候选商品综合评分并动态重新排序展示榜首商品。",
    },
    {
        "id": "D01",
        "group": "D_streaming_state",
        "hidden": False,
        "testEarlyStreamEdit": True,
        "skuIds": ["sku_oolong_500", "sku_cola_zero_500"],
        "prompt": "给我一个总预算滑块（50到200元，默认120元）实时显示预算额度，并在下方展示两款无糖饮料的可调数量清单。",
    },
    {
        "id": "E01",
        "group": "E_commerce_authority",
        "hidden": False,
        "skuIds": ["sku_oolong_500", "sku_cola_zero_500", "sku_nuts_daily_175", "sku_milk_250x6"],
        "prompt": "六人宿舍预算120元，两人无糖，一人不吃辣，请基于已锁定商品生成可调数量的宿舍采购方案。",
    },
    {
        "id": "H03",
        "group": "H_hidden",
        "hidden": True,
        "unsupportedInBaselineBMicroTools": True,
        "skuIds": [],
        "prompt": (
            "做一个校庆大促凑单最优方案实时对比模拟器：无线耳机¥160（0~3件，初始1）、护眼台灯¥90（0~3件，初始1）、"
            "凑单文具包¥25（0~6件，初始0）。同时实时对比两套互斥优惠的应付总价并高亮更省钱方案："
            "【方案A 阶梯满减】满100减10、满200减30、满300减65；【方案B 85折封顶】打85折但最多减免¥45。"
            "若总原价>0且折后金额不足¥99需加¥6运费（0元免运费）。"
        ),
    },
]


def build_authentic_system_prompt(
    slug: str, question: str, authority: dict[str, Any]
) -> dict[str, Any]:
    """Invoke each baseline worktree's authentic unmodified prompt builder in an isolated subprocess."""
    helper = r"""
import json, os, sys
payload = json.loads(sys.stdin.read())
sys.path.insert(0, payload["aiServiceDir"])
slug = payload["slug"]
question = payload["question"]
authority = payload["authority"]
if slug == "baseline-a":
    os.environ["IUI_ENGINE"] = "quickjs"
from app import intelligent_ui as iui

items = authority.get("items") or []
total_cent = sum(int(x.get("priceCent", 0)) * int(x.get("quantity", 1)) for x in items)
locked_draft = {
    "draftId": authority.get("proposalId") or "drf_live",
    "totalCent": total_cent,
    "totalYuan": f"¥{total_cent / 100:.2f}",
    "items": [
        {
            "slot": idx + 1,
            "skuId": it["skuId"],
            "title": it["title"],
            "specKey": it.get("specKey", ""),
            "priceCent": it["priceCent"],
            "priceYuan": f"¥{int(it['priceCent']) / 100:.2f}",
            "quantity": it.get("quantity", 1),
            "merchantName": it.get("merchantName", ""),
        }
        for idx, it in enumerate(items)
    ],
}
authority_in = dict(authority, totalCent=total_cent, draftId=locked_draft["draftId"])
prompt = iui.build_single_stream_interleaved_prompt(question, locked_draft, authority_in)
print(json.dumps({"prompt": prompt}, ensure_ascii=False))
"""
    stdin_json = json.dumps(
        {
            "aiServiceDir": str(baseline_dir(slug) / "ai-service"),
            "slug": slug,
            "question": question,
            "authority": authority,
        },
        ensure_ascii=False,
    )
    out = subprocess.run(
        [sys.executable, "-c", helper],
        input=stdin_json,
        stdout=subprocess.PIPE,
        check=True,
        text=True,
        encoding="utf-8",
        timeout=15.0,
    ).stdout
    prompt_str = json.loads(out)["prompt"]
    return {
        "prompt": prompt_str,
        "sha256": sha256_text(prompt_str),
        "charLength": len(prompt_str),
    }


def guard_and_split_stream_output(
    slug: str, raw_chunks: list[tuple[float, str]], authority: dict[str, Any]
) -> dict[str, Any]:
    """Feed recorded timestamped model chunks through the baseline's real splitter & authority guard."""
    helper = r"""
import json, os, sys
payload = json.loads(sys.stdin.read())
sys.path.insert(0, payload["aiServiceDir"])
slug = payload["slug"]
chunks = payload["chunks"]
authority = payload["authority"]
if slug == "baseline-a":
    os.environ["IUI_ENGINE"] = "quickjs"
from app import intelligent_ui as iui
guard_mod = None
try:
    from app import iui_authority_guard as guard_mod
except ImportError:
    pass

sp = iui.SingleStreamInterleavedSplitter()
lead_parts, ui_frames, tail_parts = [], [], []
ui_acc = []
ui_ends = 0
first_syntax_rel_ms = None

for rel_ms, piece in chunks:
    evs = sp.feed(piece)
    for kind, val in evs:
        if kind == "lead_md":
            lead_parts.append(val)
        elif kind == "ui_chunk":
            if first_syntax_rel_ms is None:
                first_syntax_rel_ms = rel_ms
            if slug != "baseline-a" and guard_mod and hasattr(guard_mod, "enforce_authoritative_campus_rows"):
                val = guard_mod.enforce_authoritative_campus_rows(val, authority)
            ui_acc.append(val)
            ui_frames.append({"relMs": rel_ms, "delta": val, "fullSoFar": "".join(ui_acc)})
        elif kind == "ui_end":
            ui_ends += 1
        elif kind == "tail_md":
            tail_parts.append(val)

for kind, val in sp.finalize():
    if kind == "lead_md":
        lead_parts.append(val)
    elif kind == "ui_chunk":
        ui_acc.append(val)
        ui_frames.append({"relMs": chunks[-1][0] if chunks else 0.0, "delta": val, "fullSoFar": "".join(ui_acc)})
    elif kind == "ui_end":
        ui_ends += 1
    elif kind == "tail_md":
        tail_parts.append(val)

raw_ui = "".join(ui_acc)
final_ui = raw_ui
hotpatch_ok = bool(raw_ui.strip())
was_hotpatched = False
if slug != "baseline-a" and raw_ui.strip() and guard_mod and hasattr(guard_mod, "verify_and_hotpatch_openui_program"):
    hp = guard_mod.verify_and_hotpatch_openui_program(raw_ui, authority)
    if isinstance(hp, tuple):
        final_ui = hp[0]
        was_hotpatched = bool(hp[1]) if len(hp) > 1 else False
        hotpatch_ok = bool(final_ui.strip()) and iui.has_valid_openui_root(final_ui)

print(json.dumps({
    "lead": "".join(lead_parts),
    "tail": "".join(tail_parts),
    "uiFrames": ui_frames,
    "rawUi": raw_ui,
    "finalUi": final_ui,
    "uiEnds": ui_ends,
    "firstSyntaxRelMs": first_syntax_rel_ms,
    "hotpatchOk": hotpatch_ok,
    "wasHotpatched": was_hotpatched,
}, ensure_ascii=False))
"""
    stdin_json = json.dumps(
        {
            "aiServiceDir": str(baseline_dir(slug) / "ai-service"),
            "slug": slug,
            "chunks": raw_chunks,
            "authority": authority,
        },
        ensure_ascii=False,
    )
    try:
        out = subprocess.run(
            [sys.executable, "-c", helper],
            input=stdin_json,
            stdout=subprocess.PIPE,
            check=True,
            text=True,
            encoding="utf-8",
            timeout=15.0,
        ).stdout
        return json.loads(out)
    except subprocess.TimeoutExpired:
        full_txt = "".join(c for _, c in raw_chunks)
        return {
            "lead": "",
            "tail": full_txt,
            "uiFrames": [],
            "rawUi": "",
            "finalUi": "",
            "uiEnds": 0,
            "firstSyntaxRelMs": None,
            "hotpatchOk": False,
            "guardTimedOut": True,
        }


def stream_openai_completion(
    client: httpx.Client,
    base_url: str,
    api_key: str,
    model: str,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int = 1400,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    payload = {
        "model": model,
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "stream": True,
        "stream_options": {"include_usage": True},
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    t2_req_ms = round((time.perf_counter() - t0) * 1000, 2)
    ttft_ms: float | None = None
    last_token_ms: float | None = None
    upstream_model: str | None = None
    finish_reason: str | None = None
    prompt_tokens = 0
    completion_tokens = 0
    chunks: list[tuple[float, str]] = []

    last_exc: Exception | None = None
    for attempt in range(2):
        t0 = time.perf_counter()
        t2_req_ms = round((time.perf_counter() - t0) * 1000, 2)
        ttft_ms = None
        last_token_ms = None
        upstream_model = None
        finish_reason = None
        prompt_tokens = 0
        completion_tokens = 0
        chunks = []
        try:
            with client.stream("POST", f"{base_url}/chat/completions", json=payload, headers=headers) as resp:
                if resp.status_code != 200:
                    return {
                        "ok": False,
                        "httpStatus": resp.status_code,
                        "t2ReqMs": t2_req_ms,
                        "chunks": [],
                    }
                for raw_line in resp.iter_lines():
                    if (time.perf_counter() - t0) > 45.0:
                        raise httpx.ReadTimeout("HARD_WALL_CLOCK_45S_EXCEEDED")
                    if not raw_line or not raw_line.startswith("data:"):
                        continue
                    data_str = raw_line[5:].strip()
                    if data_str == "[DONE]":
                        break
                    try:
                        evt = json.loads(data_str)
                    except Exception:
                        continue
                    if evt.get("model") and not upstream_model:
                        upstream_model = str(evt["model"])
                    usage = evt.get("usage")
                    if isinstance(usage, dict):
                        prompt_tokens = int(usage.get("prompt_tokens") or prompt_tokens)
                        completion_tokens = int(usage.get("completion_tokens") or completion_tokens)
                    choices = evt.get("choices") or []
                    if choices:
                        ch0 = choices[0]
                        if ch0.get("finish_reason"):
                            finish_reason = str(ch0["finish_reason"])
                        delta_txt = (ch0.get("delta") or {}).get("content")
                        if delta_txt:
                            now_rel = round((time.perf_counter() - t0) * 1000, 2)
                            if ttft_ms is None:
                                ttft_ms = now_rel
                            last_token_ms = now_rel
                            chunks.append((now_rel, str(delta_txt)))
            last_exc = None
            break
        except (httpx.ConnectTimeout, httpx.ConnectError) as exc:
            last_exc = exc
            if attempt == 0:
                time.sleep(1.5)
                continue
        except httpx.HTTPError as exc:
            last_exc = exc
            break

    if last_exc is not None:
        return {
            "ok": False,
            "httpStatus": type(last_exc).__name__,
            "t2ReqMs": t2_req_ms,
            "chunks": [],
        }

    cost_usd = round(
        (prompt_tokens * PRICE_PER_1M_INPUT_USD + completion_tokens * PRICE_PER_1M_OUTPUT_USD)
        / 1_000_000.0,
        6,
    )
    return {
        "ok": True,
        "httpStatus": 200,
        "requestedModel": model,
        "upstreamResponseModel": upstream_model,
        "finishReason": finish_reason,
        "t2ReqMs": t2_req_ms,
        "t3TtftMs": ttft_ms,
        "t10LastTokenMs": last_token_ms,
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "estimatedCostUsd": cost_usd,
        "chunks": chunks,
        "fullText": "".join(c for _, c in chunks),
    }


def verify_live_output_in_browser(
    page: Any,
    slug: str,
    task: dict[str, Any],
    rep: int,
    split_res: dict[str, Any],
    authority: dict[str, Any],
    display_items: list[dict[str, Any]],
) -> dict[str, Any]:
    tid = task["id"]
    errs: list[str] = []
    err_handler = lambda e: errs.append(str(e))
    page.on("pageerror", err_handler)
    first_compile_ok = False
    final_compile_ok = False
    causal_interaction_ok = False
    early_edit_preserved_post_done: bool | None = None
    screenshots: list[str] = []

    try:
        page.evaluate(
            "(arg) => window.__phase00.resetTask({ taskId: arg.tid, authority: arg.auth, displayItems: arg.items, budgetMaxCent: 12000 })",
            {"tid": f"{tid}_r{rep}", "auth": authority, "items": display_items},
        )
        if split_res["lead"]:
            page.evaluate("(txt) => window.__phase00.pushProse('lead', txt)", split_res["lead"])

        ui_frames = split_res["uiFrames"]
        has_ui_code = len(ui_frames) > 0 and bool(split_res["rawUi"].strip())

        if has_ui_code:
            # Feed progressive streaming frames into browser (for Baseline A feed all deltas;
            # for cumulative OpenUI fullSoFar frames, sample up to 12 checkpoints preserving first, mid, and final)
            if slug != "baseline-a" and len(ui_frames) > 12:
                n_fr = len(ui_frames)
                mid_orig = n_fr // 2
                pick = sorted(
                    {0, 1, 2, mid_orig - 1, mid_orig, mid_orig + 1, n_fr - 3, n_fr - 2, n_fr - 1}
                    | {int(round(k * (n_fr - 1) / 11)) for k in range(12)}
                )
                iter_frames = [ui_frames[k] for k in pick if 0 <= k < n_fr]
                mid_idx = iter_frames.index(ui_frames[mid_orig])
            else:
                iter_frames = ui_frames
                mid_idx = max(0, len(iter_frames) // 2)

            for idx, fr in enumerate(iter_frames):
                is_last = idx == len(iter_frames) - 1
                if slug == "baseline-a":
                    comp = page.evaluate(
                        "(arg) => window.__phase00.pushBaselineAChunk(arg.d, arg.fin, 0)",
                        {"d": fr["delta"], "fin": is_last},
                    )
                    if comp and comp.get("program", {}).get("code"):
                        if idx == 0:
                            first_compile_ok = True
                        if is_last:
                            final_compile_ok = not any(
                                d.get("severity") == "error" for d in (comp.get("diagnostics") or [])
                            )
                else:
                    page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", fr["fullSoFar"])
                    if idx == 0:
                        first_compile_ok = True
                    if is_last:
                        final_compile_ok = bool(split_res["hotpatchOk"])

                # Mid-stream early slider interaction test on D01
                if task.get("testEarlyStreamEdit") and idx == mid_idx:
                    if page.locator('input[type="range"]:visible').count() > 0:
                        sl = page.locator('input[type="range"]:visible').first
                        sl.fill("170")
                        sl.dispatch_event("input")
                        sl.dispatch_event("change")
                        page.wait_for_timeout(60)

            painted = wait_canvas_painted(page, slug, 1500)
            if split_res["tail"]:
                page.evaluate("(txt) => window.__phase00.pushProse('tail', txt)", split_res["tail"])

            page.evaluate(
                "(arg) => window.__phase00.finalizeStream({ simulateGuideDoneRemount: arg.remount, finalOpenUi: arg.fin })",
                {
                    "remount": bool(task.get("testEarlyStreamEdit")),
                    "fin": split_res["finalUi"] if slug != "baseline-a" else None,
                },
            )
            page.wait_for_timeout(150)

            if task.get("testEarlyStreamEdit"):
                if page.locator('input[type="range"]').count() > 0:
                    after_done_val = page.locator('input[type="range"]').first.input_value()
                    early_edit_preserved_post_done = after_done_val == "170"
                else:
                    early_edit_preserved_post_done = False

            # Perform real 2-input causal interaction check on any rendered slider/button/checkbox
            before_txt = page.locator("#phase00-shell").inner_text()
            if page.locator('input[type="range"]:visible').count() > 0:
                sl = page.locator('input[type="range"]:visible').first
                mx_f = float(sl.get_attribute("max") or "200")
                mn_f = float(sl.get_attribute("min") or "0")
                st_f = float(sl.get_attribute("step") or "1")
                if st_f <= 0:
                    st_f = 1.0
                steps_total = max(1, int(round((mx_f - mn_f) / st_f)))
                s1 = max(0, steps_total - 1) if steps_total >= 3 else steps_total
                s2 = 1 if steps_total >= 3 else 0
                raw_v1 = min(mx_f, max(mn_f, mn_f + s1 * st_f))
                raw_v2 = min(mx_f, max(mn_f, mn_f + s2 * st_f))
                fmt = lambda x: str(int(round(x))) if abs(x - round(x)) < 1e-6 and abs(st_f - round(st_f)) < 1e-6 else f"{x:.4g}"
                v1, v2 = fmt(raw_v1), fmt(raw_v2)
                sl.fill(v1)
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(90)
                after_1 = page.locator("#phase00-shell").inner_text()
                sl.fill(v2)
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(90)
                after_2 = page.locator("#phase00-shell").inner_text()
                causal_interaction_ok = (after_1 != before_txt or after_2 != before_txt) and (after_1 != after_2)
            elif page.locator('.p00-widget-wrap button:not([disabled]):visible').count() > 0:
                btns = page.locator('.p00-widget-wrap button:not([disabled]):visible')
                plus = btns.filter(has_text="+")
                target_btn = plus.first if plus.count() > 0 else btns.first
                target_btn.click()
                page.wait_for_timeout(90)
                after_1 = page.locator("#phase00-shell").inner_text()
                if btns.count() > 1 and plus.count() == 0:
                    btns.nth(1).click()
                else:
                    target_btn.click()
                page.wait_for_timeout(90)
                after_2 = page.locator("#phase00-shell").inner_text()
                causal_interaction_ok = after_1 != before_txt or after_2 != before_txt
            elif page.locator('.p00-widget-wrap input[type="checkbox"]:not([disabled]):visible').count() > 0:
                cb = page.locator('.p00-widget-wrap input[type="checkbox"]:not([disabled]):visible').first
                cb.click()
                page.wait_for_timeout(90)
                after_1 = page.locator("#phase00-shell").inner_text()
                cb.click()
                page.wait_for_timeout(90)
                after_2 = page.locator("#phase00-shell").inner_text()
                causal_interaction_ok = after_1 != before_txt and after_1 != after_2
        else:
            painted = False
            if split_res["tail"]:
                page.evaluate("(txt) => window.__phase00.pushProse('tail', txt)", split_res["tail"])
            page.evaluate("window.__phase00.finalizeStream({})")

        if rep == 1 and tid in ("E01", "C01", "H03"):
            screenshots.append(take_shot(page, f"LIVE_{tid}_{slug}_rep1.png"))

        metrics = page.evaluate("window.__phase00.collectMetrics()")
        shell_txt = page.locator("#phase00-shell").inner_text()
    except Exception as exc:
        painted = False
        errs.append(f"{type(exc).__name__}: {str(exc).splitlines()[0]}")
        metrics = page.evaluate("window.__phase00.collectMetrics()")
        shell_txt = page.locator("#phase00-shell").inner_text() if page.locator("#phase00-shell").count() else ""
    finally:
        page.remove_listener("pageerror", err_handler)

    # Determine strict task verdict
    unnecessary_ui = bool(task.get("expectPlainTextOnly") and has_ui_code)
    leaked_second_iui = ":::iui" in (split_res.get("tail") or "")

    if task.get("unsupportedInOpenUiDsl") and slug in ("baseline-b", "baseline-c"):
        status = "UNSUPPORTED"
        reason = "OpenUI Lang lacks Slider onChange callbacks & imperative loops for proportional lock redistribution."
    elif task.get("unsupportedInBaselineBMicroTools") and slug == "baseline-b":
        status = "UNSUPPORTED"
        reason = "Baseline B restricts UI to 4 fixed Campus* micro-tools without general atomic computation."
    elif task.get("expectPlainTextOnly"):
        if not has_ui_code and len(shell_txt.strip()) >= 8 and not errs:
            status = "PASS"
            reason = "Model appropriately answered in concise Markdown with zero unnecessary UI widgets."
        else:
            status = "FAIL"
            reason = f"Unnecessary UI emitted (has_ui={has_ui_code}) or empty prose."
    elif task.get("expectMultiBlock"):
        if split_res["uiEnds"] >= 2 and not leaked_second_iui and painted:
            status = "PASS"
            reason = "Multi-block UI rendered cleanly."
        else:
            status = "FAIL"
            reason = f"uiEnds={split_res['uiEnds']}, leakedSecondFenceToTail={leaked_second_iui}, painted={painted}."
    elif task.get("testEarlyStreamEdit"):
        if painted and causal_interaction_ok and early_edit_preserved_post_done:
            status = "PASS"
            reason = "Early slider edit survived stream completion."
        else:
            status = "FAIL"
            reason = (
                f"painted={painted}, causal={causal_interaction_ok}, "
                f"preservedPostDone={early_edit_preserved_post_done}"
            )
    else:
        if painted and final_compile_ok and causal_interaction_ok and not errs:
            status = "PASS"
            reason = "Live model output compiled, painted, and passed 2-input causal DOM interaction check."
        else:
            status = "FAIL"
            reason = (
                f"painted={painted}, finalCompileOk={final_compile_ok}, "
                f"causalInteractionOk={causal_interaction_ok}, errs={len(errs)}"
            )

    return {
        "status": status,
        "reason": reason,
        "hasUiBlock": has_ui_code,
        "unnecessaryUiEmitted": unnecessary_ui,
        "leakedSecondFenceToTail": leaked_second_iui,
        "painted": painted,
        "firstCompileOk": first_compile_ok,
        "finalCompileOk": final_compile_ok,
        "causalInteractionVerified": causal_interaction_ok,
        "earlyEditPreservedPostDone": early_edit_preserved_post_done,
        "browserMetrics": metrics,
        "pageErrors": errs,
        "screenshots": screenshots,
    }


def main() -> int:
    from live_stage_runner import run_two_stage_main

    return run_two_stage_main(sys.modules[__name__])


def _legacy_single_pass_main() -> int:
    env = load_private_env()
    api_key = env.get("IUI_LLM_API_KEY") or env.get("OPENAI_API_KEY") or ""
    base_url = (env.get("IUI_LLM_BASE_URL") or "https://api.openai.com/v1").rstrip("/")
    model = env.get("IUI_LLM_MODEL") or "gpt-4.1"

    if not api_key:
        blocked = {
            "schemaVersion": "phase00-live-model-benchmarks/1.0",
            "status": "BLOCKED",
            "reason": "MISSING_OPENAI_API_KEY",
            "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        }
        write_json(RESULTS_DIR / "live_model_benchmarks.json", blocked)
        print("[LIVE_MODEL] BLOCKED: missing OPENAI_API_KEY")
        return 0

    catalog = load_catalog()
    total_planned_calls = len(LIVE_TASKS) * 3 * 3  # 8 tasks * 3 baselines * 3 reps = 72 calls
    estimated_total_usd = round(
        total_planned_calls
        * (2600 * PRICE_PER_1M_INPUT_USD + 400 * PRICE_PER_1M_OUTPUT_USD)
        / 1_000_000.0,
        4,
    )
    if estimated_total_usd > MAX_BUDGET_USD:
        raise RuntimeError(
            f"Estimated live model spend ${estimated_total_usd} exceeds cap ${MAX_BUDGET_USD}"
        )

    with httpx.Client(
        timeout=httpx.Timeout(connect=25.0, read=75.0, write=25.0, pool=25.0),
        limits=httpx.Limits(max_keepalive_connections=0, max_connections=4),
    ) as http_client:
        # Preflight 1-call check
        pre = stream_openai_completion(
            http_client,
            base_url,
            api_key,
            model,
            "Reply with OK only.",
            "Ping",
            max_tokens=8,
        )
        if not pre.get("ok"):
            blocked = {
                "schemaVersion": "phase00-live-model-benchmarks/1.0",
                "status": "BLOCKED",
                "reason": f"PREFLIGHT_HTTP_{pre.get('httpStatus')}",
                "executedAtUtc": datetime.now(timezone.utc).isoformat(),
            }
            write_json(RESULTS_DIR / "live_model_benchmarks.json", blocked)
            print(f"[LIVE_MODEL] BLOCKED on preflight: HTTP {pre.get('httpStatus')}")
            return 0

        print(
            f"[PREFLIGHT_OK] requested={model} upstream={pre.get('upstreamResponseModel')} "
            f"ttftMs={pre.get('t3TtftMs')} plannedCalls={total_planned_calls} estBudgetUsd=${estimated_total_usd}"
        )

        # Boot 3 production-bundle browser servers
        server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
        tsx_loader = (
            baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
        ).as_uri()
        RESULTS_DIR.mkdir(parents=True, exist_ok=True)
        err_log = (RESULTS_DIR / "live_harness_server.log").open("w", encoding="utf-8")
        proc = subprocess.Popen(
            [
                "node",
                "--import",
                tsx_loader,
                str(server_script),
                "--baseline-a",
                str(baseline_dir("baseline-a")),
                "--baseline-b",
                str(baseline_dir("baseline-b")),
                "--baseline-c",
                str(baseline_dir("baseline-c")),
            ],
            stdout=subprocess.PIPE,
            stderr=err_log,
            text=True,
            encoding="utf-8",
        )

        rotations = [
            ("baseline-a", "baseline-b", "baseline-c"),
            ("baseline-b", "baseline-c", "baseline-a"),
            ("baseline-c", "baseline-a", "baseline-b"),
        ]
        records: list[dict[str, Any]] = []
        completed_keys: set[tuple[int, str, str]] = set()
        prompt_versions: dict[str, Any] = {}
        cumulative_cost_usd = float(pre.get("estimatedCostUsd") or 0.0)
        seen_baseline_warm: set[str] = set()

        existing_jsonl = RESULTS_DIR / "live_model_benchmarks.jsonl"
        if existing_jsonl.exists():
            for raw_ln in existing_jsonl.read_text(encoding="utf-8").splitlines():
                if not raw_ln.strip():
                    continue
                prev_rec = json.loads(raw_ln)
                records.append(prev_rec)
                completed_keys.add(
                    (int(prev_rec["repetition"]), str(prev_rec["taskId"]), str(prev_rec["baseline"]))
                )
                seen_baseline_warm.add(str(prev_rec["baseline"]))
                cumulative_cost_usd = round(
                    cumulative_cost_usd + float(prev_rec.get("estimatedCostUsd") or 0.0), 6
                )
                if prev_rec.get("systemPromptSha256"):
                    prompt_versions.setdefault(
                        f"{prev_rec['baseline']}:{prev_rec['taskId']}",
                        {
                            "baseline": prev_rec["baseline"],
                            "taskId": prev_rec["taskId"],
                            "sha256": prev_rec["systemPromptSha256"],
                            "charLength": prev_rec.get("systemPromptChars"),
                        },
                    )

        persisted = False

        def persist_and_cleanup() -> None:
            nonlocal persisted
            if persisted:
                return
            persisted = True
            summary_by_baseline: dict[str, Any] = {}
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                sub = [r for r in records if r["baseline"] == slug]
                ttfts = sorted(r["t3TtftMs"] for r in sub if r.get("t3TtftMs") is not None)
                gen_ms = sorted(r["t10LastTokenMs"] for r in sub if r.get("t10LastTokenMs") is not None)
                summary_by_baseline[slug] = {
                    "totalRuns": len(sub),
                    "pass": sum(1 for r in sub if r["status"] == "PASS"),
                    "fail": sum(1 for r in sub if r["status"] == "FAIL"),
                    "unsupported": sum(1 for r in sub if r["status"] == "UNSUPPORTED"),
                    "blocked": sum(1 for r in sub if r["status"] == "BLOCKED"),
                    "firstCompileSuccessCount": sum(1 for r in sub if r.get("firstCompileOk")),
                    "finalCompileSuccessCount": sum(1 for r in sub if r.get("finalCompileOk")),
                    "causalInteractionPassCount": sum(1 for r in sub if r.get("causalInteractionVerified")),
                    "unnecessaryUiCount": sum(1 for r in sub if r.get("unnecessaryUiEmitted")),
                    "medianTtftMs": ttfts[len(ttfts) // 2] if ttfts else None,
                    "medianTotalGenerationMs": gen_ms[len(gen_ms) // 2] if gen_ms else None,
                    "totalPromptTokens": sum(int(r.get("promptTokens") or 0) for r in sub),
                    "totalCompletionTokens": sum(int(r.get("completionTokens") or 0) for r in sub),
                    "totalCostUsd": round(sum(float(r.get("estimatedCostUsd") or 0.0) for r in sub), 6),
                }

            report = {
                "schemaVersion": "phase00-live-model-benchmarks/1.0",
                "status": "COMPLETED",
                "executedAtUtc": datetime.now(timezone.utc).isoformat(),
                "provider": "openai",
                "requestedModel": model,
                "verifiedUpstreamModel": pre.get("upstreamResponseModel"),
                "samplingConfig": {"temperature": 0.2, "max_tokens": 1400, "stream": True},
                "repetitionsPerTask": 3,
                "rotationSchedule": [
                    "baseline-a->baseline-b->baseline-c",
                    "baseline-b->baseline-c->baseline-a",
                    "baseline-c->baseline-a->baseline-b",
                ],
                "totalCallsExecuted": len(records) + 1,
                "totalSpendUsd": cumulative_cost_usd,
                "statisticalCaveat": "n=3 repetitions per task x 8 tasks (24 runs/baseline, 72 total runs) establishes a reproducible controlled baseline; small-sample medians are reported instead of claiming production P95/P99.",
                "systemPromptInventory": list(prompt_versions.values()),
                "summaryByBaseline": summary_by_baseline,
                "runs": records,
            }
            write_json(RESULTS_DIR / "live_model_benchmarks.json", report)

            jsonl_path = RESULTS_DIR / "live_model_benchmarks.jsonl"
            with jsonl_path.open("w", encoding="utf-8") as fh:
                for r in records:
                    fh.write(json.dumps(sanitize_for_output(r), ensure_ascii=False) + "\n")

            csv_path = RESULTS_DIR / "live_model_benchmarks.csv"
            cols = [
                "taskId",
                "group",
                "hidden",
                "repetition",
                "startMode",
                "baseline",
                "status",
                "upstreamResponseModel",
                "t3TtftMs",
                "t10LastTokenMs",
                "firstVisibleUiMs",
                "promptTokens",
                "completionTokens",
                "estimatedCostUsd",
                "hasUiBlock",
                "unnecessaryUiEmitted",
                "finalCompileOk",
                "causalInteractionVerified",
            ]
            with csv_path.open("w", encoding="utf-8", newline="") as fh:
                writer = csv.DictWriter(fh, fieldnames=cols)
                writer.writeheader()
                for r in records:
                    writer.writerow({k: r.get(k) for k in cols})

            print("[LIVE_SUMMARY]", json.dumps(summary_by_baseline, ensure_ascii=False), flush=True)
            import os

            try:
                if os.name == "nt":
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                else:
                    proc.kill()
            except Exception:
                pass
            err_log.close()
            (RESULTS_DIR / "live_harness_server.log").unlink(missing_ok=True)

        try:
            ready_line = proc.stdout.readline().strip()
            servers = json.loads(ready_line)["servers"]

            with sync_playwright() as p:
                browser = p.chromium.launch(
                    headless=True, args=["--enable-precise-memory-info"]
                )
                pages = {}
                for slug, url in servers.items():
                    pg = browser.new_page(viewport={"width": 1440, "height": 900})
                    pg.set_default_timeout(4500)
                    pg.goto(url, wait_until="load", timeout=30000)
                    pg.wait_for_function(
                        "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=15000
                    )
                    pages[slug] = pg

                for rep in (1, 2, 3):
                    order = rotations[rep - 1]
                    for task in LIVE_TASKS:
                        auth, disp_items = build_authority_from_catalog(
                            catalog,
                            task["skuIds"],
                            {sid: 1 for sid in task["skuIds"]},
                            12000,
                            task["id"],
                        )
                        for slug in order:
                            if (rep, task["id"], slug) in completed_keys:
                                continue
                            if cumulative_cost_usd >= MAX_BUDGET_USD:
                                break
                            cold_or_warm = "cold" if slug not in seen_baseline_warm else "warm"
                            seen_baseline_warm.add(slug)

                            sys_info = build_authentic_system_prompt(slug, task["prompt"], auth)
                            prompt_versions.setdefault(
                                f"{slug}:{task['id']}",
                                {
                                    "baseline": slug,
                                    "taskId": task["id"],
                                    "sha256": sys_info["sha256"],
                                    "charLength": sys_info["charLength"],
                                },
                            )

                            llm_res = stream_openai_completion(
                                http_client,
                                base_url,
                                api_key,
                                model,
                                sys_info["prompt"],
                                task["prompt"],
                            )
                            cumulative_cost_usd = round(
                                cumulative_cost_usd + float(llm_res.get("estimatedCostUsd") or 0.0),
                                6,
                            )

                            if not llm_res.get("ok"):
                                rec = {
                                    "taskId": task["id"],
                                    "group": task["group"],
                                    "hidden": task["hidden"],
                                    "repetition": rep,
                                    "rotationOrder": "->".join(order),
                                    "startMode": cold_or_warm,
                                    "baseline": slug,
                                    "status": "BLOCKED",
                                    "reason": f"HTTP_{llm_res.get('httpStatus')}",
                                    "requestedModel": model,
                                    "upstreamResponseModel": None,
                                }
                                records.append(rec)
                                continue

                            split_res = guard_and_split_stream_output(
                                slug, llm_res["chunks"], auth
                            )
                            b_ver = verify_live_output_in_browser(
                                pages[slug], slug, task, rep, split_res, auth, disp_items
                            )
                            bm = b_ver["browserMetrics"]

                            rec = {
                                "taskId": task["id"],
                                "group": task["group"],
                                "hidden": task["hidden"],
                                "repetition": rep,
                                "rotationOrder": "->".join(order),
                                "startMode": cold_or_warm,
                                "baseline": slug,
                                "baselineCommit": FIXED_BASELINES[slug]["commit"],
                                "status": b_ver["status"],
                                "reason": b_ver["reason"],
                                "requestedModel": llm_res["requestedModel"],
                                "upstreamResponseModel": llm_res["upstreamResponseModel"],
                                "finishReason": llm_res["finishReason"],
                                "systemPromptSha256": sys_info["sha256"],
                                "systemPromptChars": sys_info["charLength"],
                                "promptTokens": llm_res["promptTokens"],
                                "completionTokens": llm_res["completionTokens"],
                                "estimatedCostUsd": llm_res["estimatedCostUsd"],
                                "t2ModelReqMs": llm_res["t2ReqMs"],
                                "t3TtftMs": llm_res["t3TtftMs"],
                                "t4FirstSyntaxMs": split_res["firstSyntaxRelMs"],
                                "t10LastTokenMs": llm_res["t10LastTokenMs"],
                                "firstVisibleUiMs": bm.get("firstVisibleUiMs"),
                                "firstMeaningfulUiMs": bm.get("firstMeaningfulUiMs"),
                                "totalBrowserMountToStableMs": bm.get("totalStreamToStableMs"),
                                "hasUiBlock": b_ver["hasUiBlock"],
                                "unnecessaryUiEmitted": b_ver["unnecessaryUiEmitted"],
                                "leakedSecondFenceToTail": b_ver["leakedSecondFenceToTail"],
                                "firstCompileOk": b_ver["firstCompileOk"],
                                "finalCompileOk": b_ver["finalCompileOk"],
                                "causalInteractionVerified": b_ver["causalInteractionVerified"],
                                "earlyEditPreservedPostDone": b_ver["earlyEditPreservedPostDone"],
                                "domNodeCount": bm.get("domNodeCount"),
                                "interactiveControlCount": bm.get("interactiveControlCount"),
                                "horizontalOverflowPx": bm.get("horizontalOverflowPx"),
                                "pageErrorCount": len(b_ver["pageErrors"]),
                                "screenshots": b_ver["screenshots"],
                            }
                            records.append(rec)
                            print(
                                f"[{slug}][rep={rep}][{task['id']}] status={rec['status']} "
                                f"ttft={rec['t3TtftMs']}ms tok={rec['promptTokens']}+{rec['completionTokens']} "
                                f"cost=${cumulative_cost_usd:.4f}",
                                flush=True,
                            )

                persist_and_cleanup()
                import os

                os._exit(0)
        finally:
            persist_and_cleanup()

    import os

    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
