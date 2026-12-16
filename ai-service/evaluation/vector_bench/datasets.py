"""Track A (real_business) dataset loader for campus-shopping-v1/v2 and exported JSONL."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import time
from typing import Any
from uuid import NAMESPACE_DNS, uuid5

import numpy as np

from .models import (
    DATA_ORIGIN_REAL,
    PROVENANCE_REAL,
    CorpusMetadata,
    FilterSpec,
    OpenAICompatibleEmbedder,
    QueryItem,
    VectorCorpus,
    local_char_ngram_embed,
)


DATASETS_ROOT = Path(__file__).resolve().parents[1] / "datasets"


@dataclass(frozen=True)
class LoadedTrackADataset:
    """Loaded Track A corpus + queries sharing identical precomputed vectors."""

    corpus: VectorCorpus
    queries: list[QueryItem]
    metadata: CorpusMetadata


def _chunk_text(text: str, length: int = 700, overlap: int = 80) -> list[str]:
    normalized = (text or "").replace("\x00", "").strip()
    if not normalized:
        return []
    step = max(1, length - overlap)
    return [normalized[i : i + length] for i in range(0, len(normalized), step)]


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if stripped:
            rows.append(json.loads(stripped))
    return rows


def _sha256_paths(paths: list[Path]) -> str:
    hasher = hashlib.sha256()
    for p in sorted(paths, key=lambda item: item.name):
        if p.exists() and p.is_file():
            hasher.update(p.name.encode("utf-8"))
            hasher.update(b"\0")
            hasher.update(p.read_bytes())
            hasher.update(b"\0")
    return hasher.hexdigest()


def _merge_sku_attributes(product: dict[str, Any]) -> tuple[dict[str, tuple[str, ...]], int, str]:
    merged: dict[str, list[str]] = {}
    spec_parts: list[str] = []
    prices: list[int] = []
    for sku in product.get("skus", []):
        if sku.get("status", "ACTIVE") != "ACTIVE":
            continue
        price = sku.get("priceCent")
        if isinstance(price, int) and price > 0:
            prices.append(price)
        spec_key = sku.get("specKey")
        if isinstance(spec_key, str) and spec_key.strip():
            spec_parts.append(spec_key.strip())
        attrs = sku.get("attributes") or {}
        if isinstance(attrs, dict):
            for k, v in attrs.items():
                if v is None:
                    continue
                vals = merged.setdefault(str(k), [])
                sv = str(v)
                if sv not in vals:
                    vals.append(sv)
    min_price = min(prices) if prices else int(product.get("minPriceCent") or 0)
    return (
        {k: tuple(vs) for k, vs in merged.items()},
        min_price,
        " ".join(spec_parts),
    )


def _embed_batch(
    texts: list[str],
    *,
    dim: int,
    embedding_mode: str,
    embedding_base_url: str,
    embedding_api_key: str,
    embedding_model: str,
) -> tuple[np.ndarray, str, float]:
    t0 = time.perf_counter()
    if embedding_mode == "openai":
        if not (embedding_base_url and embedding_api_key and embedding_model):
            raise ValueError("openai embedding mode requires base_url, api_key, and model")
        client = OpenAICompatibleEmbedder(
            base_url=embedding_base_url,
            api_key=embedding_api_key,
            model=embedding_model,
            dimensions=dim,
        )
        vecs = client.embed(texts)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        tag = f"{embedding_model}@{vecs.shape[1]}d"
        return vecs, tag, elapsed_ms
    vecs = local_char_ngram_embed(texts, dim)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return vecs, f"local-char-ngram-v1@{dim}d", elapsed_ms


def _load_from_jsonl_file(
    jsonl_path: Path,
    *,
    dim: int,
    scope: str,
    embedding_mode: str,
    embedding_base_url: str,
    embedding_api_key: str,
    embedding_model: str,
) -> LoadedTrackADataset:
    rows = _read_jsonl(jsonl_path)
    dataset_sha = _sha256_paths([jsonl_path])
    ids: list[str] = []
    texts: list[str] = []
    is_active_list: list[bool] = []
    merchant_ids: list[str] = []
    category_codes: list[str] = []
    attributes: list[dict[str, tuple[str, ...]]] = []
    min_prices: list[int] = []
    doc_ids: list[str] = []
    ext_allowed: list[bool] = []
    raw_queries: list[dict[str, Any]] = []

    for row in rows:
        rtype = row.get("recordType")
        if rtype == "query" or (rtype is None and ("query" in row or "originalQuery" in row)):
            raw_queries.append(row)
            continue
        if rtype == "knowledge" or (rtype is None and "chunkId" in row):
            if scope == "product":
                continue
            cid = str(row.get("chunkId") or row.get("id"))
            did = str(row.get("documentId") or cid)
            ids.append(cid)
            texts.append(f"{row.get('title', '')} {row.get('body', row.get('text', ''))}".strip())
            is_active_list.append(bool(row.get("isActive", True)))
            merchant_ids.append(str(row.get("merchantId") or ""))
            category_codes.append("knowledge")
            attributes.append({})
            min_prices.append(0)
            doc_ids.append(did)
            ext_allowed.append(bool(row.get("externalAllowed", row.get("visibility", "PUBLIC") == "PUBLIC")))
            continue
        # Default: product item
        if scope == "knowledge":
            continue
        pid = str(row.get("productId") or row.get("id"))
        attrs, min_price, spec_text = _merge_sku_attributes(row)
        raw_attrs = row.get("attributes")
        if isinstance(raw_attrs, dict):
            for k, v in raw_attrs.items():
                attrs.setdefault(str(k), (str(v),))
        title = str(row.get("title") or "")
        desc = str(row.get("description") or row.get("text") or "")
        cat = str(row.get("categoryCode") or "")
        ids.append(pid)
        texts.append(f"{title} {cat} {desc} {spec_text}".strip())
        active = row.get("isActive")
        if active is None:
            active = row.get("status", "PUBLISHED") == "PUBLISHED"
        is_active_list.append(bool(active))
        merchant_ids.append(str(row.get("merchantId") or ""))
        category_codes.append(cat)
        attributes.append(attrs)
        min_prices.append(int(min_price))
        doc_ids.append("")
        ext_allowed.append(True)

    corpus_vecs, model_tag, _ = _embed_batch(
        texts,
        dim=dim,
        embedding_mode=embedding_mode,
        embedding_base_url=embedding_base_url,
        embedding_api_key=embedding_api_key,
        embedding_model=embedding_model,
    )
    query_texts = [str(q.get("query") or q.get("originalQuery") or "") for q in raw_queries]
    query_vecs, _, query_embed_total_ms = _embed_batch(
        query_texts,
        dim=int(corpus_vecs.shape[1]) if corpus_vecs.ndim == 2 and corpus_vecs.shape[0] > 0 else dim,
        embedding_mode=embedding_mode,
        embedding_base_url=embedding_base_url,
        embedding_api_key=embedding_api_key,
        embedding_model=embedding_model,
    )
    per_q_embed_ms = query_embed_total_ms / max(1, len(raw_queries))

    queries: list[QueryItem] = []
    for idx, q in enumerate(raw_queries):
        grades: dict[str, int] = {}
        if isinstance(q.get("grades"), dict):
            grades = {str(k): int(v) for k, v in q["grades"].items()}
        elif isinstance(q.get("relevantIds"), list):
            grades = {str(item_id): 1 for item_id in q["relevantIds"]}
        filt = q.get("filters") or {}
        allowed_docs = q.get("allowedDocumentIds")
        fspec = FilterSpec(
            merchant_ids=tuple(str(m) for m in (filt.get("merchantIds") or ())),
            category_codes=tuple(str(c) for c in (filt.get("categoryCodes") or ())),
            required_attributes={str(k): str(v) for k, v in (filt.get("attributes") or {}).items()},
            allowed_doc_ids=tuple(str(d) for d in allowed_docs) if allowed_docs is not None else None,
            max_price_cent=filt.get("maxPriceCent"),
            only_active=True,
            selectivity_label=str(filt.get("selectivityLabel") or "real_acl"),
        )
        queries.append(
            QueryItem(
                query_id=str(q.get("queryId") or q.get("caseId") or f"q-{idx}"),
                query_text=query_texts[idx],
                query_type=str(q.get("queryType") or "exported"),
                filter_spec=fspec,
                relevant_grades=grades,
                vector=query_vecs[idx],
                query_embed_ms=per_q_embed_ms,
                reference_contexts=tuple(str(c) for c in (q.get("referenceContexts") or ())),
            )
        )

    meta = CorpusMetadata(
        data_origin=DATA_ORIGIN_REAL,
        data_provenance=PROVENANCE_REAL,
        dataset_name=jsonl_path.name,
        dataset_sha256=dataset_sha,
        item_count=len(ids),
        dim=int(corpus_vecs.shape[1]) if corpus_vecs.ndim == 2 else dim,
        embedding_model=model_tag,
        seed=None,
        scope=scope,
        split="custom_jsonl",
        source_manifest={"path": str(jsonl_path)},
    )
    corpus = VectorCorpus(
        ids=ids,
        vectors=corpus_vecs,
        is_active=np.asarray(is_active_list, dtype=bool),
        merchant_ids=merchant_ids,
        category_codes=category_codes,
        attributes=attributes,
        min_prices=np.asarray(min_prices, dtype=np.int64),
        texts=texts,
        document_ids=doc_ids if scope == "knowledge" else None,
        external_allowed=np.asarray(ext_allowed, dtype=bool),
        source_versions=np.ones(len(ids), dtype=np.int64),
        metadata=meta,
    )
    return LoadedTrackADataset(corpus=corpus, queries=queries, metadata=meta)


def load_real_business_dataset(
    dataset: str = "campus-shopping-v2",
    *,
    split: str = "all",
    scope: str = "product",
    dim: int = 256,
    embedding_mode: str = "local",
    embedding_base_url: str = "",
    embedding_api_key: str = "",
    embedding_model: str = "local-char-ngram-v1",
) -> LoadedTrackADataset:
    """Load Track A dataset (`campus-shopping-v1`, `campus-shopping-v2`, or exported JSONL)."""
    candidate_path = Path(dataset)
    if candidate_path.is_file():
        return _load_from_jsonl_file(
            candidate_path,
            dim=dim,
            scope=scope,
            embedding_mode=embedding_mode,
            embedding_base_url=embedding_base_url,
            embedding_api_key=embedding_api_key,
            embedding_model=embedding_model,
        )

    dataset_dir = candidate_path if candidate_path.is_dir() else (DATASETS_ROOT / dataset)
    if not dataset_dir.is_dir():
        raise FileNotFoundError(f"Dataset not found: {dataset}")

    merchants_path = dataset_dir / "merchants.json"
    products_path = dataset_dir / "products.jsonl"
    knowledge_path = dataset_dir / "knowledge.jsonl"
    cases_path = dataset_dir / "cases.jsonl"
    qrels_path = dataset_dir / "qrels.jsonl"
    splits_path = dataset_dir / "splits.json"
    manifest_path = dataset_dir / "manifest.json"

    source_manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    merchants_raw = json.loads(merchants_path.read_text(encoding="utf-8"))
    active_merchants = {
        m["merchantId"] for m in merchants_raw.get("merchants", []) if m.get("status") == "ACTIVE"
    }
    products = _read_jsonl(products_path)
    knowledge = _read_jsonl(knowledge_path) if knowledge_path.exists() else []
    cases = _read_jsonl(cases_path)
    qrels_by_id = {row["caseId"]: row for row in _read_jsonl(qrels_path)}
    splits_map = json.loads(splits_path.read_text(encoding="utf-8")) if splits_path.exists() else {}

    chunking = source_manifest.get("chunking") or {"length": 700, "overlap": 80}
    chunk_len = int(chunking.get("length", 700))
    chunk_overlap = int(chunking.get("overlap", 80))

    ids: list[str] = []
    texts: list[str] = []
    is_active_list: list[bool] = []
    merchant_ids: list[str] = []
    category_codes: list[str] = []
    attributes: list[dict[str, tuple[str, ...]]] = []
    min_prices: list[int] = []
    doc_ids: list[str] = []
    ext_allowed: list[bool] = []
    doc_bodies_by_id: dict[str, list[str]] = {}
    doc_external_by_id: dict[str, bool] = {}

    if scope == "product":
        for prod in products:
            pid = str(prod["productId"])
            mid = str(prod["merchantId"])
            cat = str(prod.get("categoryCode") or "")
            attrs, min_price, spec_text = _merge_sku_attributes(prod)
            active = prod.get("status") == "PUBLISHED" and mid in active_merchants
            ids.append(pid)
            texts.append(f"{prod.get('title', '')} {cat} {prod.get('description', '')} {spec_text}".strip())
            is_active_list.append(active)
            merchant_ids.append(mid)
            category_codes.append(cat)
            attributes.append(attrs)
            min_prices.append(min_price)
            ext_allowed.append(True)
    elif scope == "knowledge":
        for doc in knowledge:
            did = str(doc["documentId"])
            vis = str(doc.get("visibility", "PUBLIC"))
            mid = doc.get("merchantId")
            merchant_ok = mid is None or str(mid) in active_merchants
            active = doc.get("status") == "PUBLISHED" and merchant_ok
            pieces = _chunk_text(str(doc.get("content", "")), length=chunk_len, overlap=chunk_overlap)
            doc_bodies_by_id[did] = pieces
            is_ext = vis == "PUBLIC"
            doc_external_by_id[did] = is_ext
            for ordinal, piece in enumerate(pieces):
                chunk_id = str(uuid5(NAMESPACE_DNS, f"{did}:{ordinal}"))
                ids.append(chunk_id)
                texts.append(f"{doc.get('title', '')} {piece}".strip())
                is_active_list.append(active)
                merchant_ids.append(str(mid or ""))
                category_codes.append(vis)
                attributes.append({})
                min_prices.append(0)
                doc_ids.append(did)
                ext_allowed.append(is_ext)
    else:
        raise ValueError(f"Unsupported Track A scope: {scope} (expected 'product' or 'knowledge')")

    # Also pre-index knowledge bodies for RAGAS context text lookup when scope == "product"
    if not doc_bodies_by_id and knowledge:
        for doc in knowledge:
            did = str(doc["documentId"])
            doc_bodies_by_id[did] = _chunk_text(str(doc.get("content", "")), length=chunk_len, overlap=chunk_overlap)
            doc_external_by_id[did] = doc.get("visibility", "PUBLIC") == "PUBLIC"

    allowed_case_ids: set[str] | None = None
    if split != "all":
        if split not in splits_map:
            raise ValueError(f"Unknown split '{split}' for dataset {dataset}")
        allowed_case_ids = set(splits_map[split])

    filtered_cases: list[dict[str, Any]] = []
    for case in cases:
        cid = case["caseId"]
        if allowed_case_ids is not None and cid not in allowed_case_ids:
            continue
        qrel = qrels_by_id.get(cid, {})
        if scope == "product" and not qrel.get("product"):
            continue
        if scope == "knowledge" and not (qrel.get("evidence") or qrel.get("document")):
            continue
        filtered_cases.append(case)

    corpus_vecs, model_tag, _ = _embed_batch(
        texts,
        dim=dim,
        embedding_mode=embedding_mode,
        embedding_base_url=embedding_base_url,
        embedding_api_key=embedding_api_key,
        embedding_model=embedding_model,
    )
    actual_dim = int(corpus_vecs.shape[1]) if corpus_vecs.ndim == 2 and corpus_vecs.shape[0] > 0 else dim
    query_texts = [str(c.get("originalQuery", "")) for c in filtered_cases]
    query_vecs, _, query_embed_total_ms = _embed_batch(
        query_texts,
        dim=actual_dim,
        embedding_mode=embedding_mode,
        embedding_base_url=embedding_base_url,
        embedding_api_key=embedding_api_key,
        embedding_model=embedding_model,
    )
    per_q_embed_ms = query_embed_total_ms / max(1, len(filtered_cases))

    queries: list[QueryItem] = []
    for idx, case in enumerate(filtered_cases):
        cid = case["caseId"]
        qrel = qrels_by_id[cid]
        if scope == "product":
            grades = {str(k): int(v) for k, v in (qrel.get("product") or {}).items()}
            constraints = case.get("constraints") or {}
            req_attrs = {str(k): str(v) for k, v in (constraints.get("requiredAttributes") or {}).items()}
            allowed_merchants = tuple(str(m) for m in (case.get("allowedMerchantIds") or ()))
            fspec = FilterSpec(
                merchant_ids=allowed_merchants,
                required_attributes=req_attrs,
                only_active=True,
                selectivity_label="real_business_product_acl",
            )
        else:
            ev_list = qrel.get("evidence") or []
            if ev_list:
                grades = {
                    str(uuid5(NAMESPACE_DNS, f"{ev['documentId']}:{ev['ordinal']}")): int(ev["grade"])
                    for ev in ev_list
                }
            else:
                grades = {}
                for did, grade in (qrel.get("document") or {}).items():
                    for ordinal in range(len(doc_bodies_by_id.get(did, []))):
                        grades[str(uuid5(NAMESPACE_DNS, f"{did}:{ordinal}"))] = int(grade)
            allowed_docs = tuple(str(d) for d in (case.get("allowedDocumentIds") or ()))
            fspec = FilterSpec(
                allowed_doc_ids=allowed_docs,
                only_active=True,
                selectivity_label="real_business_knowledge_acl",
            )
        ref_contexts: list[str] = []
        for did in qrel.get("document") or {}:
            if doc_external_by_id.get(did, False):
                ref_contexts.extend(doc_bodies_by_id.get(did, [])[:2])
        queries.append(
            QueryItem(
                query_id=cid,
                query_text=query_texts[idx],
                query_type=str(case.get("queryType") or "general"),
                filter_spec=fspec,
                relevant_grades=grades,
                vector=query_vecs[idx],
                query_embed_ms=per_q_embed_ms,
                reference_contexts=tuple(ref_contexts),
            )
        )

    sha_files = [p for p in (merchants_path, products_path, knowledge_path, cases_path, qrels_path, splits_path, manifest_path) if p.exists()]
    dataset_sha = _sha256_paths(sha_files)

    meta = CorpusMetadata(
        data_origin=DATA_ORIGIN_REAL,
        data_provenance=PROVENANCE_REAL,
        dataset_name=dataset_dir.name,
        dataset_sha256=dataset_sha,
        item_count=len(ids),
        dim=actual_dim,
        embedding_model=model_tag,
        seed=None,
        scope=scope,
        split=split,
        source_manifest={
            "datasetId": source_manifest.get("datasetId"),
            "version": source_manifest.get("version"),
            "status": source_manifest.get("status"),
            "sourceSyntheticFlag": source_manifest.get("synthetic"),
            "sourceDataOrigin": source_manifest.get("dataOrigin"),
        },
    )
    corpus = VectorCorpus(
        ids=ids,
        vectors=corpus_vecs,
        is_active=np.asarray(is_active_list, dtype=bool),
        merchant_ids=merchant_ids,
        category_codes=category_codes,
        attributes=attributes,
        min_prices=np.asarray(min_prices, dtype=np.int64),
        texts=texts,
        document_ids=doc_ids if scope == "knowledge" else None,
        external_allowed=np.asarray(ext_allowed, dtype=bool),
        source_versions=np.ones(len(ids), dtype=np.int64),
        metadata=meta,
    )
    return LoadedTrackADataset(corpus=corpus, queries=queries, metadata=meta)
