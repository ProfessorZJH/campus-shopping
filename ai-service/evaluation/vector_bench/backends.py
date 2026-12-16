"""Unified benchmark backend adapters: Exact (NumPy float32) and Milvus (HNSW / IVF_FLAT)."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import re
import threading
import time
from typing import Any
import uuid

import numpy as np

from .metrics import compute_latency_summary
from .models import FilterSpec, QueryItem, VectorCorpus, l2_normalize_matrix


_SAFE_TOKEN_RE = re.compile(r"^[a-zA-Z0-9_.\-\u4e00-\u9fff]+$")


@dataclass(frozen=True)
class IndexParams:
    """Index hyperparameters recorded in manifest.json."""

    hnsw_m: int = 16
    hnsw_ef_construction: int = 200
    hnsw_ef_search: int = 64
    ivf_nlist: int = 1024
    ivf_nprobe: int = 16


@dataclass
class BackendLifecycleMetrics:
    """Build, update/invalidation visibility, and cold-startup recovery timings."""

    index_build_time_ms: float | None = None
    update_visibility_latency_ms: dict[str, Any] = field(default_factory=dict)
    startup_recovery_time_ms: float | None = None
    resource_usage: dict[str, Any] = field(default_factory=dict)


class ExactVectorBenchBackend:
    """Stateless in-memory exact float32 cosine similarity backend (L2-normalized dot product)."""

    backend_name = "exact"
    index_type = "EXACT_COSINE"

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._ids: list[str] = []
        self._id_to_row: dict[str, int] = {}
        self._vectors: np.ndarray = np.zeros((0, 1), dtype=np.float32)
        self._is_active: np.ndarray = np.zeros(0, dtype=bool)
        self._merchant_codes: np.ndarray = np.zeros(0, dtype=np.int32)
        self._merchant_vocab: dict[str, int] = {}
        self._category_codes: np.ndarray = np.zeros(0, dtype=np.int32)
        self._category_vocab: dict[str, int] = {}
        self._doc_codes: np.ndarray | None = None
        self._doc_vocab: dict[str, int] = {}
        self._min_prices: np.ndarray = np.zeros(0, dtype=np.int64)
        self._attributes: list[dict[str, tuple[str, ...]]] = []

    def build(self, corpus: VectorCorpus) -> float:
        """Build float32 normalized matrix and integer-encoded metadata filters; return ms."""
        t0 = time.perf_counter()
        vectors = l2_normalize_matrix(corpus.vectors)

        merchant_vocab: dict[str, int] = {}
        merchant_arr = np.empty(len(corpus), dtype=np.int32)
        for idx, mid in enumerate(corpus.merchant_ids):
            code = merchant_vocab.get(mid)
            if code is None:
                code = len(merchant_vocab)
                merchant_vocab[mid] = code
            merchant_arr[idx] = code

        category_vocab: dict[str, int] = {}
        category_arr = np.empty(len(corpus), dtype=np.int32)
        for idx, cat in enumerate(corpus.category_codes):
            code = category_vocab.get(cat)
            if code is None:
                code = len(category_vocab)
                category_vocab[cat] = code
            category_arr[idx] = code

        doc_vocab: dict[str, int] = {}
        doc_arr: np.ndarray | None = None
        if corpus.document_ids is not None:
            doc_arr = np.empty(len(corpus), dtype=np.int32)
            for idx, did in enumerate(corpus.document_ids):
                code = doc_vocab.get(did)
                if code is None:
                    code = len(doc_vocab)
                    doc_vocab[did] = code
                doc_arr[idx] = code

        with self._lock:
            self._ids = list(corpus.ids)
            self._id_to_row = {item_id: i for i, item_id in enumerate(self._ids)}
            self._vectors = np.ascontiguousarray(vectors, dtype=np.float32)
            self._is_active = np.asarray(corpus.is_active, dtype=bool).copy()
            self._merchant_codes = merchant_arr
            self._merchant_vocab = merchant_vocab
            self._category_codes = category_arr
            self._category_vocab = category_vocab
            self._doc_codes = doc_arr
            self._doc_vocab = doc_vocab
            self._min_prices = np.asarray(corpus.min_prices, dtype=np.int64).copy()
            self._attributes = list(corpus.attributes)

        return (time.perf_counter() - t0) * 1000.0

    def _candidate_indices(self, fspec: FilterSpec) -> np.ndarray:
        n = len(self._ids)
        if n == 0:
            return np.zeros(0, dtype=np.int64)
        mask = self._is_active.copy() if fspec.only_active else np.ones(n, dtype=bool)
        if fspec.merchant_ids:
            codes = [self._merchant_vocab[m] for m in fspec.merchant_ids if m in self._merchant_vocab]
            if not codes:
                return np.zeros(0, dtype=np.int64)
            mask &= np.isin(self._merchant_codes, codes)
        if fspec.category_codes:
            codes = [self._category_vocab[c] for c in fspec.category_codes if c in self._category_vocab]
            if not codes:
                return np.zeros(0, dtype=np.int64)
            mask &= np.isin(self._category_codes, codes)
        if fspec.allowed_doc_ids is not None and self._doc_codes is not None:
            codes = [self._doc_vocab[d] for d in fspec.allowed_doc_ids if d in self._doc_vocab]
            if not codes:
                return np.zeros(0, dtype=np.int64)
            mask &= np.isin(self._doc_codes, codes)
        if fspec.max_price_cent is not None:
            mask &= self._min_prices <= int(fspec.max_price_cent)

        cand_idx = np.flatnonzero(mask)
        if not fspec.required_attributes or len(cand_idx) == 0:
            return cand_idx

        req_items = list(fspec.required_attributes.items())
        kept = [
            int(i)
            for i in cand_idx
            if all(req_val in self._attributes[int(i)].get(req_key, ()) for req_key, req_val in req_items)
        ]
        return np.asarray(kept, dtype=np.int64)

    def search(self, query_vec: np.ndarray, fspec: FilterSpec, top_k: int) -> list[tuple[str, float]]:
        """Execute exact L2-normalized cosine similarity search with deterministic tie-breaking."""
        if top_k <= 0:
            return []
        q = np.asarray(query_vec, dtype=np.float32)
        with self._lock:
            cand_idx = self._candidate_indices(fspec)
            if len(cand_idx) == 0:
                return []
            cand_vecs = self._vectors[cand_idx]
            scores = cand_vecs @ q
            if len(scores) <= top_k:
                top_local = np.arange(len(scores))
            else:
                part = np.argpartition(scores, -top_k)[-top_k:]
                threshold = float(scores[part].min()) - 1e-6
                top_local = np.flatnonzero(scores >= threshold)
            pairs = [
                (self._ids[int(cand_idx[j])], float(scores[int(j)]))
                for j in top_local
            ]
        pairs.sort(key=lambda item: (-item[1], item[0]))
        return pairs[:top_k]

    def upsert_probe(self, item_id: str, vec: np.ndarray) -> None:
        """Upsert or activate a single probe item to measure update visibility latency."""
        norm_vec = l2_normalize_matrix(vec.reshape(1, -1))[0]
        with self._lock:
            row = self._id_to_row.get(item_id)
            if row is not None:
                self._vectors[row] = norm_vec
                self._is_active[row] = True
                return
            self._id_to_row[item_id] = len(self._ids)
            self._ids.append(item_id)
            self._vectors = np.vstack([self._vectors, norm_vec.reshape(1, -1)])
            self._is_active = np.append(self._is_active, True)
            self._merchant_codes = np.append(self._merchant_codes, 0)
            self._category_codes = np.append(self._category_codes, 0)
            if self._doc_codes is not None:
                self._doc_codes = np.append(self._doc_codes, 0)
            self._min_prices = np.append(self._min_prices, 100)
            self._attributes.append({})

    def invalidate_probe(self, item_id: str) -> None:
        """Immediately deactivate a probe item (is_active=False) to measure invalidation latency."""
        with self._lock:
            row = self._id_to_row.get(item_id)
            if row is not None:
                self._is_active[row] = False

    def measure_update_visibility(self, dim: int, *, repeats: int = 5) -> dict[str, Any]:
        """Measure end-to-end upsert-to-searchable and invalidate-to-gone latency."""
        upsert_samples: list[float] = []
        invalidate_samples: list[float] = []
        rng = np.random.default_rng(99991)
        for i in range(repeats):
            probe_id = f"__bench_probe_{i}"
            probe_vec = l2_normalize_matrix(rng.standard_normal((1, dim), dtype=np.float32))[0]
            # Upsert + verify visible at rank 1
            t0 = time.perf_counter()
            self.upsert_probe(probe_id, probe_vec)
            hits = self.search(probe_vec, FilterSpec(only_active=True), top_k=5)
            t1 = time.perf_counter()
            if any(hid == probe_id for hid, _ in hits):
                upsert_samples.append((t1 - t0) * 1000.0)
            # Invalidate + verify zero presence
            t2 = time.perf_counter()
            self.invalidate_probe(probe_id)
            after = self.search(probe_vec, FilterSpec(only_active=True), top_k=5)
            t3 = time.perf_counter()
            if all(hid != probe_id for hid, _ in after):
                invalidate_samples.append((t3 - t2) * 1000.0)
        return {
            "upsertToVisible": compute_latency_summary(upsert_samples),
            "invalidateToGone": compute_latency_summary(invalidate_samples),
            "status": "SCORED" if upsert_samples and invalidate_samples else "FAILED",
        }

    def measure_startup_recovery(self, corpus: VectorCorpus, sample_query: QueryItem, top_k: int) -> float:
        """Measure cold rebuild from raw float32 bytes + first verification query latency (ms)."""
        raw_bytes = np.ascontiguousarray(corpus.vectors, dtype=np.float32).tobytes()
        n, dim = corpus.vectors.shape
        t0 = time.perf_counter()
        restored_vecs = np.frombuffer(raw_bytes, dtype=np.float32).reshape(n, dim).copy()
        restored_corpus = VectorCorpus(
            ids=list(corpus.ids),
            vectors=restored_vecs,
            is_active=corpus.is_active.copy(),
            merchant_ids=list(corpus.merchant_ids),
            category_codes=list(corpus.category_codes),
            attributes=list(corpus.attributes),
            min_prices=corpus.min_prices.copy(),
            texts=[],
            document_ids=list(corpus.document_ids) if corpus.document_ids is not None else None,
            external_allowed=corpus.external_allowed.copy() if corpus.external_allowed is not None else None,
            source_versions=corpus.source_versions.copy() if corpus.source_versions is not None else None,
        )
        cold_backend = ExactVectorBenchBackend()
        cold_backend.build(restored_corpus)
        cold_backend.search(sample_query.vector, sample_query.filter_spec, top_k)
        return (time.perf_counter() - t0) * 1000.0

    def cleanup(self) -> None:
        return None


def _safe_quote_list(values: Sequence[str]) -> str:
    quoted: list[str] = []
    for val in values:
        if not _SAFE_TOKEN_RE.match(val):
            raise ValueError("Unsafe filter value rejected")
        quoted.append(f'"{val}"')
    return "[" + ", ".join(quoted) + "]"


def build_milvus_filter_expr(fspec: FilterSpec) -> str:
    """Compile FilterSpec into a safe Milvus boolean filter expression."""
    clauses: list[str] = []
    if fspec.only_active:
        clauses.append("is_active == true")
    if fspec.merchant_ids:
        clauses.append(f"merchant_id in {_safe_quote_list(fspec.merchant_ids)}")
    if fspec.category_codes:
        clauses.append(f"category_code in {_safe_quote_list(fspec.category_codes)}")
    if fspec.allowed_doc_ids is not None:
        if not fspec.allowed_doc_ids:
            clauses.append('document_id == "__NONE__ZERO_MATCH__DOC__"')
        else:
            clauses.append(f"document_id in {_safe_quote_list(fspec.allowed_doc_ids)}")
    if fspec.max_price_cent is not None:
        clauses.append(f"min_price_cent <= {int(fspec.max_price_cent)}")
    for k, v in fspec.required_attributes.items():
        if not (_SAFE_TOKEN_RE.match(k) and _SAFE_TOKEN_RE.match(v)):
            raise ValueError("Unsafe attribute filter rejected")
        clauses.append(f'attributes_json["{k}"] == "{v}"')
    return " and ".join(clauses)


class MilvusVectorBenchBackend:
    """Real Milvus HNSW / IVF_FLAT adapter via pymilvus (returns NOT_RUN if URI omitted/unreachable)."""

    def __init__(
        self,
        variant: str,
        *,
        milvus_uri: str = "",
        milvus_token: str = "",
        index_params: IndexParams | None = None,
    ) -> None:
        if variant not in ("milvus_hnsw", "milvus_ivf"):
            raise ValueError(f"Unsupported Milvus variant: {variant}")
        self.backend_name = variant
        self.index_type = "MILVUS_HNSW" if variant == "milvus_hnsw" else "MILVUS_IVF_FLAT"
        self.milvus_uri = milvus_uri.strip()
        self.milvus_token = milvus_token.strip()
        self.index_params = index_params or IndexParams()
        self._client: Any = None
        self._collection_name: str = ""
        self._dim: int = 0

    def check_available(self) -> tuple[bool, str | None]:
        """Verify Milvus URI is explicitly provided and reachable; never mock."""
        if not self.milvus_uri:
            return False, "MILVUS_URI_NOT_CONFIGURED"
        try:
            from pymilvus import MilvusClient  # type: ignore[import-untyped]

            client = MilvusClient(uri=self.milvus_uri, token=self.milvus_token, timeout=10.0)
            client.list_collections()
            self._client = client
            return True, None
        except Exception as exc:  # noqa: BLE001 - never leak token/URI in reason
            return False, f"MILVUS_UNREACHABLE: {type(exc).__name__}"

    def build(self, corpus: VectorCorpus) -> float:
        """Create temporary versioned Milvus collection, batch insert, build index, flush and load."""
        if self._client is None:
            ok, reason = self.check_available()
            if not ok:
                raise RuntimeError(reason or "MILVUS_UNAVAILABLE")

        from pymilvus import DataType  # type: ignore[import-untyped]

        self._dim = corpus.dim
        run_tag = uuid.uuid4().hex[:8]
        self._collection_name = f"vb_{run_tag}_{self.backend_name}_{self._dim}d"

        t0 = time.perf_counter()
        schema = self._client.create_schema(auto_id=False, enable_dynamic_field=False)
        schema.add_field("id", DataType.VARCHAR, is_primary=True, max_length=64)
        schema.add_field("vector", DataType.FLOAT_VECTOR, dim=self._dim)
        schema.add_field("merchant_id", DataType.VARCHAR, max_length=64)
        schema.add_field("category_code", DataType.VARCHAR, max_length=32)
        schema.add_field("document_id", DataType.VARCHAR, max_length=64)
        schema.add_field("is_active", DataType.BOOL)
        schema.add_field("min_price_cent", DataType.INT64)
        schema.add_field("attributes_json", DataType.JSON)

        idx_params = self._client.prepare_index_params()
        if self.backend_name == "milvus_hnsw":
            idx_params.add_index(
                field_name="vector",
                index_type="HNSW",
                metric_type="COSINE",
                params={"M": self.index_params.hnsw_m, "efConstruction": self.index_params.hnsw_ef_construction},
            )
        else:
            idx_params.add_index(
                field_name="vector",
                index_type="IVF_FLAT",
                metric_type="COSINE",
                params={"nlist": self.index_params.ivf_nlist},
            )

        self._client.create_collection(
            collection_name=self._collection_name,
            schema=schema,
            index_params=idx_params,
        )

        vecs = l2_normalize_matrix(corpus.vectors)
        batch_size = 2000
        for start in range(0, len(corpus), batch_size):
            end = min(len(corpus), start + batch_size)
            rows = []
            for idx in range(start, end):
                flat_attrs = {k: vs[0] for k, vs in corpus.attributes[idx].items() if vs}
                rows.append(
                    {
                        "id": corpus.ids[idx],
                        "vector": vecs[idx].tolist(),
                        "merchant_id": corpus.merchant_ids[idx] or "",
                        "category_code": corpus.category_codes[idx] or "",
                        "document_id": corpus.document_ids[idx] if corpus.document_ids is not None else "",
                        "is_active": bool(corpus.is_active[idx]),
                        "min_price_cent": int(corpus.min_prices[idx]),
                        "attributes_json": flat_attrs,
                    }
                )
            self._client.insert(collection_name=self._collection_name, data=rows)

        self._client.flush(collection_name=self._collection_name)
        self._client.load_collection(collection_name=self._collection_name)
        return (time.perf_counter() - t0) * 1000.0

    def search(self, query_vec: np.ndarray, fspec: FilterSpec, top_k: int) -> list[tuple[str, float]]:
        if top_k <= 0 or self._client is None:
            return []
        search_params = (
            {"metric_type": "COSINE", "params": {"ef": self.index_params.hnsw_ef_search}}
            if self.backend_name == "milvus_hnsw"
            else {"metric_type": "COSINE", "params": {"nprobe": self.index_params.ivf_nprobe}}
        )
        expr = build_milvus_filter_expr(fspec)
        res = self._client.search(
            collection_name=self._collection_name,
            data=[np.asarray(query_vec, dtype=np.float32).tolist()],
            anns_field="vector",
            filter=expr,
            limit=top_k,
            search_params=search_params,
            output_fields=["id"],
        )
        hits = res[0] if res else []
        pairs = [(str(h["id"]), float(h.get("distance", 0.0))) for h in hits]
        pairs.sort(key=lambda item: (-item[1], item[0]))
        return pairs[:top_k]

    def measure_update_visibility(self, dim: int, *, repeats: int = 3) -> dict[str, Any]:
        if self._client is None:
            return {"status": "NOT_RUN"}
        upsert_samples: list[float] = []
        invalidate_samples: list[float] = []
        rng = np.random.default_rng(99991)
        for i in range(repeats):
            probe_id = f"__bench_probe_{i}"
            probe_vec = l2_normalize_matrix(rng.standard_normal((1, dim), dtype=np.float32))[0]
            t0 = time.perf_counter()
            self._client.upsert(
                collection_name=self._collection_name,
                data=[
                    {
                        "id": probe_id,
                        "vector": probe_vec.tolist(),
                        "merchant_id": "",
                        "category_code": "",
                        "document_id": "",
                        "is_active": True,
                        "min_price_cent": 100,
                        "attributes_json": {},
                    }
                ],
            )
            self._client.flush(collection_name=self._collection_name)
            hits = self.search(probe_vec, FilterSpec(only_active=True), top_k=5)
            t1 = time.perf_counter()
            if any(hid == probe_id for hid, _ in hits):
                upsert_samples.append((t1 - t0) * 1000.0)

            t2 = time.perf_counter()
            self._client.delete(collection_name=self._collection_name, ids=[probe_id])
            self._client.flush(collection_name=self._collection_name)
            after = self.search(probe_vec, FilterSpec(only_active=True), top_k=5)
            t3 = time.perf_counter()
            if all(hid != probe_id for hid, _ in after):
                invalidate_samples.append((t3 - t2) * 1000.0)
        return {
            "upsertToVisible": compute_latency_summary(upsert_samples),
            "invalidateToGone": compute_latency_summary(invalidate_samples),
            "status": "SCORED" if upsert_samples and invalidate_samples else "FAILED",
        }

    def measure_startup_recovery(self, sample_query: QueryItem, top_k: int) -> float | None:
        if self._client is None:
            return None
        from pymilvus import MilvusClient  # type: ignore[import-untyped]

        self._client.release_collection(collection_name=self._collection_name)
        t0 = time.perf_counter()
        fresh_client = MilvusClient(uri=self.milvus_uri, token=self.milvus_token, timeout=15.0)
        fresh_client.load_collection(collection_name=self._collection_name)
        self._client = fresh_client
        self.search(sample_query.vector, sample_query.filter_spec, top_k)
        return (time.perf_counter() - t0) * 1000.0

    def cleanup(self) -> None:
        if self._client is not None and self._collection_name:
            try:
                if self._client.has_collection(self._collection_name):
                    self._client.drop_collection(self._collection_name)
            except Exception:  # noqa: BLE001
                pass
