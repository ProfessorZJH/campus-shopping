"""Shared data models and deterministic L2-normalized embedding utilities."""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import math
import re
from typing import Any

import httpx
import numpy as np


DATA_ORIGIN_REAL = "real_business"
DATA_ORIGIN_SYNTHETIC = "synthetic_scale"
PROVENANCE_REAL = "REAL_BUSINESS_DATASET"
PROVENANCE_SYNTHETIC = "SYNTHETIC_STRESS"

_WHITESPACE_RE = re.compile(r"\s+")
_WORD_TOKEN_RE = re.compile(r"[a-z0-9_]+")


@dataclass(frozen=True)
class FilterSpec:
    """Unified metadata filter specification shared across Exact and Milvus backends."""

    merchant_ids: tuple[str, ...] = ()
    category_codes: tuple[str, ...] = ()
    required_attributes: dict[str, str] = field(default_factory=dict)
    allowed_doc_ids: tuple[str, ...] | None = None
    max_price_cent: int | None = None
    only_active: bool = True
    selectivity_label: str = "unfiltered"


@dataclass(frozen=True)
class QueryItem:
    """Single benchmark query with gold relevance grades and filter conditions."""

    query_id: str
    query_text: str
    query_type: str
    filter_spec: FilterSpec
    relevant_grades: dict[str, int]
    vector: np.ndarray
    query_embed_ms: float = 0.0
    reference_contexts: tuple[str, ...] = ()


@dataclass(frozen=True)
class CorpusMetadata:
    """Dataset metadata and provenance snapshot for anti-forgery manifest reporting."""

    data_origin: str
    data_provenance: str
    dataset_name: str
    dataset_sha256: str
    item_count: int
    dim: int
    embedding_model: str
    seed: int | None
    scope: str
    split: str
    source_manifest: dict[str, Any] = field(default_factory=dict)


@dataclass
class VectorCorpus:
    """Columnar L2-normalized float32 vector corpus for minimal-overhead scaling."""

    ids: list[str]
    vectors: np.ndarray  # shape (N, dim), dtype float32, L2-normalized
    is_active: np.ndarray  # shape (N,), dtype bool
    merchant_ids: list[str]
    category_codes: list[str]
    attributes: list[dict[str, tuple[str, ...]]]
    min_prices: np.ndarray  # shape (N,), dtype int64
    texts: list[str]
    document_ids: list[str] | None = None
    external_allowed: np.ndarray | None = None
    source_versions: np.ndarray | None = None
    metadata: CorpusMetadata | None = None

    def __len__(self) -> int:
        return len(self.ids)

    @property
    def dim(self) -> int:
        return int(self.vectors.shape[1]) if self.vectors.ndim == 2 else 0


def l2_normalize_matrix(matrix: np.ndarray) -> np.ndarray:
    """L2-normalize a 2D float32 matrix row-wise with zero-vector fallback."""
    arr = np.asarray(matrix, dtype=np.float32)
    if arr.ndim != 2 or arr.shape[0] == 0:
        return arr
    norms = np.linalg.norm(arr, axis=1, keepdims=True)
    zero_mask = norms[:, 0] <= 1e-12
    safe_norms = np.where(norms > 1e-12, norms, 1.0).astype(np.float32)
    normalized = arr / safe_norms
    if np.any(zero_mask):
        normalized[zero_mask, 0] = 1.0
    return normalized.astype(np.float32, copy=False)


def _feature_tokens(text: str) -> list[str]:
    cleaned = _WHITESPACE_RE.sub(" ", (text or "").strip().lower())
    if not cleaned:
        return []
    compact = cleaned.replace(" ", "")
    tokens: list[str] = []
    # Character unigrams and bigrams cover CJK semantics deterministically.
    for ch in compact:
        tokens.append(f"u:{ch}")
    for i in range(len(compact) - 1):
        tokens.append(f"b:{compact[i:i + 2]}")
    for i in range(len(compact) - 2):
        tokens.append(f"t:{compact[i:i + 3]}")
    for word in _WORD_TOKEN_RE.findall(cleaned):
        tokens.append(f"w:{word}")
    return tokens


def local_char_ngram_embed(texts: list[str], dim: int) -> np.ndarray:
    """Compute deterministic, PYTHONHASHSEED-independent L2-normalized float32 embeddings."""
    if dim < 1:
        raise ValueError("dim must be >= 1")
    if not texts:
        return np.zeros((0, dim), dtype=np.float32)
    matrix = np.zeros((len(texts), dim), dtype=np.float32)
    for row_idx, text in enumerate(texts):
        tokens = _feature_tokens(text)
        if not tokens:
            matrix[row_idx, 0] = 1.0
            continue
        vec = matrix[row_idx]
        for tok in tokens:
            digest = hashlib.blake2b(tok.encode("utf-8"), digest_size=8).digest()
            raw = int.from_bytes(digest, "little", signed=False)
            bucket = raw % dim
            sign = 1.0 if ((raw >> 63) & 1) == 0 else -1.0
            vec[bucket] += sign
    return l2_normalize_matrix(matrix)


class OpenAICompatibleEmbedder:
    """Optional OpenAI-compatible embedding client when explicitly configured."""

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        dimensions: int | None = None,
        timeout_sec: float = 30.0,
        batch_size: int = 32,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.dimensions = dimensions
        self.timeout_sec = timeout_sec
        self.batch_size = max(1, min(128, batch_size))

    def embed(self, texts: list[str]) -> np.ndarray:
        if not texts:
            dim = self.dimensions or 1024
            return np.zeros((0, dim), dtype=np.float32)
        all_rows: list[list[float]] = []
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        with httpx.Client(timeout=self.timeout_sec, trust_env=False) as client:
            for start in range(0, len(texts), self.batch_size):
                batch = texts[start : start + self.batch_size]
                payload: dict[str, Any] = {"model": self.model, "input": batch}
                if self.dimensions and self.dimensions > 0:
                    payload["dimensions"] = self.dimensions
                resp = client.post(f"{self.base_url}/embeddings", headers=headers, json=payload)
                resp.raise_for_status()
                body = resp.json()
                data = sorted(body.get("data", []), key=lambda item: int(item.get("index", 0)))
                if len(data) != len(batch):
                    raise RuntimeError("Embedding response count mismatch")
                for entry in data:
                    vec = [float(x) for x in entry["embedding"]]
                    if not all(math.isfinite(x) for x in vec):
                        raise RuntimeError("Non-finite embedding vector returned")
                    all_rows.append(vec)
        return l2_normalize_matrix(np.asarray(all_rows, dtype=np.float32))
