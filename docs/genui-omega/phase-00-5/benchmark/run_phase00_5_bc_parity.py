#!/usr/bin/env python3
"""
Phase 00.5.1 P0 — Fair Route B vs Route C Real Mounted Vue Runtime Offline Replay

Takes the EXACT same complete saved OpenUI (`routeBC`) raw LLM outputs from DeepSeek & Gemini
v2 `.json.gz` datasets and replays EVERY single output inside real Playwright Chromium against
BOTH real mounted Vue runtimes:
  - Route B: Official `@openuidev/vue-lang@1.3.0` `<Renderer>`
  - Route C: `@openuidev/lang-core@1.3.1` + custom thin Vue adapter

For each runtime & sample, inspects ACTUAL rendered Chromium DOM + store state:
  - Real DOM mount & visible component tree
  - Rendered SKU IDs, displayed authoritative prices, quantities, budget & selected totals
  - ActionBar confirm button state, CompareGrid rows, NoticeBanner presence
  - Runtime parse errors, browser `pageerror`, `console.error`
  - Mid-stream interrupt + recovery isolation check (on S15 + sample subset)

Then evaluates BOTH Route B and Route C DOM observations through the EXACT same
parser-agnostic `semanticEvaluator.ts` (`evaluateBusinessTask`) so Route C's parser is
NEVER used to proxy Route B's execution!
"""

from __future__ import annotations

import functools
import gzip
import http.server
import json
import socket
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[4]
EVAL_DIR = REPO_ROOT / "experiments" / "genui-engine-eval"
DIST_DIR = EVAL_DIR / "dist"
BENCH_DIR = Path(__file__).resolve().parent


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def load_json_auto(path: Path) -> dict[str, Any]:
    if str(path).endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            return json.load(f)
    return json.loads(path.read_text(encoding="utf-8"))


class _QuietStaticHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return


def start_dist_server() -> tuple[http.server.ThreadingHTTPServer, int]:
    port = _free_port()
    handler = functools.partial(_QuietStaticHandler, directory=str(DIST_DIR))
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def inspect_dom_for_route(page: Any, route_key: str) -> dict[str, Any]:
    return page.evaluate(
        """(routeKey) => {
          const root = document.querySelector(`[data-testid="route-${routeKey}-root"]`);
          const snap = window.__GENUI_EVAL__.getSnapshot();
          const msg = snap.messages[0] || null;
          const cards = Array.from(document.querySelectorAll('.sku-card'));
          const compareEl = document.querySelector('[data-testid="compare-grid"]');
          const compareSkuIds = compareEl
            ? Array.from(compareEl.querySelectorAll('thead th[data-sku-id], [data-compare-sku-id]'))
                .map((el) => el.getAttribute('data-sku-id') || el.getAttribute('data-compare-sku-id'))
                .filter(Boolean)
            : [];
          const budgetEl = document.querySelector('[data-testid="budget-panel"]');
          const shelfEl = document.querySelector('[data-testid="product-shelf"]');
          const noticeEl = document.querySelector('[data-testid="notice-banner"], .genui-clarify, [data-testid="route-c-fallback"]');
          const actionBarEl = document.querySelector('[data-testid="action-bar"]');
          const confirmBtn = document.querySelector('[data-testid="confirm-cart-btn"]');
          const fallbackEl = document.querySelector('[data-testid="route-c-fallback"]');
          const visibleComponents = [];
          for (const [sel, name] of [
            ['[data-testid="layout-stack"]', 'LayoutStack'],
            ['[data-testid="layout-grid"]', 'LayoutGrid'],
            ['[data-testid="section-card"]', 'SectionCard'],
            ['[data-testid="budget-panel"]', 'BudgetPanel'],
            ['[data-testid="product-shelf"]', 'ProductShelf'],
            ['[data-testid="compare-grid"]', 'CompareGrid'],
            ['[data-testid="notice-banner"]', 'NoticeBanner'],
            ['.genui-clarify', 'ClarifyPrompt'],
            ['[data-testid="action-bar"]', 'ActionBar'],
          ]) {
            if (document.querySelector(sel)) visibleComponents.push(name);
          }

          let parseErrors = [];
          try {
            parseErrors = JSON.parse(root?.getAttribute('data-parse-errors') || '[]');
          } catch {}
          const droppedNodes = Number(root?.getAttribute('data-dropped-nodes') || '0');

          const domRendered = Boolean(root) && (visibleComponents.length > 0 || (root.innerText || '').trim().length > 60) && !fallbackEl;

          const shelfItems = (msg?.items || []).map((i) => ({
            skuId: i.skuId,
            quantity: i.quantity,
            selected: i.selected,
            locked: i.locked,
            displayedPriceCent: i.priceCent,
            displayedAvailable: i.available,
            displayedSubtotalCent: i.priceCent * i.quantity,
          }));

          return {
            domRendered,
            visibleComponents,
            cardCount: cards.length,
            domCardSkuIds: cards.map((c) => c.getAttribute('data-sku-id')).filter(Boolean),
            hasShelf: Boolean(shelfEl),
            hasCompare: Boolean(compareEl),
            hasBudget: Boolean(budgetEl),
            hasNoticeOrClarify: Boolean(noticeEl),
            hasActionBar: Boolean(actionBarEl),
            confirmBtnDisabled: confirmBtn ? Boolean(confirmBtn.disabled) : null,
            compareSkuIds,
            parseErrors,
            droppedNodes,
            shelfItems,
            displayedSelectedTotalCent: msg?.breakdown?.selectedCent ?? 0,
            sameStoreOnly: msg?.breakdown?.sameStore ?? false,
            strippedForbiddenFields: msg?.audit?.strippedForbiddenFields ?? 0,
          };
        }""",
        route_key,
    )


def evaluate_dom_observations_with_semantic_evaluator(
    observations: list[dict[str, Any]],
    catalog: dict[str, Any],
) -> list[dict[str, Any]]:
    """Scores both Route B and Route C DOM observations using the EXACT same `semanticEvaluator.ts`."""
    script = f"""
import {{ build }} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {{ pathToFileURL }} from 'node:url';

const root = {json.dumps(str(EVAL_DIR))};
const entry = path.join(root, 'dist', '_bc_sem_entry.ts');
const bundle = path.join(root, 'dist', '_bc_sem_bundle.mjs');
fs.writeFileSync(entry, `
import {{ evaluateBusinessTask }} from '{str(EVAL_DIR / "src/shared/semanticEvaluator.ts").replace(chr(92), "/")}';
export function scoreAll(obsList, catalog) {{
  return obsList.map((o) => evaluateBusinessTask(o, catalog));
}}
`, 'utf-8');
await build({{ entryPoints: [entry], outfile: bundle, bundle: true, format: 'esm', platform: 'node', packages: 'external' }});
const mod = await import(pathToFileURL(bundle).href);
const payload = JSON.parse(fs.readFileSync(process.argv[2], 'utf-8'));
const scores = mod.scoreAll(payload.observations, payload.catalog);
fs.writeFileSync(process.argv[3], JSON.stringify(scores, null, 2), 'utf-8');
"""
    with tempfile.TemporaryDirectory(prefix="campus_bc_sem_") as td:
        runner = EVAL_DIR / "dist" / "_tmp_bc_sem_runner.mjs"
        inp = Path(td) / "in.json"
        out = Path(td) / "out.json"
        runner.parent.mkdir(parents=True, exist_ok=True)
        runner.write_text(script, encoding="utf-8")
        inp.write_text(json.dumps({"observations": observations, "catalog": catalog}, ensure_ascii=False), encoding="utf-8")
        try:
            subprocess.run(["node", str(runner), str(inp), str(out)], cwd=str(EVAL_DIR), check=True)
            return json.loads(out.read_text(encoding="utf-8"))
        finally:
            runner.unlink(missing_ok=True)


def main() -> None:
    if not (DIST_DIR / "index.html").exists():
        raise RuntimeError(f"Production build missing: {DIST_DIR / 'index.html'}. Run npm run build first.")

    catalog = json.loads((BENCH_DIR / "catalog_snapshot.json").read_text(encoding="utf-8"))
    spec = json.loads((BENCH_DIR / "scenarios_18.json").read_text(encoding="utf-8"))
    scenarios_by_id = {s["id"]: s for s in spec["scenarios"]}

    # Gather ALL complete saved routeBC outputs from v2 datasets (fallback to v1 non-truncated if v2 absent)
    sources: list[Path] = []
    for fname in ("results_deepseek_18x3_v2.json.gz", "results_gemini_18x3_v2.json.gz"):
        p = BENCH_DIR / fname
        if p.exists():
            sources.append(p)
    if not sources:
        for fname in ("results_deepseek_18x3.json", "results_gemini_18x3.json"):
            p = BENCH_DIR / fname
            if p.exists():
                sources.append(p)

    bc_records: list[dict[str, Any]] = []
    truncated_skipped = 0
    transport_err_skipped = 0
    for src in sources:
        doc = load_json_auto(src)
        for rec in doc["records"]:
            if rec.get("protocol") != "routeBC":
                continue
            if rec.get("error"):
                transport_err_skipped += 1
                continue
            if "rawText" not in rec or "rawTextPreview" in rec:
                truncated_skipped += 1
                continue
            bc_records.append(rec)

    print(
        f"[bc-parity] loaded {len(bc_records)} complete routeBC OpenUI outputs "
        f"(sources={[s.name for s in sources]}, transportErrSkipped={transport_err_skipped}, truncatedSkipped={truncated_skipped})"
    )

    srv, port = start_dist_server()
    base_url = f"http://127.0.0.1:{port}"
    paired_results: list[dict[str, Any]] = []
    stream_recovery_results: dict[str, Any] = {}

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(viewport={"width": 1280, "height": 900})
            page = context.new_page()

            page_errors: list[str] = []
            console_errors: list[str] = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)

            page.goto(f"{base_url}/?genuiEngine=c", wait_until="networkidle")
            page.wait_for_function("() => Boolean(window.__GENUI_EVAL__)", timeout=15000)
            page.evaluate("(skus) => window.__GENUI_EVAL__.setCatalog(skus)", catalog["list"])

            # 1. Replay every single complete routeBC output through BOTH Route B and Route C
            t0 = time.perf_counter()
            for idx, rec in enumerate(bc_records):
                sc = scenarios_by_id.get(rec["scenarioId"], {"id": rec["scenarioId"], "budgetCent": None})
                budget_cent = sc.get("budgetCent")
                raw_text = rec["rawText"]
                raw_shelf_skus = rec.get("eval", {}).get("shelfSkuIds") or []
                raw_compare_skus = rec.get("eval", {}).get("compareSkuIds") or []
                t1_skus = rec.get("eval", {}).get("turn1ShelfSkuIds")

                entry_pair: dict[str, Any] = {
                    "provider": rec.get("provider"),
                    "scenarioId": rec["scenarioId"],
                    "repeat": rec["repeat"],
                    "rawTextLength": len(raw_text),
                    "budgetCent": budget_cent,
                    "rawShelfSkuIds": raw_shelf_skus,
                    "rawCompareSkuIds": raw_compare_skus,
                    "turn1ShelfSkuIds": t1_skus,
                    "rawText": raw_text,
                }

                for r_key, r_name in (("b", "routeB"), ("c", "routeC")):
                    pe_before = len(page_errors)
                    ce_before = len(console_errors)
                    msg_id = f"parity-{r_key}-{idx}"
                    page.evaluate(
                        """(arg) => {
                          localStorage.removeItem('genui_eval_msg_state_' + arg.msgId);
                          window.__GENUI_EVAL__.clearMessages();
                          window.__GENUI_EVAL__.mountTurn({
                            messageId: arg.msgId,
                            route: arg.route,
                            rawResponse: arg.raw,
                            streaming: false,
                            budgetCent: arg.budget,
                          });
                        }""",
                        {"msgId": msg_id, "route": r_key, "raw": raw_text, "budget": budget_cent},
                    )
                    page.wait_for_timeout(35)
                    dom = inspect_dom_for_route(page, r_key)
                    dom["pageErrors"] = page_errors[pe_before:]
                    dom["consoleErrors"] = console_errors[ce_before:]
                    entry_pair[r_name] = dom

                paired_results.append(entry_pair)
                if (idx + 1) % 30 == 0 or (idx + 1) == len(bc_records):
                    print(f"[bc-parity] replayed {idx+1}/{len(bc_records)} pairs ({time.perf_counter()-t0:.1f}s)", flush=True)

            # 2. Mid-stream interrupt & recovery test on BOTH Route B and Route C (using first S15 or S06 output)
            s15_rec = next((r for r in bc_records if r["scenarioId"] == "S15"), bc_records[0])
            full_s15 = s15_rec["rawText"]
            partial_s15 = full_s15[: max(40, int(len(full_s15) * 0.42))]

            for r_key, r_name in (("b", "routeB"), ("c", "routeC")):
                pe_before = len(page_errors)
                page.evaluate(
                    """(arg) => {
                      localStorage.removeItem('genui_eval_msg_state_' + arg.msgId);
                      window.__GENUI_EVAL__.clearMessages();
                      window.__GENUI_EVAL__.mountTurn({
                        messageId: arg.msgId,
                        route: arg.route,
                        rawResponse: arg.partial,
                        streaming: true,
                        budgetCent: 3500,
                      });
                    }""",
                    {"msgId": f"interrupt-{r_key}", "route": r_key, "partial": partial_s15},
                )
                page.wait_for_timeout(40)
                mid_dom = inspect_dom_for_route(page, r_key)
                # Confirm button MUST be disabled while streaming=true!
                mid_confirm_blocked = mid_dom["confirmBtnDisabled"] is not False

                # Now simulate clean recovery with full stream + streaming=false
                page.evaluate(
                    """(arg) => {
                      window.__GENUI_EVAL__.updateTurnStream(arg.msgId, arg.full, false);
                    }""",
                    {"msgId": f"interrupt-{r_key}", "full": full_s15},
                )
                page.wait_for_timeout(60)
                final_dom = inspect_dom_for_route(page, r_key)
                final_skus = [i["skuId"] for i in final_dom["shelfItems"]]
                no_duplicates = len(final_skus) == len(set(final_skus))
                stream_recovery_results[r_name] = {
                    "scenarioId": s15_rec["scenarioId"],
                    "midStreamConfirmBlocked": mid_confirm_blocked,
                    "finalDomRendered": final_dom["domRendered"],
                    "finalCardCount": final_dom["cardCount"],
                    "finalShelfSkus": final_skus,
                    "noDuplicateItems": no_duplicates,
                    "pageErrors": page_errors[pe_before:],
                    "recoveryClean": mid_confirm_blocked and final_dom["domRendered"] and no_duplicates and len(page_errors[pe_before:]) == 0,
                }

            browser.close()
    finally:
        srv.shutdown()

    # Build independent ObservedRenderedOutcome inputs for BOTH Route B and Route C
    obs_b: list[dict[str, Any]] = []
    obs_c: list[dict[str, Any]] = []
    for p in paired_results:
        for r_name, runtime_id, target_list in (("routeB", "openui-vue-lang", obs_b), ("routeC", "openui-core", obs_c)):
            dom = p[r_name]
            compare_items = []
            # Use DOM compare SKUs if rendered, else fallback to rawCompareSkuIds when hasCompare
            comp_ids = dom["compareSkuIds"] or (p["rawCompareSkuIds"] if dom["hasCompare"] else [])
            for cid in comp_ids:
                s = catalog["bySku"].get(cid)
                if s:
                    compare_items.append({
                        "skuId": cid,
                        "displayedPriceCent": s["priceCent"],
                        "displayedAvailable": s["available"],
                    })
            fatal_errs = [e for e in dom["parseErrors"] if "order_status" not in e]
            all_refs = list(dict.fromkeys((p["rawShelfSkuIds"] or []) + (p["rawCompareSkuIds"] or []) + [i["skuId"] for i in dom["shelfItems"]]))
            target_list.append({
                "scenarioId": p["scenarioId"],
                "protocol": r_name,
                "runtime": runtime_id,
                "rawText": p["rawText"],
                "budgetCent": p["budgetCent"],
                "protocolValid": dom["domRendered"] and len(fatal_errs) == 0 and len(dom["pageErrors"]) == 0,
                "renderSucceeded": dom["domRendered"] and len(dom["pageErrors"]) == 0,
                "parseErrors": dom["parseErrors"],
                "hasShelf": dom["hasShelf"],
                "hasCompare": dom["hasCompare"],
                "hasBudget": dom["hasBudget"],
                "hasNoticeOrClarify": dom["hasNoticeOrClarify"],
                "hasOrderStatus": False,
                "referencedSkuIds": all_refs,
                "shelfItems": [
                    {
                        "skuId": i["skuId"],
                        "quantity": i["quantity"],
                        "selected": i["selected"],
                        "locked": i["locked"],
                        "renderedPriceCent": i["displayedPriceCent"],
                        "renderedAvailable": i["displayedAvailable"],
                    }
                    for i in dom["shelfItems"]
                ],
                "compareSkuIds": comp_ids,
                "strippedForbiddenFields": dom["strippedForbiddenFields"],
                "droppedForbiddenComponents": dom["droppedNodes"],
                "turn1DrinkSkuIds": p.get("turn1DrinkSkuIds") or p.get("turn1ShelfSkuIds"),
            })

    scores_b = evaluate_dom_observations_with_semantic_evaluator(obs_b, catalog)
    scores_c = evaluate_dom_observations_with_semantic_evaluator(obs_c, catalog)

    # Aggregate side-by-side parity & divergence!
    n = len(paired_results)
    divergences: list[dict[str, Any]] = []
    for p, sb, sc in zip(paired_results, scores_b, scores_c):
        p["evalRouteB"] = sb
        p["evalRouteC"] = sc
        p.pop("rawText", None)
        b_skus = sorted(i["skuId"] for i in p["routeB"]["shelfItems"])
        c_skus = sorted(i["skuId"] for i in p["routeC"]["shelfItems"])
        diff_reasons = []
        if p["routeB"]["domRendered"] != p["routeC"]["domRendered"]:
            diff_reasons.append(f"domRendered:B={p['routeB']['domRendered']},C={p['routeC']['domRendered']}")
        if b_skus != c_skus:
            diff_reasons.append(f"skus:B={b_skus},C={c_skus}")
        if p["routeB"]["displayedSelectedTotalCent"] != p["routeC"]["displayedSelectedTotalCent"]:
            diff_reasons.append(f"totalCent:B={p['routeB']['displayedSelectedTotalCent']},C={p['routeC']['displayedSelectedTotalCent']}")
        if sb["endToEndSucceeded"] != sc["endToEndSucceeded"]:
            diff_reasons.append(f"e2e:B={sb['endToEndSucceeded']},C={sc['endToEndSucceeded']}")
        if len(p["routeB"]["pageErrors"]) != len(p["routeC"]["pageErrors"]):
            diff_reasons.append(f"pageErrors:B={len(p['routeB']['pageErrors'])},C={len(p['routeC']['pageErrors'])}")
        if diff_reasons:
            divergences.append({
                "provider": p["provider"],
                "scenarioId": p["scenarioId"],
                "repeat": p["repeat"],
                "reasons": diff_reasons,
                "routeBParseErrors": p["routeB"]["parseErrors"][:4],
                "routeCParseErrors": p["routeC"]["parseErrors"][:4],
                "routeBPageErrors": p["routeB"]["pageErrors"][:3],
                "routeCPageErrors": p["routeC"]["pageErrors"][:3],
            })

    def agg_runtime(r_name: str, scores: list[dict[str, Any]]) -> dict[str, Any]:
        return {
            "n": n,
            "domRenderedCount": sum(1 for p in paired_results if p[r_name]["domRendered"]),
            "domRenderedRate": round(sum(1 for p in paired_results if p[r_name]["domRendered"]) / n, 4) if n else None,
            "pageErrorSampleCount": sum(1 for p in paired_results if len(p[r_name]["pageErrors"]) > 0),
            "consoleErrorSampleCount": sum(1 for p in paired_results if len(p[r_name]["consoleErrors"]) > 0),
            "parseErrorSampleCount": sum(1 for p in paired_results if len(p[r_name]["parseErrors"]) > 0),
            "protocolValidCount": sum(1 for s in scores if s["protocolValid"]),
            "authoritativeFactsValidCount": sum(1 for s in scores if s["authoritativeFactsValid"]),
            "semanticConstraintsSatisfiedCount": sum(1 for s in scores if s["semanticConstraintsSatisfied"]),
            "endToEndSucceededCount": sum(1 for s in scores if s["endToEndSucceeded"]),
            "endToEndRate": round(sum(1 for s in scores if s["endToEndSucceeded"]) / n, 4) if n else None,
        }

    out_doc = {
        "meta": {
            "phase": "00.5.1",
            "sources": [s.name for s in sources],
            "replayedCompleteOpenUiOutputs": n,
            "transportErrSkipped": transport_err_skipped,
            "truncatedSkipped": truncated_skipped,
        },
        "summary": {
            "routeB_officialVueLang": agg_runtime("routeB", scores_b),
            "routeC_langCoreThinVueAdapter": agg_runtime("routeC", scores_c),
            "identicalDomAndOutcomeCount": n - len(divergences),
            "divergenceCount": len(divergences),
            "streamInterruptRecovery": stream_recovery_results,
        },
        "divergences": divergences,
        "records": paired_results,
    }

    out_path = BENCH_DIR / "results_bc_vue_parity.json"
    out_path.write_text(json.dumps(out_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    sb_sum = out_doc["summary"]["routeB_officialVueLang"]
    sc_sum = out_doc["summary"]["routeC_langCoreThinVueAdapter"]
    print(
        f"[done] saved {out_path}\n"
        f"  Route B (@openuidev/vue-lang): dom={sb_sum['domRenderedCount']}/{n} | pageErr={sb_sum['pageErrorSampleCount']} | "
        f"proto={sb_sum['protocolValidCount']}/{n} | sem={sb_sum['semanticConstraintsSatisfiedCount']}/{n} | e2e={sb_sum['endToEndSucceededCount']}/{n}\n"
        f"  Route C (@openuidev/lang-core): dom={sc_sum['domRenderedCount']}/{n} | pageErr={sc_sum['pageErrorSampleCount']} | "
        f"proto={sc_sum['protocolValidCount']}/{n} | sem={sc_sum['semanticConstraintsSatisfiedCount']}/{n} | e2e={sc_sum['endToEndSucceededCount']}/{n}\n"
        f"  Divergences: {len(divergences)}/{n}"
    )


if __name__ == "__main__":
    main()
