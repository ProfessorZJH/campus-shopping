"""CLI entrypoint for `python -m evaluation.vector_bench`."""
from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
import os
from pathlib import Path

from .backends import IndexParams
from .runner import BenchmarkConfig, run_benchmark


def _parse_int_csv(raw: str) -> tuple[int, ...]:
    vals = [int(part.strip()) for part in raw.split(",") if part.strip()]
    if not vals:
        raise ValueError("Expected non-empty comma-separated integers")
    return tuple(vals)


def _parse_str_csv(raw: str) -> tuple[str, ...]:
    vals = [part.strip() for part in raw.split(",") if part.strip()]
    if not vals:
        raise ValueError("Expected non-empty comma-separated strings")
    return tuple(vals)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m evaluation.vector_bench",
        description="Exact vs Milvus 可复现双轨道对照实验基准套件",
    )
    parser.add_argument(
        "--track",
        choices=("real_business", "synthetic_scale", "both"),
        default="real_business",
        help="实验轨道：real_business（真实业务）| synthetic_scale（合成压测）| both",
    )
    parser.add_argument(
        "--dataset",
        default="campus-shopping-v2",
        help="Track A 数据集名（campus-shopping-v1 / campus-shopping-v2）或导出的 JSONL 文件路径",
    )
    parser.add_argument("--split", default="all", help="Track A 数据切分（smoke/dev/test/all）")
    parser.add_argument("--scope", choices=("product", "knowledge"), default="product", help="Track A 检索域")
    parser.add_argument(
        "--scales",
        default="1000,10000,100000,1000000",
        help="Track B 向量规模梯度（逗号分隔），例如 1000,10000,100000,1000000",
    )
    parser.add_argument("--dim", type=int, default=1024, help="向量维度（如 256 / 768 / 1024）")
    parser.add_argument("--seed", type=int, default=20261216, help="确定性随机种子")
    parser.add_argument(
        "--backends",
        default="exact,milvus_hnsw,milvus_ivf",
        help="待测后端列表：exact,milvus_hnsw,milvus_ivf",
    )
    parser.add_argument("--top-k", default="5,10,20,50", help="Top-K 评估列表，例如 5,10,20,50")
    parser.add_argument("--concurrency", default="1,4,8", help="QPS 并发梯度列表，例如 1,4,8")
    parser.add_argument("--warmup", type=int, default=20, help="预热查询次数（不计入延迟统计）")
    parser.add_argument("--min-queries", type=int, default=200, help="延迟分位最小样本量（以及合成轨道查询数）")
    parser.add_argument("--qps-duration-sec", type=float, default=0.5, help="每并发档位 QPS 压测持续秒数")
    parser.add_argument("--max-memory-mb", type=float, default=None, help="覆盖 RAM 前置门禁阈值（MB）")

    # Embedding options
    parser.add_argument("--embedding-mode", choices=("local", "openai"), default="local")
    parser.add_argument("--embedding-base-url", default="")
    parser.add_argument("--embedding-api-key", default="")
    parser.add_argument("--embedding-model", default="local-char-ngram-v1")

    # Real Milvus options (never mocked when omitted)
    parser.add_argument("--milvus-uri", default="", help="真实 Milvus URI（留空则 Milvus 后端诚实标 NOT_RUN）")
    parser.add_argument("--milvus-token", default="")
    parser.add_argument("--hnsw-m", type=int, default=16)
    parser.add_argument("--hnsw-ef-construction", type=int, default=200)
    parser.add_argument("--hnsw-ef-search", type=int, default=64)
    parser.add_argument("--ivf-nlist", type=int, default=1024)
    parser.add_argument("--ivf-nprobe", type=int, default=16)

    # Optional RAGAS judge options (never fabricated when omitted)
    parser.add_argument("--enable-ragas", action="store_true")
    parser.add_argument("--ragas-llm-url", default="")
    parser.add_argument("--ragas-llm-key", default="")
    parser.add_argument("--ragas-llm-model", default="")

    parser.add_argument("--output-dir", default=None, help="输出目录（默认 var/evaluation/vector-bench/<run-id>）")
    parser.add_argument("--run-id", default=None, help="运行 ID")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    cfg = BenchmarkConfig(
        track=args.track,
        dataset=args.dataset,
        split=args.split,
        scope=args.scope,
        scales=_parse_int_csv(args.scales),
        dim=args.dim,
        seed=args.seed,
        backends=_parse_str_csv(args.backends),
        top_k_values=_parse_int_csv(args.top_k),
        concurrencies=_parse_int_csv(args.concurrency),
        warmup_queries=args.warmup,
        min_latency_samples=args.min_queries,
        num_synthetic_queries=max(1, args.min_queries),
        qps_duration_sec=args.qps_duration_sec,
        max_memory_mb=args.max_memory_mb,
        embedding_mode=args.embedding_mode,
        embedding_base_url=args.embedding_base_url or os.environ.get("EMBEDDING_BASE_URL", ""),
        embedding_api_key=args.embedding_api_key or os.environ.get("EMBEDDING_API_KEY", ""),
        embedding_model=args.embedding_model,
        milvus_uri=args.milvus_uri,
        milvus_token=args.milvus_token or os.environ.get("MILVUS_TOKEN", ""),
        index_params=IndexParams(
            hnsw_m=args.hnsw_m,
            hnsw_ef_construction=args.hnsw_ef_construction,
            hnsw_ef_search=args.hnsw_ef_search,
            ivf_nlist=args.ivf_nlist,
            ivf_nprobe=args.ivf_nprobe,
        ),
        enable_ragas=args.enable_ragas,
        ragas_llm_url=args.ragas_llm_url or os.environ.get("LLM_BASE_URL", ""),
        ragas_llm_key=args.ragas_llm_key or os.environ.get("LLM_API_KEY", ""),
        ragas_llm_model=args.ragas_llm_model or os.environ.get("LLM_MODEL", ""),
        output_dir=Path(args.output_dir) if args.output_dir else None,
        run_id=args.run_id,
    )

    outcome = run_benchmark(cfg)
    print(
        json.dumps(
            {
                "runId": outcome["runId"],
                "dataOrigin": outcome["manifest"]["dataOrigin"],
                "outputDir": outcome["outputDir"],
                "artifacts": outcome["artifacts"],
                "skippedCount": len(outcome["manifest"]["skippedItems"]),
                "notRunCount": len(outcome["manifest"]["notRunItems"]),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0
