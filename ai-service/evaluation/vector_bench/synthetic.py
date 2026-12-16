"""Track B (synthetic_scale) deterministic clustered-vector generator & RAM pre-flight gate."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import math
import os
from typing import Any

import numpy as np
import psutil

from .models import (
    DATA_ORIGIN_SYNTHETIC,
    PROVENANCE_SYNTHETIC,
    CorpusMetadata,
    FilterSpec,
    QueryItem,
    VectorCorpus,
    l2_normalize_matrix,
)


CATEGORIES_12 = (
    "drink",
    "snack",
    "stationery",
    "digital",
    "dorm",
    "sports",
    "convenience",
    "dairy",
    "bakery",
    "personal_care",
    "book",
    "service",
)
ATTR_SUGAR = ("0糖", "低糖", "经典", "无添加")
ATTR_SIZE = ("S", "M", "L", "XL")
ATTR_COLOR = ("黑", "白", "蓝", "灰")
ATTR_TEMP = ("冰镇", "常温", "热饮")
ATTR_PACK = ("单件", "3件装", "整箱")


@dataclass(frozen=True)
class MemoryPreflightResult:
    """Result of pre-allocation RAM safety check for a given scale and vector dimension."""

    passed: bool
    num_vectors: int
    dim: int
    estimated_required_bytes: int
    estimated_required_mb: float
    os_available_mb: float
    effective_available_mb: float
    total_ram_mb: float
    reason: str | None


def estimate_required_ram_bytes(num_vectors: int, dim: int, multiplier: float = 1.8) -> int:
    """Estimate memory budget per ADR-026/WAVE2 spec: 1.8 * N * dim * 4 bytes."""
    return int(math.ceil(multiplier * num_vectors * dim * 4))


def check_memory_preflight(
    num_vectors: int,
    dim: int,
    *,
    max_memory_mb: float | None = None,
    multiplier: float = 1.8,
) -> MemoryPreflightResult:
    """Check host available RAM before allocating synthetic scale vectors to prevent OOM."""
    vm = psutil.virtual_memory()
    os_avail_bytes = int(vm.available)
    total_bytes = int(vm.total)
    env_cap = os.environ.get("VECTOR_BENCH_MAX_MEMORY_MB", "").strip()
    effective_cap_mb = max_memory_mb
    if effective_cap_mb is None and env_cap:
        try:
            effective_cap_mb = float(env_cap)
        except ValueError:
            effective_cap_mb = None

    effective_avail_bytes = os_avail_bytes
    if effective_cap_mb is not None:
        cap_bytes = max(0, int(effective_cap_mb * 1024 * 1024))
        effective_avail_bytes = min(os_avail_bytes, cap_bytes)

    req_bytes = estimate_required_ram_bytes(num_vectors, dim, multiplier=multiplier)
    req_mb = round(req_bytes / (1024 * 1024), 2)
    os_avail_mb = round(os_avail_bytes / (1024 * 1024), 2)
    eff_avail_mb = round(effective_avail_bytes / (1024 * 1024), 2)
    total_mb = round(total_bytes / (1024 * 1024), 2)

    if effective_avail_bytes < req_bytes:
        reason = (
            f"SKIPPED_INSUFFICIENT_MEMORY: estimated {req_mb:.2f} MB "
            f"(1.8 * {num_vectors} * {dim} * 4B) exceeds effective available RAM {eff_avail_mb:.2f} MB "
            f"(OS available {os_avail_mb:.2f} MB)"
        )
        return MemoryPreflightResult(
            passed=False,
            num_vectors=num_vectors,
            dim=dim,
            estimated_required_bytes=req_bytes,
            estimated_required_mb=req_mb,
            os_available_mb=os_avail_mb,
            effective_available_mb=eff_avail_mb,
            total_ram_mb=total_mb,
            reason=reason,
        )

    return MemoryPreflightResult(
        passed=True,
        num_vectors=num_vectors,
        dim=dim,
        estimated_required_bytes=req_bytes,
        estimated_required_mb=req_mb,
        os_available_mb=os_avail_mb,
        effective_available_mb=eff_avail_mb,
        total_ram_mb=total_mb,
        reason=None,
    )


def generate_synthetic_dataset(
    num_vectors: int,
    dim: int = 1024,
    *,
    seed: int = 20261216,
    num_queries: int = 200,
    num_clusters: int = 48,
) -> tuple[VectorCorpus, dict[str, list[QueryItem]], CorpusMetadata]:
    """Generate deterministic unit-hypersphere clustered vectors and 3 selectivity query tiers."""
    if num_vectors < 1 or dim < 1:
        raise ValueError("num_vectors and dim must be >= 1")
    rng = np.random.default_rng(seed)
    clusters = l2_normalize_matrix(rng.standard_normal((num_clusters, dim), dtype=np.float32))

    # Generate vectors in bounded chunks to avoid large temporary float64/float32 spikes.
    vectors = np.empty((num_vectors, dim), dtype=np.float32)
    chunk_size = 50_000
    cluster_assign = rng.integers(0, num_clusters, size=num_vectors, dtype=np.int32)
    for start in range(0, num_vectors, chunk_size):
        end = min(num_vectors, start + chunk_size)
        batch_len = end - start
        noise = rng.normal(0.0, 0.35, size=(batch_len, dim)).astype(np.float32)
        raw = clusters[cluster_assign[start:end]] + noise
        vectors[start:end] = l2_normalize_matrix(raw)

    # Zipf-distributed merchants (32 merchants), 12 categories, 90% active, 5-dim attributes
    merchant_ranks = np.arange(1, 33, dtype=np.float64)
    merchant_probs = (1.0 / merchant_ranks) / np.sum(1.0 / merchant_ranks)
    merchant_idx = rng.choice(32, size=num_vectors, p=merchant_probs)
    cat_idx = rng.integers(0, len(CATEGORIES_12), size=num_vectors)
    is_active = rng.random(num_vectors) < 0.90
    min_prices = rng.integers(150, 9901, size=num_vectors, dtype=np.int64)

    sugar_idx = rng.integers(0, len(ATTR_SUGAR), size=num_vectors)
    size_idx = rng.integers(0, len(ATTR_SIZE), size=num_vectors)
    color_idx = rng.integers(0, len(ATTR_COLOR), size=num_vectors)
    temp_idx = rng.integers(0, len(ATTR_TEMP), size=num_vectors)
    pack_idx = rng.integers(0, len(ATTR_PACK), size=num_vectors)

    merchant_pool = [f"m{i:02d}" for i in range(32)]
    ids = [f"syn_{i:07d}" for i in range(num_vectors)]
    merchant_ids = [merchant_pool[int(i)] for i in merchant_idx]
    category_codes = [CATEGORIES_12[int(i)] for i in cat_idx]
    attributes = [
        {
            "sugar": (ATTR_SUGAR[int(sugar_idx[i])],),
            "size": (ATTR_SIZE[int(size_idx[i])],),
            "color": (ATTR_COLOR[int(color_idx[i])],),
            "temp": (ATTR_TEMP[int(temp_idx[i])],),
            "pack": (ATTR_PACK[int(pack_idx[i])],),
        }
        for i in range(num_vectors)
    ]

    # Deterministic fingerprint of generated synthetic slice (without hashing all 1M vectors slowly)
    sample_stride = max(1, num_vectors // 128)
    fp_hasher = hashlib.sha256()
    fp_hasher.update(f"seed={seed};N={num_vectors};dim={dim};".encode("utf-8"))
    fp_hasher.update(vectors[::sample_stride].tobytes())
    dataset_sha = fp_hasher.hexdigest()

    meta = CorpusMetadata(
        data_origin=DATA_ORIGIN_SYNTHETIC,
        data_provenance=PROVENANCE_SYNTHETIC,
        dataset_name=f"synthetic_clustered_{num_vectors}x{dim}",
        dataset_sha256=dataset_sha,
        item_count=num_vectors,
        dim=dim,
        embedding_model=f"synthetic-clustered-gaussian@{dim}d",
        seed=seed,
        scope="product",
        split=f"scale_{num_vectors}",
        source_manifest={"numClusters": num_clusters, "activeRatio": 0.90},
    )
    corpus = VectorCorpus(
        ids=ids,
        vectors=vectors,
        is_active=is_active,
        merchant_ids=merchant_ids,
        category_codes=category_codes,
        attributes=attributes,
        min_prices=min_prices,
        texts=[],
        external_allowed=np.ones(num_vectors, dtype=bool),
        source_versions=np.ones(num_vectors, dtype=np.int64),
        metadata=meta,
    )

    # Generate query vectors around cluster centers
    q_clusters = rng.integers(0, num_clusters, size=num_queries)
    q_vecs = l2_normalize_matrix(
        clusters[q_clusters] + rng.normal(0.0, 0.25, size=(num_queries, dim)).astype(np.float32)
    )

    # Three filter selectivity tiers: unfiltered (~100% active), medium (~8.3% category), high (~1-2% merchant+attr)
    queries_by_tier: dict[str, list[QueryItem]] = {
        "unfiltered": [],
        "medium_selectivity": [],
        "high_selectivity": [],
    }
    for qi in range(num_queries):
        vec = q_vecs[qi]
        queries_by_tier["unfiltered"].append(
            QueryItem(
                query_id=f"sq_unfilt_{qi:04d}",
                query_text="",
                query_type="synthetic_unfiltered",
                filter_spec=FilterSpec(only_active=True, selectivity_label="unfiltered"),
                relevant_grades={},
                vector=vec,
                query_embed_ms=0.0,
            )
        )
        med_cat = CATEGORIES_12[qi % len(CATEGORIES_12)]
        queries_by_tier["medium_selectivity"].append(
            QueryItem(
                query_id=f"sq_med_{qi:04d}",
                query_text="",
                query_type="synthetic_medium",
                filter_spec=FilterSpec(
                    category_codes=(med_cat,),
                    only_active=True,
                    selectivity_label="medium_selectivity",
                ),
                relevant_grades={},
                vector=vec,
                query_embed_ms=0.0,
            )
        )
        # Pick top Zipf merchants (m00..m03 have higher density) + 1 attribute filter (~1-3% selectivity)
        high_m = merchant_pool[qi % 4]
        high_sugar = ATTR_SUGAR[qi % len(ATTR_SUGAR)]
        queries_by_tier["high_selectivity"].append(
            QueryItem(
                query_id=f"sq_high_{qi:04d}",
                query_text="",
                query_type="synthetic_high",
                filter_spec=FilterSpec(
                    merchant_ids=(high_m,),
                    required_attributes={"sugar": high_sugar},
                    only_active=True,
                    selectivity_label="high_selectivity",
                ),
                relevant_grades={},
                vector=vec,
                query_embed_ms=0.0,
            )
        )

    return corpus, queries_by_tier, meta
