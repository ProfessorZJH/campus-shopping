"""Core benchmark orchestrator for Track A (real_business) and Track B (synthetic_scale)."""
from __future__ import annotations

from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
import time
from typing import Any

import psutil

from .backends import (
    ExactVectorBenchBackend,
    IndexParams,
    MilvusVectorBenchBackend,
)
from .datasets import load_real_business_dataset
from .metrics import aggregate_ir_metrics, compute_latency_summary
from .models import (
    DATA_ORIGIN_REAL,
    DATA_ORIGIN_SYNTHETIC,
    PROVENANCE_REAL,
    PROVENANCE_SYNTHETIC,
    CorpusMetadata,
    QueryItem,
    VectorCorpus,
)
from .ragas_eval import evaluate_ragas_for_backend
from .report import build_manifest, write_benchmark_artifacts
from .synthetic import check_memory_preflight, generate_synthetic_dataset


@dataclass(frozen=True)
class BenchmarkConfig:
    """Immutable run configuration for reproducible benchmark execution."""

    track: str = "real_business"  # real_business | synthetic_scale | both
    dataset: str = "campus-shopping-v2"
    split: str = "all"
    scope: str = "product"
    scales: tuple[int, ...] = (1000, 10000, 100000, 1000000)
    dim: int = 1024
    seed: int = 20261216
    backends: tuple[str, ...] = ("exact", "milvus_hnsw", "milvus_ivf")
    top_k_values: tuple[int, ...] = (5, 10, 20, 50)
    concurrencies: tuple[int, ...] = (1, 4, 8)
    warmup_queries: int = 20
    min_latency_samples: int = 200
    num_synthetic_queries: int = 200
    qps_duration_sec: float = 0.5
    max_memory_mb: float | None = None
    embedding_mode: str = "local"
    embedding_base_url: str = ""
    embedding_api_key: str = ""
    embedding_model: str = "local-char-ngram-v1"
    milvus_uri: str = ""
    milvus_token: str = ""
    index_params: IndexParams = field(default_factory=IndexParams)
    enable_ragas: bool = False
    ragas_llm_url: str = ""
    ragas_llm_key: str = ""
    ragas_llm_model: str = ""
    output_dir: Path | None = None
    run_id: str | None = None


def _process_snapshot() -> tuple[float, float, float]:
    proc = psutil.Process()
    mem = proc.memory_info()
    rss_mb = mem.rss / (1024 * 1024)
    peak_mb = getattr(mem, "peak_wset", mem.rss) / (1024 * 1024)
    cpu = proc.cpu_times()
    cpu_ms = (cpu.user + cpu.system) * 1000.0
    return rss_mb, max(rss_mb, peak_mb), cpu_ms


def _measure_queries_and_qps(
    backend: Any,
    queries: Sequence[QueryItem],
    *,
    max_k: int,
    warmup: int,
    min_samples: int,
    concurrencies: Sequence[int],
    qps_duration_sec: float,
) -> tuple[dict[str, list[str]], dict[str, Any], dict[str, Any], dict[str, Any]]:
    if not queries:
        return (
            {},
            {"retrievalOnly": compute_latency_summary([]), "endToEnd": compute_latency_summary([])},
            {},
            {"peakRssMb": round(_process_snapshot()[1], 2), "cpuTimeMs": 0.0, "avgCpuPercent": 0.0},
        )

    # 1. Accuracy pass (once per unique query)
    rankings_by_query: dict[str, list[str]] = {}
    for q in queries:
        hits = backend.search(q.vector, q.filter_spec, max_k)
        rankings_by_query[q.query_id] = [item_id for item_id, _ in hits]

    # 2. Warmup (excluded from latency samples)
    for wi in range(warmup):
        q = queries[wi % len(queries)]
        backend.search(q.vector, q.filter_spec, max_k)

    # 3. Single-query wall-clock latency distribution
    rss_before, peak_before, cpu_before = _process_snapshot()
    wall_t0 = time.perf_counter()

    retrieval_ms: list[float] = []
    e2e_ms: list[float] = []
    target_samples = max(len(queries), min_samples)
    for si in range(target_samples):
        q = queries[si % len(queries)]
        qt0 = time.perf_counter()
        backend.search(q.vector, q.filter_spec, max_k)
        dt_ms = (time.perf_counter() - qt0) * 1000.0
        retrieval_ms.append(dt_ms)
        e2e_ms.append(dt_ms + q.query_embed_ms)

    # 4. Concurrent QPS throughput benchmark
    throughput: dict[str, Any] = {}
    for conc in concurrencies:
        stop_at = time.perf_counter() + max(0.05, qps_duration_sec)
        c_workers = max(1, int(conc))

        def _worker(worker_id: int) -> tuple[int, int]:
            ok_cnt = 0
            err_cnt = 0
            idx = worker_id
            n_q = len(queries)
            while time.perf_counter() < stop_at:
                q = queries[idx % n_q]
                idx += c_workers
                try:
                    backend.search(q.vector, q.filter_spec, max_k)
                    ok_cnt += 1
                except Exception:  # noqa: BLE001
                    err_cnt += 1
            return ok_cnt, err_cnt

        qt_start = time.perf_counter()
        with ThreadPoolExecutor(max_workers=c_workers) as pool:
            worker_results = list(pool.map(_worker, range(c_workers)))
        elapsed_sec = max(1e-6, time.perf_counter() - qt_start)
        total_ok = sum(r[0] for r in worker_results)
        total_err = sum(r[1] for r in worker_results)
        total_req = total_ok + total_err
        throughput[str(conc)] = {
            "concurrency": c_workers,
            "successfulRequests": total_ok,
            "failedRequests": total_err,
            "errorRate": round(total_err / total_req, 6) if total_req else 0.0,
            "elapsedSec": round(elapsed_sec, 4),
            "qps": round(total_ok / elapsed_sec, 2),
        }

    wall_sec = max(1e-6, time.perf_counter() - wall_t0)
    rss_after, peak_after, cpu_after = _process_snapshot()
    cpu_delta_ms = max(0.0, cpu_after - cpu_before)
    logical_cores = max(1, psutil.cpu_count(logical=True) or 1)
    avg_cpu_pct = (cpu_delta_ms / (wall_sec * 1000.0)) * 100.0 / logical_cores

    resource_usage = {
        "rssBeforeMb": round(rss_before, 2),
        "rssAfterMb": round(rss_after, 2),
        "peakRssMb": round(max(peak_before, peak_after), 2),
        "cpuTimeMs": round(cpu_delta_ms, 2),
        "avgCpuPercent": round(avg_cpu_pct, 2),
        "milvusContainerStats": "NOT_CAPTURED",
    }
    latency_payload = {
        "retrievalOnly": compute_latency_summary(retrieval_ms),
        "endToEnd": compute_latency_summary(e2e_ms),
    }
    return rankings_by_query, latency_payload, throughput, resource_usage


def _make_backend(name: str, cfg: BenchmarkConfig) -> Any:
    if name == "exact":
        return ExactVectorBenchBackend()
    if name in ("milvus_hnsw", "milvus_ivf"):
        return MilvusVectorBenchBackend(
            name,
            milvus_uri=cfg.milvus_uri,
            milvus_token=cfg.milvus_token,
            index_params=cfg.index_params,
        )
    raise ValueError(f"Unsupported backend: {name}")


def _metadata_to_dict(meta: CorpusMetadata) -> dict[str, Any]:
    return {
        "dataOrigin": meta.data_origin,
        "dataProvenance": meta.data_provenance,
        "datasetName": meta.dataset_name,
        "datasetSha256": meta.dataset_sha256,
        "itemCount": meta.item_count,
        "dim": meta.dim,
        "embeddingModel": meta.embedding_model,
        "seed": meta.seed,
        "scope": meta.scope,
        "split": meta.split,
        "sourceManifest": meta.source_manifest,
    }


def _run_track_real_business(
    cfg: BenchmarkConfig,
    dataset_snapshots: list[dict[str, Any]],
    not_run_items: list[dict[str, Any]],
) -> dict[str, Any]:
    loaded = load_real_business_dataset(
        cfg.dataset,
        split=cfg.split,
        scope=cfg.scope,
        dim=cfg.dim,
        embedding_mode=cfg.embedding_mode,
        embedding_base_url=cfg.embedding_base_url,
        embedding_api_key=cfg.embedding_api_key,
        embedding_model=cfg.embedding_model,
    )
    corpus = loaded.corpus
    queries = loaded.queries
    dataset_snapshots.append(_metadata_to_dict(loaded.metadata))

    max_k = max(cfg.top_k_values)
    backend_results: dict[str, Any] = {}

    # Always compute Exact ground-truth rankings if any Milvus backend is run without exact requested.
    exact_rankings: dict[str, list[str]] | None = None
    if "exact" not in cfg.backends and queries:
        ref_exact = ExactVectorBenchBackend()
        ref_exact.build(corpus)
        exact_rankings = {
            q.query_id: [item_id for item_id, _ in ref_exact.search(q.vector, q.filter_spec, max_k)]
            for q in queries
        }

    # Ensure exact runs first if requested so exact_rankings is available for ANN Recall@K.
    ordered_backends = sorted(cfg.backends, key=lambda b: (0 if b == "exact" else 1, b))
    for bname in ordered_backends:
        backend = _make_backend(bname, cfg)
        if bname != "exact":
            ok, reason = backend.check_available()
            if not ok:
                not_run_items.append(
                    {"track": DATA_ORIGIN_REAL, "backend": bname, "reason": reason}
                )
                backend_results[bname] = {
                    "backend": bname,
                    "indexType": backend.index_type,
                    "status": "NOT_RUN",
                    "reason": reason,
                    "dataOrigin": DATA_ORIGIN_REAL,
                    "dataProvenance": PROVENANCE_REAL,
                }
                continue

        try:
            build_ms = backend.build(corpus)
            rankings, latency_payload, throughput, resource_usage = _measure_queries_and_qps(
                backend,
                queries,
                max_k=max_k,
                warmup=cfg.warmup_queries,
                min_samples=cfg.min_latency_samples,
                concurrencies=cfg.concurrencies,
                qps_duration_sec=cfg.qps_duration_sec,
            )
            if bname == "exact":
                exact_rankings = rankings

            ir_metrics = aggregate_ir_metrics(
                rankings,
                queries,
                cfg.top_k_values,
                exact_rankings_by_query=exact_rankings,
                include_gold_ir=True,
            )
            update_vis = backend.measure_update_visibility(corpus.dim)
            if bname == "exact":
                recovery_ms = (
                    backend.measure_startup_recovery(corpus, queries[0], max_k)
                    if queries
                    else None
                )
            else:
                recovery_ms = (
                    backend.measure_startup_recovery(queries[0], max_k)
                    if queries
                    else None
                )
            ragas_res = evaluate_ragas_for_backend(
                corpus=corpus,
                queries=queries,
                rankings_by_query=rankings,
                enable_ragas=cfg.enable_ragas,
                llm_base_url=cfg.ragas_llm_url,
                llm_api_key=cfg.ragas_llm_key,
                llm_model=cfg.ragas_llm_model,
            )
            if ragas_res.status == "NOT_RUN":
                not_run_items.append(
                    {"track": DATA_ORIGIN_REAL, "backend": bname, "component": "ragas", "reason": ragas_res.reason}
                )

            backend_results[bname] = {
                "backend": bname,
                "indexType": backend.index_type,
                "status": "SCORED",
                "dataOrigin": DATA_ORIGIN_REAL,
                "dataProvenance": PROVENANCE_REAL,
                "indexBuildTimeMs": round(build_ms, 3),
                "indexBuildTimeSec": round(build_ms / 1000.0, 4),
                "irMetrics": ir_metrics,
                "latency": latency_payload,
                "throughputByConcurrency": throughput,
                "resourceUsage": resource_usage,
                "updateVisibilityLatencyMs": update_vis,
                "startupRecoveryTimeMs": round(recovery_ms, 3) if recovery_ms is not None else None,
                "startupRecoveryTimeSec": round(recovery_ms / 1000.0, 4) if recovery_ms is not None else None,
                "ragas": ragas_res.to_dict(),
            }
        finally:
            backend.cleanup()

    return {
        "dataOrigin": DATA_ORIGIN_REAL,
        "dataProvenance": PROVENANCE_REAL,
        "dataset": _metadata_to_dict(loaded.metadata),
        "queryCount": len(queries),
        "backends": backend_results,
    }


def _run_track_synthetic_scale(
    cfg: BenchmarkConfig,
    dataset_snapshots: list[dict[str, Any]],
    skipped_items: list[dict[str, Any]],
    not_run_items: list[dict[str, Any]],
) -> dict[str, Any]:
    max_k = max(cfg.top_k_values)
    scales_out: dict[str, Any] = {}
    ordered_backends = sorted(cfg.backends, key=lambda b: (0 if b == "exact" else 1, b))

    for scale in cfg.scales:
        scale_key = str(scale)
        preflight = check_memory_preflight(
            scale,
            cfg.dim,
            max_memory_mb=cfg.max_memory_mb,
        )
        if not preflight.passed:
            skipped_items.append(
                {
                    "track": DATA_ORIGIN_SYNTHETIC,
                    "scale": scale,
                    "dim": cfg.dim,
                    "status": "SKIPPED_INSUFFICIENT_MEMORY",
                    "reason": preflight.reason,
                    "estimatedRequiredMb": preflight.estimated_required_mb,
                    "effectiveAvailableMb": preflight.effective_available_mb,
                    "osAvailableMb": preflight.os_available_mb,
                }
            )
            scales_out[scale_key] = {
                "scale": scale,
                "dim": cfg.dim,
                "status": "SKIPPED_INSUFFICIENT_MEMORY",
                "reason": preflight.reason,
                "estimatedRequiredMb": preflight.estimated_required_mb,
                "effectiveAvailableMb": preflight.effective_available_mb,
                "osAvailableMb": preflight.os_available_mb,
                "dataOrigin": DATA_ORIGIN_SYNTHETIC,
                "dataProvenance": PROVENANCE_SYNTHETIC,
                "tiers": {},
            }
            continue

        corpus, queries_by_tier, meta = generate_synthetic_dataset(
            scale,
            dim=cfg.dim,
            seed=cfg.seed,
            num_queries=cfg.num_synthetic_queries,
        )
        dataset_snapshots.append(_metadata_to_dict(meta))

        built_backends: dict[str, Any] = {}
        build_times_ms: dict[str, float] = {}
        backend_not_run: dict[str, str] = {}

        try:
            # Build each requested backend once for this scale
            for bname in ordered_backends:
                backend = _make_backend(bname, cfg)
                if bname != "exact":
                    ok, reason = backend.check_available()
                    if not ok:
                        backend_not_run[bname] = reason or "MILVUS_UNAVAILABLE"
                        not_run_items.append(
                            {"track": DATA_ORIGIN_SYNTHETIC, "scale": scale, "backend": bname, "reason": backend_not_run[bname]}
                        )
                        continue
                build_times_ms[bname] = backend.build(corpus)
                built_backends[bname] = backend

            # Ensure exact reference exists for ANN Recall@K even if exact wasn't requested
            ref_exact_backend = built_backends.get("exact")
            if ref_exact_backend is None and any(b in built_backends for b in ("milvus_hnsw", "milvus_ivf")):
                ref_exact_backend = ExactVectorBenchBackend()
                ref_exact_backend.build(corpus)

            tiers_out: dict[str, Any] = {}
            lifecycle_cache: dict[str, tuple[dict[str, Any], float | None]] = {}

            for tier_name, tier_queries in queries_by_tier.items():
                tier_backends_out: dict[str, Any] = {}
                exact_rankings: dict[str, list[str]] | None = None
                if ref_exact_backend is not None and "exact" not in built_backends:
                    exact_rankings = {
                        q.query_id: [item_id for item_id, _ in ref_exact_backend.search(q.vector, q.filter_spec, max_k)]
                        for q in tier_queries
                    }

                for bname in ordered_backends:
                    if bname in backend_not_run:
                        tier_backends_out[bname] = {
                            "backend": bname,
                            "indexType": "MILVUS_HNSW" if bname == "milvus_hnsw" else "MILVUS_IVF_FLAT",
                            "status": "NOT_RUN",
                            "reason": backend_not_run[bname],
                            "dataOrigin": DATA_ORIGIN_SYNTHETIC,
                            "dataProvenance": PROVENANCE_SYNTHETIC,
                        }
                        continue

                    backend = built_backends[bname]
                    rankings, latency_payload, throughput, resource_usage = _measure_queries_and_qps(
                        backend,
                        tier_queries,
                        max_k=max_k,
                        warmup=cfg.warmup_queries,
                        min_samples=cfg.min_latency_samples,
                        concurrencies=cfg.concurrencies,
                        qps_duration_sec=cfg.qps_duration_sec,
                    )
                    if bname == "exact":
                        exact_rankings = rankings

                    ir_metrics = aggregate_ir_metrics(
                        rankings,
                        tier_queries,
                        cfg.top_k_values,
                        exact_rankings_by_query=exact_rankings,
                        include_gold_ir=False,
                    )

                    if bname not in lifecycle_cache:
                        update_vis = backend.measure_update_visibility(corpus.dim)
                        if bname == "exact":
                            recovery_ms = (
                                backend.measure_startup_recovery(corpus, tier_queries[0], max_k)
                                if tier_queries
                                else None
                            )
                        else:
                            recovery_ms = (
                                backend.measure_startup_recovery(tier_queries[0], max_k)
                                if tier_queries
                                else None
                            )
                        lifecycle_cache[bname] = (update_vis, recovery_ms)
                    else:
                        update_vis, recovery_ms = lifecycle_cache[bname]

                    b_ms = build_times_ms[bname]
                    tier_backends_out[bname] = {
                        "backend": bname,
                        "indexType": backend.index_type,
                        "status": "SCORED",
                        "dataOrigin": DATA_ORIGIN_SYNTHETIC,
                        "dataProvenance": PROVENANCE_SYNTHETIC,
                        "indexBuildTimeMs": round(b_ms, 3),
                        "indexBuildTimeSec": round(b_ms / 1000.0, 4),
                        "irMetrics": ir_metrics,
                        "latency": latency_payload,
                        "throughputByConcurrency": throughput,
                        "resourceUsage": resource_usage,
                        "updateVisibilityLatencyMs": update_vis,
                        "startupRecoveryTimeMs": round(recovery_ms, 3) if recovery_ms is not None else None,
                        "startupRecoveryTimeSec": round(recovery_ms / 1000.0, 4) if recovery_ms is not None else None,
                        "ragas": {
                            "status": "NOT_RUN",
                            "reason": "NOT_APPLICABLE_SYNTHETIC_TRACK",
                            "context_relevancy": None,
                            "faithfulness": None,
                            "answer_relevancy": None,
                        },
                    }
                tiers_out[tier_name] = {
                    "selectivityLabel": tier_name,
                    "queryCount": len(tier_queries),
                    "backends": tier_backends_out,
                }

            scales_out[scale_key] = {
                "scale": scale,
                "dim": cfg.dim,
                "status": "SCORED",
                "dataset": _metadata_to_dict(meta),
                "dataOrigin": DATA_ORIGIN_SYNTHETIC,
                "dataProvenance": PROVENANCE_SYNTHETIC,
                "tiers": tiers_out,
            }
        finally:
            for backend in built_backends.values():
                backend.cleanup()

    return {
        "dataOrigin": DATA_ORIGIN_SYNTHETIC,
        "dataProvenance": PROVENANCE_SYNTHETIC,
        "scales": scales_out,
    }


def run_benchmark(cfg: BenchmarkConfig) -> dict[str, Any]:
    """Execute requested benchmark track(s) and persist manifest/results/report artifacts."""
    if cfg.track not in ("real_business", "synthetic_scale", "both"):
        raise ValueError(f"Unsupported track: {cfg.track}")

    run_id = cfg.run_id or datetime.now(timezone.utc).strftime("vb-%Y%m%d-%H%M%S")
    output_dir = cfg.output_dir or (
        Path(__file__).resolve().parents[2] / "var" / "evaluation" / "vector-bench" / run_id
    )

    tracks_executed: list[str] = []
    data_origins: list[str] = []
    data_provenances: list[str] = []
    dataset_snapshots: list[dict[str, Any]] = []
    skipped_items: list[dict[str, Any]] = []
    not_run_items: list[dict[str, Any]] = []
    tracks_payload: dict[str, Any] = {}

    if cfg.track in ("real_business", "both"):
        tracks_executed.append(DATA_ORIGIN_REAL)
        data_origins.append(DATA_ORIGIN_REAL)
        data_provenances.append(PROVENANCE_REAL)
        tracks_payload[DATA_ORIGIN_REAL] = _run_track_real_business(
            cfg, dataset_snapshots, not_run_items
        )

    if cfg.track in ("synthetic_scale", "both"):
        tracks_executed.append(DATA_ORIGIN_SYNTHETIC)
        data_origins.append(DATA_ORIGIN_SYNTHETIC)
        data_provenances.append(PROVENANCE_SYNTHETIC)
        tracks_payload[DATA_ORIGIN_SYNTHETIC] = _run_track_synthetic_scale(
            cfg, dataset_snapshots, skipped_items, not_run_items
        )

    manifest = build_manifest(
        run_id=run_id,
        tracks_executed=tracks_executed,
        data_origins=data_origins,
        data_provenances=data_provenances,
        seed=cfg.seed,
        scales=list(cfg.scales),
        dim=cfg.dim,
        top_k_values=list(cfg.top_k_values),
        concurrencies=list(cfg.concurrencies),
        backends_requested=list(cfg.backends),
        index_params={
            "hnswM": cfg.index_params.hnsw_m,
            "hnswEfConstruction": cfg.index_params.hnsw_ef_construction,
            "hnswEfSearch": cfg.index_params.hnsw_ef_search,
            "ivfNlist": cfg.index_params.ivf_nlist,
            "ivfNprobe": cfg.index_params.ivf_nprobe,
        },
        dataset_snapshots=dataset_snapshots,
        skipped_items=skipped_items,
        not_run_items=not_run_items,
    )
    results = {
        "schemaVersion": 1,
        "runId": run_id,
        "dataOrigin": manifest["dataOrigin"],
        "dataProvenance": manifest["dataProvenance"],
        "tracks": tracks_payload,
    }
    artifacts = write_benchmark_artifacts(output_dir, manifest, results)
    return {
        "runId": run_id,
        "outputDir": str(output_dir),
        "manifest": manifest,
        "results": results,
        "artifacts": {k: str(v) for k, v in artifacts.items()},
    }
