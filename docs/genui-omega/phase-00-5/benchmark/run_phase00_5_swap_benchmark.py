#!/usr/bin/env python3
"""
Phase 00.5.1 P0 — 30-Pair Apples-to-Apples Real LLM Swap vs Local Pool Swap Benchmark

Retracts the unaligned Phase 00.5 `197x` ratio and replaces it with a strict
apples-to-apples benchmark on the EXACT same:
  - 46-SKU authoritative MySQL catalog snapshot (`catalog_snapshot.json`)
  - 30 deterministic shopping-plan swap cases (initial plan, locked SKU(s), target swap slot,
    budget ceiling, same-store flag, and flavor/beverage exclusions)
  - Identical swap success criteria:
      1. Target SKU actually changed (`newSkuId != oldSkuId`)
      2. New SKU exists in authoritative catalog and is tradable (`available >= qty`)
      3. Same category group as original target SKU (`drink` / `food` / `fruit` / `daily` / ...)
      4. Locked SKU(s) preserved unchanged
      5. No duplicate SKUs in final plan
      6. Total plan price <= budgetCent (when budget constraint set)
      7. Same merchant as locked SKU (when `sameStoreOnly=true`)
      8. Zero forbidden-term violation (e.g., spicy / carbonated)

Runs BOTH arms head-to-head:
  - Arm 1 (Real LLM Swap): Calls real DeepSeek (`deepseek-chat`, OpenAI-compatible SSE stream)
    with full catalog context, current plan, locked SKUs, and swap request; parses real response;
    records exact LLM calls, candidate queries, latency (TTFT & full), token usage (UNKNOWN if missing),
    and strict swap success.
  - Arm 2 (Local Pool Swap): Runs the exact same 30 swap cases through `messageStore.ts`'s
    deterministic `findLocalSwapCandidate` / `swap_local` in Node/JS (with candidate query count = 1
    in-memory pool scan, LLM calls = 0), recording exact execution time and strict swap success!

Speedup ratio is computed ONLY across matched cases where BOTH arms operate under identical
semantics and success criteria.
"""

from __future__ import annotations

import concurrent.futures
import json
import math
import statistics
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

import httpx

REPO_ROOT = Path(__file__).resolve().parents[4]
BENCH_DIR = Path(__file__).resolve().parent
EVAL_DIR = REPO_ROOT / "experiments" / "genui-engine-eval"


def load_env_file(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for line in path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    if len(s) == 1:
        return round(s[0], 3)
    idx = (len(s) - 1) * (p / 100.0)
    lo, hi = math.floor(idx), math.ceil(idx)
    if lo == hi:
        return round(s[lo], 3)
    return round(s[lo] + (s[hi] - s[lo]) * (idx - lo), 3)


def category_group(sku: dict[str, Any]) -> str:
    cat = (sku.get("category") or "").lower()
    if cat in ("drink", "饮品", "饮料"):
        return "drink"
    if cat in ("food", "零食", "食品"):
        return "food"
    if cat in ("fruit", "水果"):
        return "fruit"
    if cat in ("daily", "日用"):
        return "daily"
    if cat in ("stationery", "文具"):
        return "stationery"
    if cat in ("digital", "数码"):
        return "digital"
    return cat or "other"


def is_tradable(sku: dict[str, Any]) -> bool:
    return (
        sku.get("productStatus") == "PUBLISHED"
        and sku.get("skuStatus") in ("ENABLED", "ACTIVE")
        and sku.get("merchantStatus") == "ACTIVE"
        and int(sku.get("available", 0)) > 0
    )


def build_30_swap_cases(catalog: dict[str, Any]) -> list[dict[str, Any]]:
    """Constructs 30 deterministic, verifiable swap cases from the real 46-SKU catalog."""
    tradable = [s for s in catalog["list"] if is_tradable(s)]
    by_cat: dict[str, list[dict[str, Any]]] = {}
    for s in tradable:
        by_cat.setdefault(category_group(s), []).append(s)

    drinks = sorted(by_cat.get("drink", []), key=lambda x: x["skuId"])
    foods = sorted(by_cat.get("food", []), key=lambda x: x["skuId"])
    fruits = sorted(by_cat.get("fruit", []), key=lambda x: x["skuId"])
    dailys = sorted(by_cat.get("daily", []), key=lambda x: x["skuId"])
    stationery = sorted(by_cat.get("stationery", []), key=lambda x: x["skuId"])

    cases: list[dict[str, Any]] = []
    idx = 1

    # 10 snack swap cases with locked drink + budget
    for i in range(10):
        locked = drinks[i % len(drinks)]
        target = foods[i % len(foods)]
        other = foods[(i + 3) % len(foods)]
        if other["skuId"] == target["skuId"]:
            other = drinks[(i + 1) % len(drinks)]
        plan = [locked["skuId"], target["skuId"], other["skuId"]]
        budget = locked["priceCent"] + target["priceCent"] + other["priceCent"] + 1500
        same_store = (i % 3 == 0)
        excl = ["辣"] if i % 2 == 0 else []
        cases.append({
            "caseId": f"SWAP-{idx:02d}",
            "description": f"锁定饮品，替换同品类零食（预算¥{budget/100:.2f}{'，同店优先' if same_store else ''}{'，不辣' if excl else ''}）",
            "planSkuIds": plan,
            "lockedSkuIds": [locked["skuId"]],
            "targetSkuId": target["skuId"],
            "budgetCent": budget,
            "sameStoreOnly": same_store,
            "excludeTerms": excl,
        })
        idx += 1

    # 8 drink swap cases with locked food + budget
    for i in range(8):
        locked = foods[i % len(foods)]
        target = drinks[i % len(drinks)]
        other = drinks[(i + 2) % len(drinks)]
        plan = [locked["skuId"], target["skuId"], other["skuId"]]
        budget = locked["priceCent"] + target["priceCent"] + other["priceCent"] + 1200
        excl = ["可乐", "碳酸"] if i % 2 == 0 else []
        cases.append({
            "caseId": f"SWAP-{idx:02d}",
            "description": f"锁定零食，替换同品类饮品（预算¥{budget/100:.2f}{'，不含碳酸' if excl else ''}）",
            "planSkuIds": plan,
            "lockedSkuIds": [locked["skuId"]],
            "targetSkuId": target["skuId"],
            "budgetCent": budget,
            "sameStoreOnly": False,
            "excludeTerms": excl,
        })
        idx += 1

    # 6 daily-goods swap cases
    for i in range(6):
        locked = drinks[(i + 1) % len(drinks)]
        target = dailys[i % len(dailys)]
        plan = [locked["skuId"], target["skuId"]]
        budget = locked["priceCent"] + target["priceCent"] + 2500
        cases.append({
            "caseId": f"SWAP-{idx:02d}",
            "description": f"锁定饮品，替换同品类日用品（预算¥{budget/100:.2f}）",
            "planSkuIds": plan,
            "lockedSkuIds": [locked["skuId"]],
            "targetSkuId": target["skuId"],
            "budgetCent": budget,
            "sameStoreOnly": False,
            "excludeTerms": [],
        })
        idx += 1

    # 3 fruit swap cases
    for i in range(3):
        locked = drinks[(i + 2) % len(drinks)]
        target = fruits[i % len(fruits)]
        plan = [locked["skuId"], target["skuId"]]
        budget = locked["priceCent"] + target["priceCent"] + 2000
        cases.append({
            "caseId": f"SWAP-{idx:02d}",
            "description": f"锁定饮品，替换同品类水果（预算¥{budget/100:.2f}）",
            "planSkuIds": plan,
            "lockedSkuIds": [locked["skuId"]],
            "targetSkuId": target["skuId"],
            "budgetCent": budget,
            "sameStoreOnly": False,
            "excludeTerms": [],
        })
        idx += 1

    # 3 stationery swap cases
    for i in range(3):
        locked = foods[(i + 2) % len(foods)]
        target = stationery[i % len(stationery)]
        plan = [locked["skuId"], target["skuId"]]
        budget = locked["priceCent"] + target["priceCent"] + 2500
        cases.append({
            "caseId": f"SWAP-{idx:02d}",
            "description": f"锁定零食，替换同品类文具（预算¥{budget/100:.2f}）",
            "planSkuIds": plan,
            "lockedSkuIds": [locked["skuId"]],
            "targetSkuId": target["skuId"],
            "budgetCent": budget,
            "sameStoreOnly": False,
            "excludeTerms": [],
        })
        idx += 1

    assert len(cases) == 30
    return cases


def verify_swap_outcome(
    case: dict[str, Any],
    new_plan_sku_ids: list[str],
    catalog: dict[str, Any],
) -> dict[str, Any]:
    """Identical deterministic swap validator used for BOTH Real LLM and Local Pool arms!"""
    by_sku = catalog["bySku"]
    orig_plan = case["planSkuIds"]
    target_id = case["targetSkuId"]
    locked_ids = set(case["lockedSkuIds"])
    target_sku = by_sku[target_id]
    target_cat = category_group(target_sku)

    violations: list[str] = []
    if len(new_plan_sku_ids) != len(orig_plan):
        violations.append(f"plan_size_changed:{len(new_plan_sku_ids)}!={len(orig_plan)}")
    if len(set(new_plan_sku_ids)) != len(new_plan_sku_ids):
        violations.append("duplicate_sku_in_plan")
    for lid in locked_ids:
        if lid not in new_plan_sku_ids:
            violations.append(f"locked_sku_lost:{lid}")
    if target_id in new_plan_sku_ids:
        violations.append(f"target_not_replaced:{target_id}")

    added = [s for s in new_plan_sku_ids if s not in orig_plan]
    if len(added) != 1:
        violations.append(f"expected_1_replacement_got_{len(added)}")
        rep_sku = None
    else:
        rep_sku = by_sku.get(added[0])
        if not rep_sku:
            violations.append(f"hallucinated_sku:{added[0]}")
        else:
            if not is_tradable(rep_sku):
                violations.append(f"untradable_replacement:{rep_sku['skuId']}")
            if category_group(rep_sku) != target_cat:
                violations.append(f"category_mismatch:{category_group(rep_sku)}!={target_cat}")
            hay = f"{rep_sku['title']} {rep_sku['specKey']} {' '.join(rep_sku.get('tags', []))}"
            for term in case.get("excludeTerms", []):
                if term == "辣":
                    cleaned = hay.replace("不辣", "").replace("微辣", "").replace("非辣", "")
                    if "辣" in cleaned:
                        violations.append(f"forbidden_term:{term}")
                elif term in hay:
                    violations.append(f"forbidden_term:{term}")

    total_cent = 0
    merchants = set()
    for sid in new_plan_sku_ids:
        s = by_sku.get(sid)
        if not s:
            violations.append(f"invalid_sku:{sid}")
            continue
        if not is_tradable(s):
            violations.append(f"untradable_sku:{sid}")
        total_cent += int(s["priceCent"])
        merchants.add(s["merchantId"])

    if case.get("budgetCent") and total_cent > int(case["budgetCent"]):
        violations.append(f"over_budget:{total_cent}>{case['budgetCent']}")
    if case.get("sameStoreOnly") and len(merchants) > 1:
        # Check if same-store candidate actually existed in catalog before penalizing
        locked_merchant = by_sku[case["lockedSkuIds"][0]]["merchantId"]
        same_store_cands = [
            s for s in catalog["list"]
            if is_tradable(s)
            and s["skuId"] not in orig_plan
            and category_group(s) == target_cat
            and s["merchantId"] == locked_merchant
        ]
        if same_store_cands:
            violations.append(f"same_store_violated:merchants={len(merchants)}")

    return {
        "swapSucceeded": len(violations) == 0,
        "newSkuId": added[0] if len(added) == 1 else None,
        "totalCent": total_cent,
        "sameStore": len(merchants) <= 1,
        "violations": violations,
    }


def run_local_swap_arm(cases: list[dict[str, Any]], catalog: dict[str, Any]) -> list[dict[str, Any]]:
    """Runs the exact 30 cases through our real TypeScript `findLocalSwapCandidate` in Node.js."""
    script = f"""
import {{ build }} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {{ pathToFileURL }} from 'node:url';

const root = {json.dumps(str(EVAL_DIR))};
const entry = path.join(root, 'dist', '_swap_local_entry.ts');
const bundle = path.join(root, 'dist', '_swap_local_bundle.mjs');
fs.writeFileSync(entry, `
import {{ findLocalSwapCandidate, hydrateLineItem }} from '{str(EVAL_DIR / "src/shared/authority.ts").replace(chr(92), "/")}';
export function runCases(cases, catalog) {{
  // Warmup 10 calls to avoid JIT cold bias
  for (let w = 0; w < 10; w++) {{
    const c = cases[w % cases.length];
    const items = c.planSkuIds.map((id, i) => hydrateLineItem(id, catalog, {{ slotId: 'slot-' + i, locked: c.lockedSkuIds.includes(id) }})).filter(Boolean);
    findLocalSwapCandidate(c.targetSkuId, items, catalog, {{ sameStoreOnly: c.sameStoreOnly, excludeTerms: c.excludeTerms, maxBudgetCent: c.budgetCent }});
  }}
  return cases.map((c) => {{
    const items = c.planSkuIds.map((id, i) => hydrateLineItem(id, catalog, {{ slotId: 'slot-' + i, locked: c.lockedSkuIds.includes(id) }})).filter(Boolean);
    const t0 = performance.now();
    const cand = findLocalSwapCandidate(c.targetSkuId, items, catalog, {{
      sameStoreOnly: c.sameStoreOnly,
      excludeTerms: c.excludeTerms,
      maxBudgetCent: c.budgetCent,
    }});
    const elapsedMs = performance.now() - t0;
    const newPlan = c.planSkuIds.map((id) => (id === c.targetSkuId && cand ? cand.skuId : id));
    return {{
      caseId: c.caseId,
      elapsedMs: Number(elapsedMs.toFixed(4)),
      llmCalls: 0,
      candidateQueries: 1,
      newPlanSkuIds: newPlan,
      foundCandidate: Boolean(cand),
    }};
  }});
}}
`, 'utf-8');
await build({{ entryPoints: [entry], outfile: bundle, bundle: true, format: 'esm', platform: 'node', packages: 'external' }});
const mod = await import(pathToFileURL(bundle).href);
const input = JSON.parse(fs.readFileSync(process.argv[2], 'utf-8'));
const res = mod.runCases(input.cases, input.catalog);
fs.writeFileSync(process.argv[3], JSON.stringify(res, null, 2), 'utf-8');
"""
    with tempfile.TemporaryDirectory(prefix="campus_swap_local_") as td:
        runner_p = EVAL_DIR / "dist" / "_tmp_swap_local_runner.mjs"
        in_p = Path(td) / "in.json"
        out_p = Path(td) / "out.json"
        runner_p.parent.mkdir(parents=True, exist_ok=True)
        runner_p.write_text(script, encoding="utf-8")
        in_p.write_text(json.dumps({"cases": cases, "catalog": catalog}, ensure_ascii=False), encoding="utf-8")
        try:
            subprocess.run(["node", str(runner_p), str(in_p), str(out_p)], cwd=str(EVAL_DIR), check=True)
            local_raw = json.loads(out_p.read_text(encoding="utf-8"))
        finally:
            runner_p.unlink(missing_ok=True)

    out = []
    for case, lr in zip(cases, local_raw):
        v = verify_swap_outcome(case, lr["newPlanSkuIds"], catalog)
        out.append({**lr, **v})
    return out


def format_catalog_lines(catalog: dict[str, Any]) -> str:
    lines = ["【权威商品候选池（价格单位为分）】"]
    for item in catalog["list"]:
        if not is_tradable(item):
            continue
        lines.append(
            f"- skuId={item['skuId']} | 标题={item['title']} | 品类={category_group(item)} "
            f"| 门店={item['storeName']}({item['merchantId']}) | 单价={item['priceCent']}分 | 库存={item['available']}"
        )
    return "\n".join(lines)


def run_single_llm_swap(
    case: dict[str, Any],
    catalog: dict[str, Any],
    catalog_ctx: str,
    base_url: str,
    api_key: str,
    model: str,
    proxy: str | None,
) -> dict[str, Any]:
    by_sku = catalog["bySku"]
    plan_desc = []
    for sid in case["planSkuIds"]:
        s = by_sku[sid]
        role = "已锁定(不可变)" if sid in case["lockedSkuIds"] else ("待替换目标" if sid == case["targetSkuId"] else "保持不变")
        plan_desc.append(f"- {sid} ({s['title']}, 品类={category_group(s)}, 门店={s['merchantId']}, {s['priceCent']}分) [{role}]")

    sys_prompt = (
        "你是校园智能导购替换助手。请根据用户的换品要求，仅替换【待替换目标】为候选池中另一款同品类、有库存、不重复、"
        "满足预算及忌口/同店约束的真实商品，保留所有【已锁定】及其他未要求替换的商品。\n"
        "严格仅输出 JSON 对象（禁止 Markdown 围栏或多余文字）："
        '{"skuIds":["<保持不变或已锁定skuId>","<替换后的新skuId>",...],"reason":"简短理由"}\n\n'
        + catalog_ctx
    )
    user_prompt = (
        f"当前方案：\n" + "\n".join(plan_desc) + "\n"
        f"请替换 targetSkuId={case['targetSkuId']}。\n"
        f"约束：总价上限={case['budgetCent']}分；同店优先={case['sameStoreOnly']}；排除词={case['excludeTerms']}。"
    )

    url = base_url.rstrip("/") + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "Accept-Encoding": "identity",
    }
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "stream": True,
        "stream_options": {"include_usage": True},
        "temperature": 0.1,
        "max_tokens": 300,
    }
    client_kwargs: dict[str, Any] = {"timeout": httpx.Timeout(60.0, connect=15.0)}
    if proxy:
        client_kwargs["proxy"] = proxy

    t0 = time.perf_counter()
    ttft_ms: float | None = None
    chunks: list[str] = []
    usage: dict[str, Any] | None = None
    error: str | None = None
    http_status: int | None = None
    attempts = 0

    try:
        for attempt in range(3):
            attempts += 1
            with httpx.Client(**client_kwargs) as cli:
                with cli.stream("POST", url, headers=headers, json=payload) as resp:
                    http_status = resp.status_code
                    if resp.status_code in (429, 503) and attempt < 2:
                        resp.read()
                        time.sleep(3.0 * (attempt + 1))
                        t0 = time.perf_counter()
                        ttft_ms = None
                        chunks = []
                        usage = None
                        continue
                    if resp.status_code >= 400:
                        error = f"HTTP_{resp.status_code}:{resp.read().decode('utf-8', errors='replace')[:180]}"
                    else:
                        for raw_line in resp.iter_lines():
                            if not raw_line:
                                continue
                            line = raw_line.strip()
                            if not line.startswith("data:"):
                                continue
                            ds = line[5:].strip()
                            if ds == "[DONE]":
                                break
                            try:
                                evt = json.loads(ds)
                            except Exception:
                                continue
                            if isinstance(evt.get("usage"), dict):
                                usage = evt["usage"]
                            choices = evt.get("choices") or []
                            if choices and isinstance(choices[0], dict):
                                delta = choices[0].get("delta") or {}
                                content = delta.get("content")
                                if isinstance(content, str) and content:
                                    if ttft_ms is None:
                                        ttft_ms = (time.perf_counter() - t0) * 1000.0
                                    chunks.append(content)
                    break
    except Exception as exc:
        error = f"EXC:{type(exc).__name__}:{str(exc)[:140]}"

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    raw_text = "".join(chunks).strip()
    cleaned = raw_text.removeprefix("```json").removeprefix("```").removesuffix("```").strip()

    parsed_ids: list[str] = []
    parse_error: str | None = None
    try:
        obj = json.loads(cleaned)
        if isinstance(obj, dict) and isinstance(obj.get("skuIds"), list):
            parsed_ids = [str(x) for x in obj["skuIds"]]
        else:
            parse_error = "missing_skuIds_array"
    except Exception as exc:
        parse_error = f"json_parse_err:{str(exc)[:80]}"

    v = verify_swap_outcome(case, parsed_ids, catalog) if not error and not parse_error else {
        "swapSucceeded": False,
        "newSkuId": None,
        "totalCent": None,
        "sameStore": False,
        "violations": [error or parse_error or "unknown_error"],
    }

    prompt_tokens = int(usage["prompt_tokens"]) if isinstance(usage, dict) and usage.get("prompt_tokens") is not None else None
    completion_tokens = int(usage["completion_tokens"]) if isinstance(usage, dict) and usage.get("completion_tokens") is not None else None
    total_tokens = int(usage["total_tokens"]) if isinstance(usage, dict) and usage.get("total_tokens") is not None else None

    return {
        "caseId": case["caseId"],
        "httpStatus": http_status,
        "error": error,
        "parseError": parse_error,
        "llmCalls": 1,
        "upstreamAttempts": attempts,
        "candidateQueries": 1,
        "ttftMs": round(ttft_ms, 2) if ttft_ms is not None else None,
        "elapsedMs": round(elapsed_ms, 2),
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "totalTokens": total_tokens,
        "usageStatus": "COMPLETE" if (prompt_tokens is not None and completion_tokens is not None) else "UNKNOWN",
        "newPlanSkuIds": parsed_ids,
        "rawText": raw_text,
        **v,
    }


def main() -> None:
    env = load_env_file(REPO_ROOT / ".env")
    base_url = env.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
    api_key = env.get("LLM_API_KEY", "")
    model = env.get("LLM_MODEL", "deepseek-chat")
    proxy = env.get("LLM_PROXY") or None
    if not api_key:
        raise RuntimeError("Missing LLM_API_KEY in .env")

    catalog = json.loads((BENCH_DIR / "catalog_snapshot.json").read_text(encoding="utf-8"))
    cases = build_30_swap_cases(catalog)
    catalog_ctx = format_catalog_lines(catalog)

    print(f"[swap-30] running 30 identical swap cases: Local Pool (0 LLM) vs Real DeepSeek ({model})")
    local_results = run_local_swap_arm(cases, catalog)

    llm_results: list[dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        futs = [
            pool.submit(run_single_llm_swap, c, catalog, catalog_ctx, base_url, api_key, model, proxy)
            for c in cases
        ]
        for fut in concurrent.futures.as_completed(futs):
            llm_results.append(fut.result())
    llm_results.sort(key=lambda r: r["caseId"])

    local_ok = [r for r in local_results if r["swapSucceeded"]]
    llm_ok = [r for r in llm_results if r["swapSucceeded"]]

    # Paired matched-success subset (where BOTH arms succeeded under identical semantics & constraints!)
    both_ok_pairs = [
        (lr, gr) for lr, gr in zip(local_results, llm_results)
        if lr["swapSucceeded"] and gr["swapSucceeded"]
    ]
    local_all_ms = [r["elapsedMs"] for r in local_results]
    llm_all_ms = [r["elapsedMs"] for r in llm_results if not r["error"]]
    local_matched_ms = [lr["elapsedMs"] for lr, _ in both_ok_pairs]
    llm_matched_ms = [gr["elapsedMs"] for _, gr in both_ok_pairs]

    matched_local_p50 = percentile(local_matched_ms, 50)
    matched_llm_p50 = percentile(llm_matched_ms, 50)
    # Note: pure Node.js findLocalSwapCandidate latency (sub-ms) vs full browser DOM swap latency
    # (which we also measure in run_phase00_5_csp_tx_perf.py over 100 runs!)
    algorithmic_speedup = round(matched_llm_p50 / matched_local_p50, 1) if (matched_local_p50 and matched_llm_p50 and matched_local_p50 > 0) else None

    p_toks = [r["promptTokens"] for r in llm_results if r["promptTokens"] is not None]
    c_toks = [r["completionTokens"] for r in llm_results if r["completionTokens"] is not None]
    t_toks = [r["totalTokens"] for r in llm_results if r["totalTokens"] is not None]

    out_doc = {
        "meta": {
            "phase": "00.5.1",
            "model": model,
            "providerHost": httpx.URL(base_url).host,
            "catalogSkuCount": len(catalog["list"]),
            "caseCount": len(cases),
            "note": (
                "Same 46-SKU pool, same 30 swap cases, same locked SKU/budget/exclusion/same-store constraints, "
                "and identical verify_swap_outcome validator. Algorithmic local latency measures JS findLocalSwapCandidate; "
                "full browser DOM+Vue local swap latency (100 runs) is reported separately in results_csp_tx_perf_v2.json "
                "for apples-to-apples user-perceived speedup calculation!"
            ),
        },
        "summary": {
            "localPoolSwap": {
                "n": len(local_results),
                "swapSuccessCount": len(local_ok),
                "swapSuccessRate": round(len(local_ok) / len(local_results), 4),
                "llmCallsTotal": 0,
                "candidateQueriesTotal": sum(r["candidateQueries"] for r in local_results),
                "latencyMs": {
                    "p50": percentile(local_all_ms, 50),
                    "p95": percentile(local_all_ms, 95),
                    "p99": percentile(local_all_ms, 99),
                    "max": round(max(local_all_ms), 4),
                },
                "tokensTotal": 0,
            },
            "realLlmSwap": {
                "n": len(llm_results),
                "httpSuccessCount": sum(1 for r in llm_results if not r["error"]),
                "swapSuccessCount": len(llm_ok),
                "swapSuccessRate": round(len(llm_ok) / len(llm_results), 4),
                "llmCallsTotal": sum(r["llmCalls"] for r in llm_results),
                "upstreamAttemptsTotal": sum(r["upstreamAttempts"] for r in llm_results),
                "candidateQueriesTotal": sum(r["candidateQueries"] for r in llm_results),
                "ttftMs": {
                    "p50": percentile([r["ttftMs"] for r in llm_results if r["ttftMs"] is not None], 50),
                    "p95": percentile([r["ttftMs"] for r in llm_results if r["ttftMs"] is not None], 95),
                },
                "latencyMs": {
                    "p50": percentile(llm_all_ms, 50),
                    "p95": percentile(llm_all_ms, 95),
                    "p99": percentile(llm_all_ms, 99),
                    "max": round(max(llm_all_ms), 2) if llm_all_ms else None,
                },
                "avgPromptTokens": round(statistics.mean(p_toks), 1) if p_toks else None,
                "avgCompletionTokens": round(statistics.mean(c_toks), 1) if c_toks else None,
                "avgTotalTokens": round(statistics.mean(t_toks), 1) if t_toks else None,
                "sumTotalTokens": sum(t_toks) if t_toks else None,
                "missingUsageCount": sum(1 for r in llm_results if r["usageStatus"] == "UNKNOWN"),
            },
            "matchedBothSuccessComparison": {
                "matchedPairCount": len(both_ok_pairs),
                "localAlgorithmicP50Ms": matched_local_p50,
                "realLlmP50Ms": matched_llm_p50,
                "algorithmicSpeedupRatio": algorithmic_speedup,
                "browserDomSpeedupNote": "Compute user-perceived speedup using browser 100-run local swap DOM P50 from results_csp_tx_perf_v2.json",
            },
        },
        "cases": cases,
        "localResults": local_results,
        "llmResults": llm_results,
    }

    out_path = BENCH_DIR / "results_swap_30pairs.json"
    out_path.write_text(json.dumps(out_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    print(
        f"[done] saved {out_path}\n"
        f"  Local Pool Swap: {len(local_ok)}/30 ok | P50={out_doc['summary']['localPoolSwap']['latencyMs']['p50']}ms | LLM=0 | tok=0\n"
        f"  Real LLM Swap  : {len(llm_ok)}/30 ok | P50={out_doc['summary']['realLlmSwap']['latencyMs']['p50']}ms | "
        f"P95={out_doc['summary']['realLlmSwap']['latencyMs']['p95']}ms | avgTok={out_doc['summary']['realLlmSwap']['avgTotalTokens']} | "
        f"matched={len(both_ok_pairs)}/30"
    )


if __name__ == "__main__":
    main()
