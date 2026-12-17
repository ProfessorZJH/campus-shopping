"""Anti-forgery report writer producing manifest.json, results.json/metrics.json, and summary.md/report.md."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import platform
import subprocess
from typing import Any

import numpy as np

from ._sysinfo import cpu_counts, virtual_memory_bytes


def _git_commit_sha(cwd: Path | None = None) -> str:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=str(cwd or Path(__file__).resolve().parents[3]),
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=3,
        ).strip()
        return out or "UNKNOWN"
    except Exception:  # noqa: BLE001
        return "UNKNOWN"


def _package_version(name: str) -> str:
    try:
        mod = __import__(name)
        return str(getattr(mod, "__version__", "INSTALLED"))
    except Exception:  # noqa: BLE001
        return "NOT_INSTALLED"


def collect_hardware_and_env_snapshot() -> tuple[dict[str, Any], dict[str, Any]]:
    """Capture host CPU/RAM specs and runtime package versions for reproducibility."""
    total_bytes, avail_bytes = virtual_memory_bytes()
    logical_cores, physical_cores = cpu_counts()
    hardware = {
        "os": platform.platform(),
        "machine": platform.machine(),
        "processor": platform.processor(),
        "cpuLogicalCores": logical_cores,
        "cpuPhysicalCores": physical_cores,
        "totalRamMb": round(total_bytes / (1024 * 1024), 2),
        "availableRamMb": round(avail_bytes / (1024 * 1024), 2),
    }
    env = {
        "python": platform.python_version(),
        "numpy": np.__version__,
        "pymilvus": _package_version("pymilvus"),
        "psutil": _package_version("psutil"),
        "httpx": _package_version("httpx"),
    }
    return hardware, env


def build_manifest(
    *,
    run_id: str,
    tracks_executed: list[str],
    data_origins: list[str],
    data_provenances: list[str],
    seed: int,
    scales: list[int],
    dim: int,
    top_k_values: list[int],
    concurrencies: list[int],
    backends_requested: list[str],
    index_params: dict[str, Any],
    dataset_snapshots: list[dict[str, Any]],
    skipped_items: list[dict[str, Any]],
    not_run_items: list[dict[str, Any]],
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Build anti-forgery manifest.json metadata."""
    hardware, env = collect_hardware_and_env_snapshot()
    primary_origin = data_origins[0] if len(data_origins) == 1 else "mixed"
    primary_provenance = data_provenances[0] if len(data_provenances) == 1 else "MIXED"
    return {
        "schemaVersion": 1,
        "runId": run_id,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "gitCommit": _git_commit_sha(repo_root),
        "dataOrigin": primary_origin,
        "dataOrigins": data_origins,
        "dataProvenance": primary_provenance,
        "dataProvenances": data_provenances,
        "tracksExecuted": tracks_executed,
        "seed": seed,
        "scales": scales,
        "dim": dim,
        "topK": top_k_values,
        "concurrencies": concurrencies,
        "backendsRequested": backends_requested,
        "indexParams": index_params,
        "datasets": dataset_snapshots,
        "skippedItems": skipped_items,
        "notRunItems": not_run_items,
        "hardware": hardware,
        "environment": env,
    }


def _fmt_num(val: float | None, digits: int = 4) -> str:
    if val is None:
        return "N/A"
    return f"{val:.{digits}f}"


def render_markdown_report(manifest: dict[str, Any], results: dict[str, Any]) -> str:
    """Render clean Markdown comparison tables strictly isolating Track A and Track B."""
    lines: list[str] = [
        f"# Exact vs Milvus 对照实验报告（Run `{manifest['runId']}`）",
        "",
        f"- **生成时间 (UTC)**：`{manifest['generatedAt']}`",
        f"- **Git Commit**：`{manifest['gitCommit']}`",
        f"- **随机种子**：`{manifest['seed']}` | **向量维度**：`{manifest['dim']}` | **Top-K**：`{manifest['topK']}`",
        f"- **宿主机规格**：`{manifest['hardware']['cpuLogicalCores']}` 核 / "
        f"可用 RAM `{manifest['hardware']['availableRamMb']} MB` / 总 RAM `{manifest['hardware']['totalRamMb']} MB`",
        f"- **环境版本**：Python `{manifest['environment']['python']}` / NumPy `{manifest['environment']['numpy']}` / pymilvus `{manifest['environment']['pymilvus']}`",
        "",
    ]

    track_a = results.get("tracks", {}).get("real_business")
    if track_a is not None:
        lines.extend([
            "## Track A：真实业务数据集轨道（`dataOrigin: real_business` / `REAL_BUSINESS_DATASET`）",
            "",
            f"- **数据集**：`{track_a['dataset']['datasetName']}` (`split={track_a['dataset']['split']}`, "
            f"`scope={track_a['dataset']['scope']}`, `items={track_a['dataset']['itemCount']}`, "
            f"`queries={track_a['queryCount']}`, `sha256={track_a['dataset']['datasetSha256'][:16]}...`)",
            f"- **Embedding 模型**：`{track_a['dataset']['embeddingModel']}`",
            "",
            "| 后端 | 状态 | Recall@10 | MRR | NDCG@10 | ANN Recall@10 | P50 (ms) | P95 (ms) | P99 (ms) | QPS (c=1) | 构建 (ms) | 冷启动 (ms) | Peak RSS (MB) | RAGAS |",
            "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
        ])
        for bname, bres in track_a.get("backends", {}).items():
            status = bres.get("status", "UNKNOWN")
            if status != "SCORED":
                lines.append(
                    f"| `{bname}` | `{status}` ({bres.get('reason', '')}) | - | - | - | - | - | - | - | - | - | - | - | `{status}` |"
                )
                continue
            ir = bres["irMetrics"]
            lat = bres["latency"]["retrievalOnly"]
            qps_c1 = bres["throughputByConcurrency"].get("1", {}).get("qps")
            rss = bres["resourceUsage"].get("peakRssMb")
            ragas = bres.get("ragas", {})
            ragas_str = (
                f"faith={_fmt_num(ragas.get('faithfulness'), 3)}"
                if ragas.get("status") == "SCORED"
                else f"`{ragas.get('status', 'NOT_RUN')}`"
            )
            r10 = ir["recallAtK"].get("10", {}).get("value")
            n10 = ir["ndcgAtK"].get("10", {}).get("value")
            a10 = ir["annRecallAtK"].get("10", {}).get("value")
            lines.append(
                f"| `{bname}` | `{status}` | {_fmt_num(r10)} | {_fmt_num(ir['mrr'].get('value'))} | "
                f"{_fmt_num(n10)} | {_fmt_num(a10)} | {_fmt_num(lat.get('p50Ms'), 3)} | "
                f"{_fmt_num(lat.get('p95Ms'), 3)} | {_fmt_num(lat.get('p99Ms'), 3)} | "
                f"{_fmt_num(qps_c1, 2)} | {_fmt_num(bres.get('indexBuildTimeMs'), 2)} | "
                f"{_fmt_num(bres.get('startupRecoveryTimeMs'), 2)} | {_fmt_num(rss, 2)} | {ragas_str} |"
            )
        lines.append("")

    track_b = results.get("tracks", {}).get("synthetic_scale")
    if track_b is not None:
        lines.extend([
            "## Track B：合成规模压测轨道（`dataOrigin: synthetic_scale` / `SYNTHETIC_STRESS`）",
            "",
            "> 注：本章节数据源自确定性合成压测向量（绝不与真实业务精度混表）。",
            "",
            "| 规模 (N) | 过滤档位 | 后端 | 状态 | ANN Recall@10 | 纯检索 P50/P95/P99 (ms) | QPS (c=1) | 构建 (ms) | 失效延迟 P50 (ms) | 冷启动 (ms) | Peak RSS (MB) |",
            "| ---: | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ])
        for scale_key, scale_entry in track_b.get("scales", {}).items():
            if scale_entry.get("status") != "SCORED":
                lines.append(
                    f"| {scale_key} | - | - | `{scale_entry.get('status')}` ({scale_entry.get('reason', '')}) | - | - | - | - | - | - | - |"
                )
                continue
            for tier_name, tier_entry in scale_entry.get("tiers", {}).items():
                for bname, bres in tier_entry.get("backends", {}).items():
                    status = bres.get("status", "UNKNOWN")
                    if status != "SCORED":
                        lines.append(
                            f"| {scale_key} | `{tier_name}` | `{bname}` | `{status}` ({bres.get('reason', '')}) | - | - | - | - | - | - | - |"
                        )
                        continue
                    a10 = bres["irMetrics"]["annRecallAtK"].get("10", {}).get("value")
                    lat = bres["latency"]["retrievalOnly"]
                    lat_str = f"{_fmt_num(lat.get('p50Ms'), 2)} / {_fmt_num(lat.get('p95Ms'), 2)} / {_fmt_num(lat.get('p99Ms'), 2)}"
                    qps_c1 = bres["throughputByConcurrency"].get("1", {}).get("qps")
                    inv_p50 = bres.get("updateVisibilityLatencyMs", {}).get("invalidateToGone", {}).get("p50Ms")
                    rss = bres["resourceUsage"].get("peakRssMb")
                    lines.append(
                        f"| {scale_key} | `{tier_name}` | `{bname}` | `{status}` | {_fmt_num(a10)} | {lat_str} | "
                        f"{_fmt_num(qps_c1, 2)} | {_fmt_num(bres.get('indexBuildTimeMs'), 2)} | "
                        f"{_fmt_num(inv_p50, 3)} | {_fmt_num(bres.get('startupRecoveryTimeMs'), 2)} | {_fmt_num(rss, 2)} |"
                    )
        lines.append("")

    return "\n".join(lines)


def write_benchmark_artifacts(
    output_dir: Path,
    manifest: dict[str, Any],
    results: dict[str, Any],
) -> dict[str, Path]:
    """Persist manifest.json, results.json, metrics.json, summary.md, and report.md."""
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / "manifest.json"
    results_path = output_dir / "results.json"
    metrics_path = output_dir / "metrics.json"
    summary_path = output_dir / "summary.md"
    report_path = output_dir / "report.md"

    manifest_json = json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    results_json = json.dumps(results, ensure_ascii=False, indent=2) + "\n"
    markdown_text = render_markdown_report(manifest, results) + "\n"

    manifest_path.write_text(manifest_json, encoding="utf-8", newline="\n")
    results_path.write_text(results_json, encoding="utf-8", newline="\n")
    metrics_path.write_text(results_json, encoding="utf-8", newline="\n")
    summary_path.write_text(markdown_text, encoding="utf-8", newline="\n")
    report_path.write_text(markdown_text, encoding="utf-8", newline="\n")

    return {
        "manifest": manifest_path,
        "results": results_path,
        "metrics": metrics_path,
        "summary": summary_path,
        "report": report_path,
    }
