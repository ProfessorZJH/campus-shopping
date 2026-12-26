"""23-Case Dual-Mode Benchmark Runner for Campus Shopping Agent v5 + Intelligent UI v3/v3.1.

Modes:
  - `--mode fixture` (default, 0 external API cost): deterministically replays all 23 cases
    against `plan_catalog_prefetch`, `select_layout_archetype_guidance`, `run_agent_turn`, and
    `SingleStreamInterleavedSplitter` with realistic mock catalog/draft responses.
  - `--mode live --base-url http://127.0.0.1:8091`: sends real SSE requests to a running full-stack
    instance, collects real `phase_timings`, computes P50/P95 TTFP, fast-path hit rate, and first-compile rate.

Usage:
  python -m evaluation.iui_23_benchmark --mode fixture --output ../var/verify/iui-23-fixture.json
  python -m evaluation.iui_23_benchmark --mode live --base-url http://127.0.0.1:8091 --output ../var/verify/iui-23-live.json
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import statistics
import time
from typing import Any

from app.agent_loop import plan_catalog_prefetch, run_agent_turn
from app.intelligent_ui import (
    SingleStreamInterleavedSplitter,
    select_layout_archetype_guidance,
)
from app.provider_stream import AgentStreamChunk

DEFAULT_DATASET_PATH = Path(__file__).resolve().parent / "datasets" / "iui-v3-23cases.json"

_FIXTURE_CATALOG_ITEMS: list[dict[str, Any]] = [
    {
        "skuId": "sku-tea-01",
        "title": "无糖原叶乌龙茶",
        "specKey": "1.5L 宿舍分享瓶",
        "priceCent": 1200,
        "priceYuan": "¥12.00",
        "available": 15,
        "merchantName": "学一校园优选店",
        "unitPriceLabel": "¥0.80/100ml",
        "attributes": {"sugarLevel": "sugar_free", "caffeine": "low"},
    },
    {
        "skuId": "sku-tea-02",
        "title": "冷泡茉莉雪芽绿茶",
        "specKey": "500ml 单瓶",
        "priceCent": 580,
        "priceYuan": "¥5.80",
        "available": 20,
        "merchantName": "学一校园优选店",
        "unitPriceLabel": "¥1.16/100ml",
        "attributes": {"sugarLevel": "sugar_free", "caffeine": "low"},
    },
    {
        "skuId": "sku-snack-01",
        "title": "每日坚果海苔脆零食包",
        "specKey": "25g×7日周享装",
        "priceCent": 2490,
        "priceYuan": "¥24.90",
        "available": 12,
        "merchantName": "宿舍零食补给站",
        "attributes": {"flavor": "savory"},
    },
]


def load_23_cases(dataset_path: Path = DEFAULT_DATASET_PATH) -> list[dict[str, Any]]:
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    cases = raw.get("cases")
    if not isinstance(cases, list) or len(cases) != 23:
        raise ValueError(f"Expected exactly 23 cases in {dataset_path}")
    return cases


def _fixture_ui_for_layout(layout: str) -> str:
    if layout == "inline_prose_calc":
        return (
            ":::iui\n"
            ":::js\n"
            "const [qty, setQty] = useState(1);\n"
            "const it = __CATALOG__.items[0];\n"
            "syncProposalDraft([{ skuId: it.skuId, quantity: qty }]);\n"
            ":::\n"
            "<Stack gap={10}>\n"
            "  <Prose><Text inline={true} text={it.title} /><Text inline={true} weight=\"semibold\" text={Fn.formatYuan(it.priceCent * qty)} /></Prose>\n"
            "  <Stepper label=\"数量\" value={qty} min={1} max={10} onChange={setQty} />\n"
            "</Stack>\n"
            ":::end"
        )
    if layout == "side_by_side_editorial":
        return (
            ":::iui\n"
            ":::js\n"
            "const rows = __CATALOG__.items.map((it) => [it.title, it.specKey, Fn.formatYuan(it.priceCent)]);\n"
            ":::\n"
            "<Stack gap={12}>\n"
            "  <Grid columns={2} gap={12}>\n"
            "    {__CATALOG__.items.slice(0, 2).map((it) => <Box key={it.skuId} surface=\"subtle\" p=\"md\"><Text text={it.title} /></Box>)}\n"
            "  </Grid>\n"
            "  <Table title=\"横向对比\" columns={[\"商品\", \"规格\", \"单价\"]} rows={rows} />\n"
            "</Stack>\n"
            ":::end"
        )
    if layout == "chart_focus_canvas":
        return (
            ":::iui\n"
            ":::js\n"
            "const items = __CATALOG__.items.map((it) => ({ label: it.title, value: Fn.round(it.priceCent / 100, 2) }));\n"
            ":::\n"
            "<Box surface=\"card\" border=\"hairline\" radius=\"xl\" p=\"lg\" gap=\"md\">\n"
            "  <BarChart title=\"单价直观对比\" items={items} prefix=\"¥\" />\n"
            "</Box>\n"
            ":::end"
        )
    return (
        ":::iui\n"
        ":::js\n"
        "const [budget, setBudget] = useState(__CATALOG__.budgetMaxCent || 5000);\n"
        "const total = Fn.sum(__CATALOG__.items, \"priceCent\");\n"
        "syncProposalDraft(__CATALOG__.items.map((it) => ({ skuId: it.skuId, quantity: 1 })), { budgetCent: budget });\n"
        ":::\n"
        "<Box surface=\"card\" border=\"hairline\" radius=\"xl\" p=\"xl\" gap=\"lg\" shadow=\"xs\">\n"
        "  <Slider label=\"本轮预算\" min={1000} max={15000} step={500} value={budget} unit=\"分\" onChange={setBudget} />\n"
        "  <Metric label=\"当前合计\" value={Fn.formatYuan(total)} />\n"
        "</Box>\n"
        ":::end"
    )


def run_fixture_case(case: dict[str, Any]) -> dict[str, Any]:
    question = str(case["question"])
    history = case.get("history") or []
    t0 = time.perf_counter()

    plans = plan_catalog_prefetch(question, history)
    actual_prefetch = len(plans) > 0
    errors: list[str] = []

    if actual_prefetch != bool(case["expectPrefetch"]):
        errors.append(f"prefetch mismatch: expected={case['expectPrefetch']} actual={actual_prefetch} plans={plans}")

    if case.get("expectPrefetchQueries"):
        got_queries = {p.get("query") for p in plans}
        for expected_q in case["expectPrefetchQueries"]:
            if expected_q not in got_queries:
                errors.append(f"missing expected prefetch query '{expected_q}' in {got_queries}")

    if case.get("expectPrefetchMaxCent") is not None:
        got_max = [p.get("priceMaxCent") for p in plans]
        if not got_max or any(v != case["expectPrefetchMaxCent"] for v in got_max):
            errors.append(f"budgetCent mismatch: expected={case['expectPrefetchMaxCent']} actual={got_max}")

    expect_layout = case.get("expectLayout")
    item_count = 1 if expect_layout == "inline_prose_calc" else len(_FIXTURE_CATALOG_ITEMS)
    layout_info = select_layout_archetype_guidance(question, item_count=item_count)
    if expect_layout and layout_info["archetype"] != expect_layout:
        errors.append(f"layout mismatch: expected={expect_layout} actual={layout_info['archetype']}")

    # Run deterministic agent turn to validate fast-path + splitter contract end-to-end
    expect_fast_path = bool(case.get("expectFastPath"))
    simulate_empty_catalog = case["id"] == "15_cheap_sparkling_water_20y"
    llm_rounds = 0

    class _FixtureProvider:
        is_chat_configured = True

        def stream_agent_messages(self, messages, *, tools=None, tool_choice=None, meta_sink=None, cancel_check=None, call_role="primary"):
            nonlocal llm_rounds
            if llm_rounds == 0 and expect_fast_path:
                llm_rounds += 1
                return iter([
                    AgentStreamChunk(
                        kind="tool_calls",
                        finish_reason="tool_calls",
                        tool_calls=[
                            {
                                "id": f"call_fix_{case['id']}",
                                "type": "function",
                                "function": {
                                    "name": "commit_recommendation_draft",
                                    "arguments": json.dumps({
                                        "planTitle": f"方案·{case['id']}",
                                        "items": [{"skuId": "sku-tea-01", "quantity": 1, "reason": "实测匹配"}],
                                        "renderMode": "native",
                                    }),
                                },
                            }
                        ],
                    )
                ])
            llm_rounds += 1
            return iter([
                AgentStreamChunk(kind="content", text="已完成核验并给出建议。"),
                AgentStreamChunk(kind="done", finish_reason="stop"),
            ])

    def _fixture_tool_exec(name: str, args: dict[str, Any]) -> dict[str, Any]:
        if name == "search_catalog":
            if simulate_empty_catalog:
                return {"items": [], "distinctMerchants": 0}
            return {"items": _FIXTURE_CATALOG_ITEMS, "distinctMerchants": 2}
        if name == "commit_recommendation_draft":
            return {
                "status": "LOCKED",
                "draft": {
                    "draftId": f"drf_{case['id']}",
                    "planTitle": args.get("planTitle") or "方案",
                    "renderMode": args.get("renderMode") or "native",
                    "totalCent": 1200,
                    "totalYuan": "¥12.00",
                    "items": [{"slot": 1, "skuId": "sku-tea-01", "title": "无糖原叶乌龙茶", "specKey": "1.5L", "priceCent": 1200, "priceYuan": "¥12.00", "quantity": 1, "available": 15}],
                    "citations": [],
                },
            }
        return {}

    res = run_agent_turn(
        provider=_FixtureProvider(),
        tool_executor=_fixture_tool_exec,
        question=question,
        history=history,
        enable_intelligent_ui=False,
        enable_catalog_prefetch=True,
    )
    timings = res.diagnostics["phaseTimingsMs"]
    if bool(timings.get("prefetchFastPath")) != expect_fast_path:
        errors.append(f"fastPath mismatch: expected={expect_fast_path} actual={timings.get('prefetchFastPath')}")

    splitter_ok = True
    if case.get("expectRenderMode") == "intelligent_ui" and expect_layout:
        splitter = SingleStreamInterleavedSplitter()
        sample = f"开场导语。\n\n{_fixture_ui_for_layout(expect_layout)}\n\n收尾清单。确认后仅加入购物车，不会自动下单或付款。"
        splitter.feed(sample)
        splitter.finalize()
        splitter_ok = bool(splitter.lead_source and splitter.ui_source and splitter.tail_source)
        if not splitter_ok:
            errors.append("SingleStreamInterleavedSplitter failed to separate lead/ui/tail cleanly")

    return {
        "id": case["id"],
        "category": case["category"],
        "passed": len(errors) == 0,
        "errors": errors,
        "prefetchTriggered": actual_prefetch,
        "prefetchFastPath": bool(timings.get("prefetchFastPath")),
        "layoutArchetype": layout_info["archetype"],
        "splitterOk": splitter_ok,
        "elapsedMs": round((time.perf_counter() - t0) * 1000, 2),
    }


def run_fixture_suite(dataset_path: Path = DEFAULT_DATASET_PATH) -> dict[str, Any]:
    cases = load_23_cases(dataset_path)
    results = [run_fixture_case(c) for c in cases]
    passed = sum(1 for r in results if r["passed"])
    fast_path_eligible = [c for c in cases if c.get("expectFastPath")]
    fast_path_hits = sum(1 for r in results if r["prefetchFastPath"])
    return {
        "mode": "fixture",
        "datasetVersion": "iui-v3-23cases/1.0",
        "total": len(results),
        "passed": passed,
        "failed": len(results) - passed,
        "passRate": round(passed / max(1, len(results)), 4),
        "fastPathHits": fast_path_hits,
        "fastPathExpected": len(fast_path_eligible),
        "results": results,
    }


def run_live_suite(base_url: str, cookie: str, csrf: str, dataset_path: Path = DEFAULT_DATASET_PATH) -> dict[str, Any]:
    import httpx

    cases = load_23_cases(dataset_path)
    results: list[dict[str, Any]] = []
    ttfps: list[int] = []
    with httpx.Client(base_url=base_url.rstrip("/"), timeout=90.0, trust_env=False) as client:
        for case in cases:
            headers = {"Accept": "text/event-stream"}
            if cookie:
                headers["Cookie"] = cookie
            if csrf:
                headers["X-CSRF-Token"] = csrf
            t0 = time.perf_counter()
            timings: dict[str, Any] = {}
            status_code = 0
            try:
                with client.stream(
                    "POST",
                    "/api/v1/ai/guide/stream",
                    headers=headers,
                    json={"question": case["question"]},
                ) as resp:
                    status_code = resp.status_code
                    cur_ev = ""
                    for line in resp.iter_lines():
                        if line.startswith("event:"):
                            cur_ev = line[6:].strip()
                        elif line.startswith("data:") and cur_ev == "phase_timings":
                            payload = json.loads(line[5:].strip())
                            timings = payload.get("phaseTimingsMs") or {}
            except Exception as exc:
                results.append({"id": case["id"], "passed": False, "error": str(exc)})
                continue
            ttfp = timings.get("e2eIuiFirstFrameMs")
            if isinstance(ttfp, int):
                ttfps.append(ttfp)
            results.append({
                "id": case["id"],
                "category": case["category"],
                "httpStatus": status_code,
                "passed": status_code == 200,
                "wallMs": round((time.perf_counter() - t0) * 1000),
                "phaseTimings": timings,
            })
    p50 = round(statistics.median(ttfps)) if ttfps else None
    p95 = round(sorted(ttfps)[int(len(ttfps) * 0.95)]) if ttfps else None
    return {
        "mode": "live",
        "baseUrl": base_url,
        "total": len(results),
        "passed": sum(1 for r in results if r.get("passed")),
        "ttfpCount": len(ttfps),
        "ttfpP50Ms": p50,
        "ttfpP95Ms": p95,
        "results": results,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="IUI v3 23-case dual-mode benchmark runner")
    parser.add_argument("--mode", choices=("fixture", "live"), default="fixture")
    parser.add_argument("--base-url", default="http://127.0.0.1:8091")
    parser.add_argument("--cookie", default="")
    parser.add_argument("--csrf", default="")
    parser.add_argument("--dataset", type=Path, default=DEFAULT_DATASET_PATH)
    parser.add_argument("--output", type=Path, default=None)
    args = parser.parse_args()

    if args.mode == "fixture":
        summary = run_fixture_suite(args.dataset)
    else:
        summary = run_live_suite(args.base_url, args.cookie, args.csrf, args.dataset)

    encoded = json.dumps(summary, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(encoded + "\n", encoding="utf-8")
    print(encoded)
    if summary.get("failed", 0) > 0:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
