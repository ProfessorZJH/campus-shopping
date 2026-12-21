#!/usr/bin/env python3
"""
Phase 00.5.1 Independent Statistical Re-Computation & Audit Script

Independently evaluates and aggregates:
  1. Historical Phase 00.5 v1 results (`results_deepseek_18x3.json`, `results_gemini_18x3.json`)
     - Preserves original v1 evaluator numbers side-by-side
     - Re-scores ALL complete (non-truncated) v1 records via `phase-00.5.1-semantic-v2`
     - Transparently flags truncated v1 records (`rawTextPreview` without full `rawText`)
     - Resolves the historical Route D v1 `protocolValid=0%` vs partial re-validation mismatch
  2. Phase 00.5.1 v2 complete interleaved results (`results_deepseek_18x3_v2.json.gz`,
     `results_gemini_18x3_v2.json.gz`) with ZERO truncated outputs!

For every dataset & metric, computes:
  - All-requests totals (N=54/model, N=108 combined)
  - Conditional on transport success (`error is None`)
  - Strict paired intersection (same `provider + scenarioId + repeat` where ALL compared
    protocols had no transport error)
  - Per-model and per-scenario breakdowns
  - Detailed error taxonomy (429 rate-limit, timeout/network, http_other, protocol, authority, semantic)
  - Effective sample size `n`, Wilson 95% CI, and exact two-sided McNemar paired p-values
"""

from __future__ import annotations

import gzip
import json
import math
import statistics
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[4]
BENCH_DIR = Path(__file__).resolve().parent
EVAL_DIR = REPO_ROOT / "experiments" / "genui-engine-eval"

PROTOCOLS = ("routeA", "routeBC", "routeD", "routeE")


def load_json_auto(path: Path) -> dict[str, Any]:
    if str(path).endswith(".gz"):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            return json.load(f)
    return json.loads(path.read_text(encoding="utf-8"))


def wilson_ci_95(k: int, n: int) -> dict[str, float | None]:
    if n <= 0:
        return {"low": None, "high": None}
    z = 1.959963984540054
    p = k / n
    denom = 1.0 + (z * z) / n
    center = (p + (z * z) / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + (z * z) / (4.0 * n)) / n)) / denom
    return {
        "low": round(max(0.0, center - half), 4),
        "high": round(min(1.0, center + half), 4),
    }


def mcnemar_exact_p(n01: int, n10: int) -> float:
    """Exact two-sided binomial McNemar p-value for discordant pairs (n01, n10)."""
    m = n01 + n10
    if m == 0:
        return 1.0
    k = min(n01, n10)
    # P(X <= k) under Bin(m, 0.5)
    prob_tail = sum(math.comb(m, i) for i in range(k + 1)) * (0.5 ** m)
    return round(min(1.0, 2.0 * prob_tail), 6)


def classify_error(rec: dict[str, Any], ev: dict[str, Any]) -> str:
    err = rec.get("error") or ""
    if err:
        if "HTTP_429" in err or "429" in err:
            return "rate_limit_429"
        if "EXC:" in err or "Timeout" in err or "Connect" in err or "ReadError" in err:
            return "timeout_or_network"
        return "http_other"
    if not ev.get("protocolValid"):
        return "protocol_error"
    if not ev.get("authoritativeFactsValid", ev.get("authorityOk")):
        return "authority_error"
    if not ev.get("semanticConstraintsSatisfied", ev.get("businessSatisfied")):
        return "semantic_business_error"
    return "ok"


def rescore_with_v2_evaluator(
    records: list[dict[str, Any]],
    catalog: dict[str, Any],
    scenarios_by_id: dict[str, dict[str, Any]],
) -> tuple[list[dict[str, Any]], int]:
    """Re-evaluates every record that has complete `rawText` via the real JS semanticEvaluator."""
    to_eval = []
    truncated_count = 0
    for idx, rec in enumerate(records):
        has_full = "rawText" in rec and "rawTextPreview" not in rec
        if not has_full:
            truncated_count += 1
            continue
        to_eval.append({
            "_idx": idx,
            "protocol": rec["protocol"],
            "scenarioId": rec["scenarioId"],
            "scenario": scenarios_by_id.get(rec["scenarioId"], {"id": rec["scenarioId"]}),
            "rawText": rec.get("rawText", ""),
            "turns": rec.get("turns", []),
        })

    rescored_map: dict[int, dict[str, Any]] = {}
    if to_eval:
        with tempfile.TemporaryDirectory(prefix="campus_rescore_") as td:
            in_p = Path(td) / "in.json"
            out_p = Path(td) / "out.json"
            in_p.write_text(json.dumps({"catalog": catalog, "records": to_eval}, ensure_ascii=False), encoding="utf-8")
            subprocess.run(
                ["node", str(EVAL_DIR / "scripts" / "validate-outputs.mjs"), str(in_p), str(out_p)],
                cwd=str(EVAL_DIR),
                capture_output=True,
                text=True,
                check=True,
            )
            evaluated = json.loads(out_p.read_text(encoding="utf-8"))["evaluated"]
            for item in evaluated:
                rescored_map[item["_idx"]] = item["eval"]

    enriched = []
    for idx, rec in enumerate(records):
        copy = dict(rec)
        copy["_completeRawText"] = idx in rescored_map
        if idx in rescored_map:
            copy["evalV2"] = rescored_map[idx]
        else:
            copy["evalV2"] = None
        enriched.append(copy)
    return enriched, truncated_count


def rate_entry(k: int, n: int) -> dict[str, Any]:
    return {
        "passed": k,
        "n": n,
        "rate": round(k / n, 4) if n > 0 else None,
        "wilson95": wilson_ci_95(k, n),
    }


def summarize_records(records: list[dict[str, Any]], eval_key: str = "eval") -> dict[str, Any]:
    """Computes full, conditional (no transport error), paired intersection, per-model, per-scenario, and McNemar stats."""
    # Filter to records that have eval_key populated
    valid_recs = [r for r in records if isinstance(r.get(eval_key), dict)]
    skipped_truncated = len(records) - len(valid_recs)

    def get_metric(ev: dict[str, Any], name: str) -> bool:
        if name == "protocolValid":
            return bool(ev.get("protocolValid"))
        if name == "renderSucceeded":
            return bool(ev.get("renderSucceeded", ev.get("renderable")))
        if name == "authoritativeFactsValid":
            return bool(ev.get("authoritativeFactsValid", ev.get("authorityOk")))
        if name == "semanticConstraintsSatisfied":
            return bool(ev.get("semanticConstraintsSatisfied", ev.get("businessSatisfied")))
        if name == "endToEndSucceeded":
            return bool(ev.get("endToEndSucceeded", ev.get("taskCompleted")))
        return False

    def agg_group(recs: list[dict[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for proto in PROTOCOLS:
            pr = [r for r in recs if r["protocol"] == proto]
            n = len(pr)
            no_err = [r for r in pr if not r.get("error")]
            ne = len(no_err)
            tax = Counter(classify_error(r, r[eval_key]) for r in pr)
            p_toks = [r["promptTokens"] for r in no_err if r.get("promptTokens") is not None]
            c_toks = [r["completionTokens"] for r in no_err if r.get("completionTokens") is not None]
            unknown_usage = sum(1 for r in pr if r.get("usageStatus") == "UNKNOWN")
            lat = [r["fullLatencyMs"] for r in no_err if r.get("fullLatencyMs") is not None]

            out[proto] = {
                "allRequests": {
                    "n": n,
                    "httpSuccess": ne,
                    "protocolValid": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "protocolValid")), n),
                    "renderSucceeded": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "renderSucceeded")), n),
                    "authoritativeFactsValid": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "authoritativeFactsValid")), n),
                    "semanticConstraintsSatisfied": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "semanticConstraintsSatisfied")), n),
                    "endToEndSucceeded": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "endToEndSucceeded")), n),
                },
                "conditionalNoTransportError": {
                    "n": ne,
                    "protocolValid": rate_entry(sum(1 for r in no_err if get_metric(r[eval_key], "protocolValid")), ne),
                    "renderSucceeded": rate_entry(sum(1 for r in no_err if get_metric(r[eval_key], "renderSucceeded")), ne),
                    "authoritativeFactsValid": rate_entry(sum(1 for r in no_err if get_metric(r[eval_key], "authoritativeFactsValid")), ne),
                    "semanticConstraintsSatisfied": rate_entry(sum(1 for r in no_err if get_metric(r[eval_key], "semanticConstraintsSatisfied")), ne),
                    "endToEndSucceeded": rate_entry(sum(1 for r in no_err if get_metric(r[eval_key], "endToEndSucceeded")), ne),
                },
                "errorTaxonomy": dict(tax),
                "tokens": {
                    "avgPromptTokens": round(statistics.mean(p_toks), 1) if p_toks else None,
                    "avgCompletionTokens": round(statistics.mean(c_toks), 1) if c_toks else None,
                    "unknownUsageCount": unknown_usage,
                },
                "latencyMsP50": round(statistics.median(lat), 1) if lat else None,
            }
        return out

    # Strict paired intersection across all 4 protocols AND pairwise (A vs BC, etc.)
    by_key: dict[tuple[str, str, int], dict[str, dict[str, Any]]] = defaultdict(dict)
    for r in valid_recs:
        if not r.get("error"):
            key = (str(r.get("provider", "unknown")), str(r["scenarioId"]), int(r["repeat"]))
            by_key[key][r["protocol"]] = r

    # 4-way strict paired intersection (same provider + scenarioId + repeat present & no transport error in all 4)
    common4_keys = [k for k, m in by_key.items() if all(p in m for p in PROTOCOLS)]
    common4_summary: dict[str, Any] = {"pairedN": len(common4_keys), "byProtocol": {}}
    for proto in PROTOCOLS:
        pr = [by_key[k][proto] for k in common4_keys]
        n = len(pr)
        common4_summary["byProtocol"][proto] = {
            "protocolValid": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "protocolValid")), n),
            "authoritativeFactsValid": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "authoritativeFactsValid")), n),
            "semanticConstraintsSatisfied": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "semanticConstraintsSatisfied")), n),
            "endToEndSucceeded": rate_entry(sum(1 for r in pr if get_metric(r[eval_key], "endToEndSucceeded")), n),
        }

    # Pairwise strict intersections + McNemar exact p-value on endToEndSucceeded & semanticConstraintsSatisfied
    pairs = [("routeBC", "routeA"), ("routeBC", "routeD"), ("routeBC", "routeE"), ("routeE", "routeA"), ("routeA", "routeD")]
    pairwise: dict[str, Any] = {}
    for p1, p2 in pairs:
        pk = [k for k, m in by_key.items() if p1 in m and p2 in m]
        pair_res: dict[str, Any] = {"pairedN": len(pk)}
        for metric in ("protocolValid", "semanticConstraintsSatisfied", "endToEndSucceeded"):
            c1 = c2 = n10 = n01 = both = neither = 0
            for k in pk:
                v1 = get_metric(by_key[k][p1][eval_key], metric)
                v2 = get_metric(by_key[k][p2][eval_key], metric)
                if v1:
                    c1 += 1
                if v2:
                    c2 += 1
                if v1 and v2:
                    both += 1
                elif v1 and not v2:
                    n10 += 1
                elif not v1 and v2:
                    n01 += 1
                else:
                    neither += 1
            pair_res[metric] = {
                p1: rate_entry(c1, len(pk)),
                p2: rate_entry(c2, len(pk)),
                "diff": round((c1 - c2) / len(pk), 4) if pk else None,
                "discordant": {f"{p1}_only": n10, f"{p2}_only": n01, "both": both, "neither": neither},
                "mcnemarExactP": mcnemar_exact_p(n01, n10),
            }
        pairwise[f"{p1}_vs_{p2}"] = pair_res

    # Per-model breakdown
    providers = sorted({str(r.get("provider", "unknown")) for r in valid_recs})
    per_model = {prov: agg_group([r for r in valid_recs if r.get("provider") == prov]) for prov in providers}

    # Per-scenario breakdown (endToEndSucceeded & semanticConstraintsSatisfied per protocol)
    scenarios = sorted({str(r["scenarioId"]) for r in valid_recs})
    per_scenario: dict[str, Any] = {}
    for sc in scenarios:
        sc_map: dict[str, Any] = {}
        for proto in PROTOCOLS:
            pr = [r for r in valid_recs if r["scenarioId"] == sc and r["protocol"] == proto]
            no_err = [r for r in pr if not r.get("error")]
            sc_map[proto] = {
                "n": len(pr),
                "noErrN": len(no_err),
                "protocolValid": sum(1 for r in pr if get_metric(r[eval_key], "protocolValid")),
                "semanticOk": sum(1 for r in pr if get_metric(r[eval_key], "semanticConstraintsSatisfied")),
                "e2eOk": sum(1 for r in pr if get_metric(r[eval_key], "endToEndSucceeded")),
                "e2eRateNoErr": round(
                    sum(1 for r in no_err if get_metric(r[eval_key], "endToEndSucceeded")) / len(no_err), 4
                ) if no_err else None,
            }
        per_scenario[sc] = sc_map

    return {
        "evaluatedRecords": len(valid_recs),
        "skippedTruncatedRecords": skipped_truncated,
        "combined": agg_group(valid_recs),
        "perModel": per_model,
        "strictPairedAll4": common4_summary,
        "strictPairwiseMcNemar": pairwise,
        "perScenario": per_scenario,
    }


def main() -> None:
    catalog = json.loads((BENCH_DIR / "catalog_snapshot.json").read_text(encoding="utf-8"))
    spec = json.loads((BENCH_DIR / "scenarios_18.json").read_text(encoding="utf-8"))
    scenarios_by_id = {s["id"]: s for s in spec["scenarios"]}

    report: dict[str, Any] = {
        "meta": {
            "phase": "00.5.1",
            "evaluatorVersion": "phase-00.5.1-semantic-v2",
            "protocols": list(PROTOCOLS),
        }
    }

    # 1. Historical v1 datasets (immutable files)
    v1_ds_path = BENCH_DIR / "results_deepseek_18x3.json"
    v1_gm_path = BENCH_DIR / "results_gemini_18x3.json"
    if v1_ds_path.exists() and v1_gm_path.exists():
        v1_ds = load_json_auto(v1_ds_path)["records"]
        v1_gm = load_json_auto(v1_gm_path)["records"]
        v1_all = v1_ds + v1_gm
        # Original v1 scores (matches independent reviewer's audit!)
        report["v1HistoricalOriginalEval"] = summarize_records(v1_all, eval_key="eval")
        # Re-scored v1 non-truncated subset using Phase 00.5.1 strict semantic evaluator + fixed Route D adapter
        v1_rescored, v1_trunc = rescore_with_v2_evaluator(v1_all, catalog, scenarios_by_id)
        report["v1HistoricalRescoredCompleteSubset"] = {
            "note": (
                f"Historical v1 truncated {v1_trunc}/{len(v1_all)} records (`rawTextPreview` without full `rawText`). "
                f"Only the {len(v1_all) - v1_trunc} complete records are re-scored; truncated records are NEVER fabricated or reconstructed."
            ),
            "truncatedCountByProvider": {
                "deepseek": sum(1 for r in v1_rescored if r.get("provider") == "deepseek" and not r["_completeRawText"]),
                "gemini": sum(1 for r in v1_rescored if r.get("provider") == "gemini" and not r["_completeRawText"]),
            },
            "stats": summarize_records(v1_rescored, eval_key="evalV2"),
        }

    # 2. Phase 00.5.1 v2 complete interleaved datasets (.json.gz, ZERO truncation!)
    v2_records: list[dict[str, Any]] = []
    v2_sources: list[str] = []
    for fname in ("results_deepseek_18x3_v2.json.gz", "results_gemini_18x3_v2.json.gz"):
        p = BENCH_DIR / fname
        if p.exists():
            doc = load_json_auto(p)
            v2_records.extend(doc["records"])
            v2_sources.append(fname)

    if v2_records:
        report["v2CompleteInterleaved"] = {
            "sources": v2_sources,
            "totalRecords": len(v2_records),
            "truncatedCount": sum(1 for r in v2_records if "rawTextPreview" in r),
            "stats": summarize_records(v2_records, eval_key="eval"),
        }

    out_path = BENCH_DIR / "results_stats_recomputed.json"
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[done] saved {out_path}")

    if "v1HistoricalOriginalEval" in report:
        p4 = report["v1HistoricalOriginalEval"]["strictPairwiseMcNemar"]["routeBC_vs_routeA"]["endToEndSucceeded"]
        print(
            f"  [v1 original paired A vs BC] N={p4['routeA']['n']} | "
            f"A={p4['routeA']['passed']}/{p4['routeA']['n']} | BC={p4['routeBC']['passed']}/{p4['routeBC']['n']} | p={p4['mcnemarExactP']}"
        )
    if "v2CompleteInterleaved" in report:
        v2s = report["v2CompleteInterleaved"]["stats"]
        print(f"  [v2 complete interleaved] records={v2s['evaluatedRecords']} (truncated={v2s['skippedTruncatedRecords']})")
        for proto in PROTOCOLS:
            c = v2s["combined"][proto]["allRequests"]
            cn = v2s["combined"][proto]["conditionalNoTransportError"]
            print(
                f"    {proto:7s} | all E2E={c['endToEndSucceeded']['passed']}/{c['n']} ({(c['endToEndSucceeded']['rate'] or 0)*100:5.1f}%) "
                f"| noErr E2E={cn['endToEndSucceeded']['passed']}/{cn['n']} ({(cn['endToEndSucceeded']['rate'] or 0)*100:5.1f}%) "
                f"| proto={cn['protocolValid']['passed']}/{cn['n']} | auth={cn['authoritativeFactsValid']['passed']}/{cn['n']}"
            )
        p_bc_a = v2s["strictPairwiseMcNemar"]["routeBC_vs_routeA"]["endToEndSucceeded"]
        print(
            f"  [v2 strict paired BC vs A] N={p_bc_a['routeA']['n']} | "
            f"A={p_bc_a['routeA']['passed']}/{p_bc_a['routeA']['n']} | BC={p_bc_a['routeBC']['passed']}/{p_bc_a['routeBC']['n']} | "
            f"McNemar p={p_bc_a['mcnemarExactP']}"
        )


if __name__ == "__main__":
    main()
