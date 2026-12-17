"""Unit and smoke tests for Wave 2 Lane C Exact vs Milvus benchmark suite."""
from __future__ import annotations

import json
import math
from pathlib import Path
import sys

import numpy as np
import pytest

AI_SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(AI_SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_ROOT))

from evaluation.vector_bench.backends import ExactVectorBenchBackend, IndexParams, MilvusVectorBenchBackend
from evaluation.vector_bench.cli import main as bench_cli_main
from evaluation.vector_bench.metrics import (
    compute_ann_recall_at_k,
    compute_latency_summary,
    compute_mrr,
    compute_ndcg_at_k,
    compute_recall_at_k,
    nearest_rank_percentile,
)
from evaluation.vector_bench.models import (
    DATA_ORIGIN_REAL,
    DATA_ORIGIN_SYNTHETIC,
    PROVENANCE_REAL,
    PROVENANCE_SYNTHETIC,
    FilterSpec,
    local_char_ngram_embed,
)
from evaluation.vector_bench.ragas_eval import evaluate_ragas_for_backend
from evaluation.vector_bench.runner import BenchmarkConfig, run_benchmark
from evaluation.vector_bench.synthetic import check_memory_preflight, estimate_required_ram_bytes, generate_synthetic_dataset


def test_ir_and_ann_metrics_precision() -> None:
    grades = {"d1": 2, "d2": 1, "d3": 0}
    ranking = ["d4", "d2", "d1", "d5"]

    # Recall@2: only d2 is in top-2 out of {d1, d2} -> 0.5
    assert compute_recall_at_k(ranking, grades, 2) == pytest.approx(0.5)
    # Recall@3: d2 and d1 both hit -> 1.0
    assert compute_recall_at_k(ranking, grades, 3) == pytest.approx(1.0)
    # Empty gold -> None (N/A)
    assert compute_recall_at_k(ranking, {"d1": 0}, 5) is None

    # MRR: first relevant item is d2 at rank 2 -> 0.5
    assert compute_mrr(ranking, grades) == pytest.approx(0.5)
    assert compute_mrr(["x1", "x2"], grades) == pytest.approx(0.0)
    assert compute_mrr(ranking, {}) is None

    # NDCG@3: gains=[0, 1, 2] at ranks 1,2,3 -> dcg = (2^1-1)/log2(3) + (2^2-1)/log2(4)
    expected_dcg = (1.0 / math.log2(3)) + (3.0 / math.log2(4))
    # ideal top-3: [2, 1] -> idcg = 3/log2(2) + 1/log2(3)
    expected_idcg = (3.0 / math.log2(2)) + (1.0 / math.log2(3))
    assert compute_ndcg_at_k(ranking, grades, 3) == pytest.approx(expected_dcg / expected_idcg)

    # ANN Recall@K strictly against Exact ground truth
    exact_top = ["p1", "p2", "p3", "p4"]
    milvus_top = ["p2", "p9", "p1", "p4"]
    assert compute_ann_recall_at_k(milvus_top, exact_top, 4) == pytest.approx(0.75)
    assert compute_ann_recall_at_k(exact_top, exact_top, 4) == pytest.approx(1.0)


def test_nearest_rank_latency_percentiles() -> None:
    samples = [float(i) for i in range(1, 101)]  # 1.0 .. 100.0
    assert nearest_rank_percentile(samples, 0.50) == pytest.approx(50.0)
    assert nearest_rank_percentile(samples, 0.95) == pytest.approx(95.0)
    assert nearest_rank_percentile(samples, 0.99) == pytest.approx(99.0)
    assert nearest_rank_percentile([], 0.50) is None

    summary = compute_latency_summary(samples)
    assert summary["status"] == "SCORED"
    assert summary["count"] == 100
    assert summary["p50Ms"] == pytest.approx(50.0)
    assert summary["p95Ms"] == pytest.approx(95.0)
    assert summary["p99Ms"] == pytest.approx(99.0)


def test_ram_preflight_gate_triggers_skipped_insufficient_memory(tmp_path: Path) -> None:
    req = estimate_required_ram_bytes(1_000_000, 1024)
    assert req == int(math.ceil(1.8 * 1_000_000 * 1024 * 4))

    preflight = check_memory_preflight(1_000_000, 1024, max_memory_mb=256.0)
    assert preflight.passed is False
    assert preflight.reason is not None
    assert "SKIPPED_INSUFFICIENT_MEMORY" in preflight.reason

    out_dir = tmp_path / "ram-skip-run"
    cfg = BenchmarkConfig(
        track="synthetic_scale",
        scales=(1_000_000,),
        dim=1024,
        backends=("exact",),
        max_memory_mb=128.0,
        min_latency_samples=10,
        warmup_queries=2,
        concurrencies=(1,),
        qps_duration_sec=0.05,
        output_dir=out_dir,
        run_id="test-ram-skip",
    )
    outcome = run_benchmark(cfg)
    scale_res = outcome["results"]["tracks"]["synthetic_scale"]["scales"]["1000000"]
    assert scale_res["status"] == "SKIPPED_INSUFFICIENT_MEMORY"
    assert scale_res["dataOrigin"] == DATA_ORIGIN_SYNTHETIC
    assert scale_res["dataProvenance"] == PROVENANCE_SYNTHETIC
    assert len(outcome["manifest"]["skippedItems"]) == 1
    assert outcome["manifest"]["skippedItems"][0]["status"] == "SKIPPED_INSUFFICIENT_MEMORY"


def test_milvus_and_ragas_honest_not_run_when_unconfigured(tmp_path: Path) -> None:
    milvus_hnsw = MilvusVectorBenchBackend("milvus_hnsw", milvus_uri="")
    ok, reason = milvus_hnsw.check_available()
    assert ok is False
    assert reason == "MILVUS_URI_NOT_CONFIGURED"

    out_dir = tmp_path / "real-not-run"
    cfg = BenchmarkConfig(
        track="real_business",
        dataset="campus-shopping-v1",
        split="smoke",
        dim=128,
        backends=("exact", "milvus_hnsw", "milvus_ivf"),
        top_k_values=(5, 10),
        concurrencies=(1,),
        warmup_queries=2,
        min_latency_samples=20,
        qps_duration_sec=0.05,
        enable_ragas=False,
        output_dir=out_dir,
        run_id="test-real-not-run",
    )
    outcome = run_benchmark(cfg)
    track_res = outcome["results"]["tracks"]["real_business"]
    assert track_res["dataOrigin"] == DATA_ORIGIN_REAL
    assert track_res["dataProvenance"] == PROVENANCE_REAL
    assert track_res["backends"]["exact"]["status"] == "SCORED"
    assert track_res["backends"]["exact"]["ragas"]["status"] == "NOT_RUN"
    assert track_res["backends"]["milvus_hnsw"]["status"] == "NOT_RUN"
    assert track_res["backends"]["milvus_hnsw"]["reason"] == "MILVUS_URI_NOT_CONFIGURED"
    assert track_res["backends"]["milvus_ivf"]["status"] == "NOT_RUN"


def test_ragas_never_egresses_non_public_corpus() -> None:
    corpus, queries_by_tier, _ = generate_synthetic_dataset(50, dim=64, seed=42, num_queries=5)
    corpus.external_allowed[:] = False
    corpus.texts = ["internal secret text"] * len(corpus)
    queries = queries_by_tier["unfiltered"]
    rankings = {q.query_id: [corpus.ids[0]] for q in queries}

    res = evaluate_ragas_for_backend(
        corpus=corpus,
        queries=queries,
        rankings_by_query=rankings,
        enable_ragas=True,
        llm_base_url="http://127.0.0.1:9999/v1",
        llm_api_key="dummy-key",
        llm_model="gpt-judge",
    )
    assert res.status == "NOT_RUN"
    assert res.reason == "NO_ELIGIBLE_PUBLIC_CONTEXT_SAMPLES"
    assert res.faithfulness is None


def test_dual_track_isolation_and_exported_jsonl_loader(tmp_path: Path) -> None:
    jsonl_file = tmp_path / "real_export.jsonl"
    records = [
        {
            "recordType": "product",
            "productId": "p1",
            "merchantId": "m1",
            "categoryCode": "drink",
            "title": "无糖乌龙茶 500ml",
            "description": "冰镇无糖茶饮",
            "isActive": True,
            "minPriceCent": 450,
            "attributes": {"sugar": "0糖"},
        },
        {
            "recordType": "product",
            "productId": "p2",
            "merchantId": "m1",
            "categoryCode": "stationery",
            "title": "0.38mm黑色中性笔",
            "description": "速干按动中性笔",
            "isActive": True,
            "minPriceCent": 1200,
            "attributes": {"color": "黑色"},
        },
        {
            "recordType": "query",
            "queryId": "q1",
            "query": "想买无糖乌龙茶",
            "grades": {"p1": 2},
            "filters": {"categoryCodes": ["drink"], "attributes": {"sugar": "0糖"}},
        },
    ]
    jsonl_file.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in records) + "\n", encoding="utf-8")

    out_dir = tmp_path / "both-tracks"
    cfg = BenchmarkConfig(
        track="both",
        dataset=str(jsonl_file),
        scales=(100,),
        dim=64,
        backends=("exact",),
        top_k_values=(1, 5),
        concurrencies=(1,),
        warmup_queries=1,
        min_latency_samples=5,
        num_synthetic_queries=5,
        qps_duration_sec=0.05,
        output_dir=out_dir,
        run_id="test-both",
    )
    outcome = run_benchmark(cfg)
    assert outcome["manifest"]["dataOrigin"] == "mixed"
    assert outcome["manifest"]["dataOrigins"] == [DATA_ORIGIN_REAL, DATA_ORIGIN_SYNTHETIC]
    real_exact = outcome["results"]["tracks"]["real_business"]["backends"]["exact"]
    assert real_exact["irMetrics"]["recallAtK"]["1"]["value"] == pytest.approx(1.0)
    assert real_exact["dataOrigin"] == DATA_ORIGIN_REAL

    syn_exact = outcome["results"]["tracks"]["synthetic_scale"]["scales"]["100"]["tiers"]["unfiltered"]["backends"]["exact"]
    assert syn_exact["dataOrigin"] == DATA_ORIGIN_SYNTHETIC
    assert syn_exact["irMetrics"]["annRecallAtK"]["5"]["value"] == pytest.approx(1.0)

    report_md = Path(outcome["artifacts"]["report"]).read_text(encoding="utf-8")
    assert "Track A：真实业务数据集轨道" in report_md
    assert "Track B：合成规模压测轨道" in report_md


def test_exact_1000_scale_end_to_end_smoke_and_manifest_integrity(tmp_path: Path) -> None:
    out_dir = tmp_path / "smoke-1k"
    exit_code = bench_cli_main(
        [
            "--track",
            "synthetic_scale",
            "--scales",
            "1000",
            "--dim",
            "128",
            "--seed",
            "20261216",
            "--backends",
            "exact",
            "--top-k",
            "5,10,20",
            "--concurrency",
            "1,2",
            "--warmup",
            "5",
            "--min-queries",
            "30",
            "--qps-duration-sec",
            "0.1",
            "--output-dir",
            str(out_dir),
            "--run-id",
            "smoke-1k-test",
        ]
    )
    assert exit_code == 0

    for fname in ("manifest.json", "results.json", "metrics.json", "summary.md", "report.md"):
        assert (out_dir / fname).is_file(), f"Missing artifact: {fname}"

    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    results = json.loads((out_dir / "results.json").read_text(encoding="utf-8"))

    assert manifest["dataOrigin"] == DATA_ORIGIN_SYNTHETIC
    assert manifest["dataProvenance"] == PROVENANCE_SYNTHETIC
    assert manifest["seed"] == 20261216
    assert manifest["scales"] == [1000]
    assert manifest["dim"] == 128
    assert isinstance(manifest["gitCommit"], str) and len(manifest["gitCommit"]) > 0
    assert manifest["hardware"]["totalRamMb"] > 0
    assert len(manifest["datasets"]) == 1
    assert len(manifest["datasets"][0]["datasetSha256"]) == 64

    scale_entry = results["tracks"]["synthetic_scale"]["scales"]["1000"]
    assert scale_entry["status"] == "SCORED"
    for tier in ("unfiltered", "medium_selectivity", "high_selectivity"):
        tier_exact = scale_entry["tiers"][tier]["backends"]["exact"]
        assert tier_exact["status"] == "SCORED"
        assert tier_exact["irMetrics"]["annRecallAtK"]["10"]["value"] == pytest.approx(1.0)
        assert tier_exact["latency"]["retrievalOnly"]["p50Ms"] >= 0.0
        assert tier_exact["latency"]["retrievalOnly"]["p95Ms"] >= tier_exact["latency"]["retrievalOnly"]["p50Ms"]
        assert tier_exact["latency"]["retrievalOnly"]["p99Ms"] >= tier_exact["latency"]["retrievalOnly"]["p95Ms"]
        assert tier_exact["throughputByConcurrency"]["1"]["qps"] > 0.0
        assert tier_exact["throughputByConcurrency"]["2"]["qps"] > 0.0
        assert tier_exact["resourceUsage"]["peakRssMb"] > 0.0
        assert tier_exact["indexBuildTimeMs"] >= 0.0
        assert tier_exact["updateVisibilityLatencyMs"]["status"] == "SCORED"
        assert tier_exact["startupRecoveryTimeMs"] >= 0.0


def test_exact_backend_deterministic_tie_breaking_and_l2_normalization() -> None:
    vecs = local_char_ngram_embed(["冰红茶 500ml", "冰红茶 500ml", "中性笔"], 64)
    norms = np.linalg.norm(vecs, axis=1)
    assert np.allclose(norms, 1.0, atol=1e-5)

    corpus, _, _ = generate_synthetic_dataset(20, dim=64, seed=7, num_queries=2)
    # Force identical vectors for items 0 and 1 to test deterministic lexicographical tie-break
    corpus.vectors[1] = corpus.vectors[0].copy()
    corpus.is_active[0] = True
    corpus.is_active[1] = True
    backend = ExactVectorBenchBackend()
    backend.build(corpus)
    hits = backend.search(corpus.vectors[0], FilterSpec(only_active=True), top_k=2)
    assert [h[0] for h in hits] == sorted([corpus.ids[0], corpus.ids[1]])


def test_vector_bench_works_without_psutil(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from evaluation.vector_bench import _sysinfo

    monkeypatch.setattr(_sysinfo, "psutil", None)
    total_b, avail_b = _sysinfo.virtual_memory_bytes()
    assert total_b > 0
    assert avail_b >= 0
    logical, _ = _sysinfo.cpu_counts()
    assert logical is not None and logical >= 1
    rss_mb, peak_mb, cpu_ms = _sysinfo.process_snapshot()
    assert rss_mb > 0.0
    assert peak_mb >= rss_mb
    assert cpu_ms >= 0.0

    out_dir = tmp_path / "no-psutil-smoke"
    cfg = BenchmarkConfig(
        track="synthetic_scale",
        scales=(100,),
        dim=32,
        backends=("exact",),
        top_k_values=(5,),
        concurrencies=(1,),
        warmup_queries=1,
        min_latency_samples=5,
        num_synthetic_queries=5,
        qps_duration_sec=0.05,
        output_dir=out_dir,
        run_id="test-no-psutil",
    )
    outcome = run_benchmark(cfg)
    assert outcome["manifest"]["hardware"]["totalRamMb"] > 0
    tier_exact = outcome["results"]["tracks"]["synthetic_scale"]["scales"]["100"]["tiers"]["unfiltered"]["backends"]["exact"]
    assert tier_exact["resourceUsage"]["peakRssMb"] > 0.0
