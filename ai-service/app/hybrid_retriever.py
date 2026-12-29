"""神经符号导购 v2 · Stage 2 混合检索与权限感知 RAG（取代原 reranker.py 本地词表 + engine.py 扩词表）。"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
import math, re, threading, time, unicodedata
from typing import Any

import httpx

from .config import Settings
from .egress import audit, minimized
from .http_limits import bounded_json
from .observability import failure, observed
from .provider_http import (
    DeadlineExceededError,
    build_outbound_headers,
    request_deadline_mono,
    sanitized_http_error,
    validate_outbound_url,
)
from .ranking import reciprocal_rank_contribution, reciprocal_rank_fusion, stable_top_k
from .retrieval import INTERNAL_SNIPPET, INTERNAL_TITLE, KnowledgeStore, bm25, current_knowledge_vector_meta
from .vector_backend import VectorFilterSpec, matches_structured_attributes, parse_attribute_tokens

_CONTROL_OR_SURROGATE_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]')

_DEFAULT_BOUNDED_JSON, _REAL_HTTPX_CLIENT = bounded_json, httpx.Client
_ASCII_TOKEN_RE, _CJK_SEQ_RE = re.compile(r'[a-z0-9]+(?:[.\-][a-z0-9]+)*'), re.compile(r'[\u3400-\u9fff]+')
_IP_RATING_RE = re.compile(r'(?<![a-z0-9])ip(?:x([0-9])|[0-6]([0-9]))(?![a-z0-9])', re.IGNORECASE)
_TECH_STD_RE = re.compile(r'(?<![a-z0-9])(wi-?fi|nfc|type-?c|usb-?c)(?![a-z0-9])', re.IGNORECASE)
_NEG_TECH_RE = re.compile(r'(?:不要|不用|不含|无需|不带|不支持|无|非)\s*$')
_ASCII_MODEL_TOKEN_RE = re.compile(r'(?<![A-Za-z0-9])[A-Za-z][A-Za-z0-9]{3,19}(?![A-Za-z0-9])')
_GENERIC_ENGLISH_WORDS = frozenset({'wifi', 'type', 'mini', 'plus', 'lite', 'free', 'sale', 'best', 'good', 'cheap', 'nice', 'size', 'pack', 'food', 'milk'})
_NOISE_QUERY_RE = re.compile(r'\d+(?:\.\d+)?\s*(?:元|块钱|块|以内|以下)|预算|推荐|帮我|给我|想买|购买|有没有|校内|门店|校园|超市|可以|下单|自提|哪家|能买到|请问')
_NEG_SPAN_RE = re.compile(r'(?:不要|不含|别太|别|忌|不吃|不喝)[^，,。；;！？!?\s的]{1,10}')
_CJK_GLUE_SPLIT_RE = re.compile(r'[或和与及的了着过当在把被给向对从到跟比让叫]')

class RerankerCircuitOpenError(httpx.HTTPError):
    """远端 Cross-Encoder 重排软熔断开启。"""

def _is_real_httpx_client() -> bool:
    return httpx.Client is _REAL_HTTPX_CLIENT

def resolve_rerank_url(base_url: str, *, custom_path: str = '', adapter: str = 'OPENAI_COMPAT', trusted_http_hosts: tuple[str, ...] = (), label: str = 'Reranker') -> str:
    clean_base, clean_path = (base_url or '').strip().rstrip('/'), (custom_path or '').strip()
    if clean_path:
        return validate_outbound_url(clean_base, clean_path, trusted_http_hosts=trusted_http_hosts, label=label)
    if (adapter or 'OPENAI_COMPAT').strip().upper() == 'DASHSCOPE':
        if clean_base.endswith('/text-rerank'):
            suffix = ''
        else:
            clean_base = clean_base[:-len('/compatible-mode/v1')] if clean_base.endswith('/compatible-mode/v1') else clean_base
            suffix = '/api/v1/services/rerank/text-rerank/text-rerank'
        return validate_outbound_url(clean_base, suffix, trusted_http_hosts=trusted_http_hosts, label=label)
    return validate_outbound_url(clean_base, '' if clean_base.endswith('/rerank') else '/rerank', trusted_http_hosts=trusted_http_hosts, label=label)

def build_rerank_payload(model: str, query: str, documents: list[str], *, top_n: int | None = None, adapter: str = 'OPENAI_COMPAT') -> dict[str, Any]:
    eff_top_n = len(documents) if top_n is None else max(1, min(len(documents), int(top_n)))
    if (adapter or 'OPENAI_COMPAT').strip().upper() == 'DASHSCOPE':
        return {'model': model, 'input': {'query': query, 'documents': documents}, 'parameters': {'top_n': eff_top_n, 'return_documents': False}}
    return {'model': model, 'query': query, 'documents': documents, 'top_n': eff_top_n}

def extract_rerank_results(body: Any) -> list[dict[str, Any]]:
    raw = body.get('results') if isinstance(body, Mapping) else None
    if not isinstance(raw, list) and isinstance(body, Mapping) and isinstance(body.get('output'), Mapping):
        raw = body['output'].get('results')
    if not isinstance(raw, list):
        raise ValueError('远端重排响应缺少 results 列表')
    return raw

@dataclass(frozen=True)
class RerankCandidate:
    item_id: str; title: str; text: str = ''; spec_key: str = ''; attributes: Mapping[str, str] = field(default_factory=dict)
    base_score: float = 0.0; external_allowed: bool = True; price_cent: int = 0; category: str = ''

@dataclass(frozen=True)
class RerankResult:
    item_id: str; score: float; relevance: float; source: str
    matched_terms: int = 0; title_coverage: float = 0.0; spec_coverage: float = 0.0; hard_mismatch: bool = False

def _norm(text: str) -> str:
    return unicodedata.normalize('NFKC', str(text or '')).casefold().strip()

def _extract_light_terms(text: str) -> tuple[list[str], list[str]]:
    cleaned = _NOISE_QUERY_RE.sub(' ', _NEG_SPAN_RE.sub(' ', _norm(text)))
    ascii_toks, cjk_toks = list(dict.fromkeys(_ASCII_TOKEN_RE.findall(cleaned))), []
    for raw_seq in _CJK_SEQ_RE.findall(cleaned):
        for seq in _CJK_GLUE_SPLIT_RE.split(raw_seq):
            if not seq:
                continue
            if 2 <= len(seq) <= 6 and seq not in cjk_toks:
                cjk_toks.append(seq)
            for i in range(max(0, len(seq) - 1)):
                if (bg := seq[i:i + 2]) not in cjk_toks:
                    cjk_toks.append(bg)
    return ascii_toks, cjk_toks

def _ordered_typo_ratio(query_cjk: str, title_cjk: str) -> float:
    if len(query_cjk) < 3 or len(title_cjk) < 3:
        return 0.0
    best = 0.0
    for i in range(len(query_cjk) - 2):
        win = query_cjk[i:i + 4] if i + 4 <= len(query_cjk) else query_cjk[i:i + 3]
        pos = [title_cjk.find(ch) for ch in dict.fromkeys(win) if ch in title_cjk]
        if len(win) >= 4 and len(pos) >= 3 and (max(pos) - min(pos)) <= len(win) + 1:
            best = max(best, len(pos) / len(win))
    return best

def _extract_required_tech_standards(query: str) -> tuple[int | None, tuple[str, ...]]:
    nq = _norm(query)
    ip_levels = [int(m.group(1) or m.group(2)) for m in _IP_RATING_RE.finditer(nq) if not _NEG_TECH_RE.search(nq[:m.start()])]
    stds = tuple(dict.fromkeys(m.group(1).replace('-', '') for m in _TECH_STD_RE.finditer(nq) if not _NEG_TECH_RE.search(nq[:m.start()])))
    return (max(ip_levels) if ip_levels else None), stds

class LightweightAttributeReranker:
    def rerank(
        self, query: str, candidates: Sequence[RerankCandidate], *, top_k: int | None = None,
        demand_clause: str = '', taste_keywords: Sequence[str] = (),
        attribute_filters: Mapping[str, Sequence[str]] | None = None, excluded_attributes: Mapping[str, Sequence[str]] | None = None,
    ) -> list[RerankResult]:
        if not candidates:
            return []
        focus_q = (demand_clause or query or '').strip()
        q_ascii, q_cjk = _extract_light_terms(focus_q)
        for kw in taste_keywords:
            if len(nkw := _norm(kw)) >= 2 and nkw not in q_cjk:
                q_cjk.append(nkw)
        req_ip, req_stds = _extract_required_tech_standards(query)
        q_cjk_joined = ''.join(_CJK_SEQ_RE.findall(_norm(focus_q)))
        all_terms, denom = q_ascii + q_cjk, max(1, len(q_ascii) + len(q_cjk))

        scored: list[tuple[tuple[float, int], RerankResult]] = []
        for idx, cand in enumerate(candidates):
            title_n, spec_n, body_n = _norm(cand.title), _norm(cand.spec_key), _norm(cand.text)
            attr_n = ' '.join(_norm(tok) for v in (cand.attributes or {}).values() for tok in parse_attribute_tokens(v))
            full_doc = f'{title_n} {spec_n} {attr_n} {body_n}'
            hard_mismatch = bool((attribute_filters or excluded_attributes) and not matches_structured_attributes(cand.attributes, required_attributes=attribute_filters, excluded_attributes=excluded_attributes, category_code=cand.category))
            if req_ip is not None:
                cand_ips = [int(m.group(1) or m.group(2)) for m in _IP_RATING_RE.finditer(full_doc)]
                if not cand_ips or max(cand_ips) < req_ip:
                    hard_mismatch = True
            if req_stds and any(std not in full_doc.replace('-', '') for std in req_stds):
                hard_mismatch = True

            ascii_pats = [re.compile(rf'(?<![a-z0-9]){re.escape(t)}(?![a-z0-9])') for t in q_ascii]
            title_hits = sum(1 for t in q_cjk if t in title_n) + sum(1 for p in ascii_pats if p.search(title_n))
            spec_hits = sum(1 for t in q_cjk if (t in spec_n or t in attr_n)) + sum(1 for p in ascii_pats if (p.search(spec_n) or p.search(attr_n)))
            doc_hits = sum(1 for t in q_cjk if t in full_doc) + sum(1 for p in ascii_pats if p.search(full_doc))
            title_cov, spec_cov = min(1.0, title_hits / denom), min(1.0, spec_hits / max(1, len(q_ascii) or denom))
            typo_bonus = _ordered_typo_ratio(q_cjk_joined, ''.join(_CJK_SEQ_RE.findall(title_n)))
            attr_bonus = (0.25 * sum(1 for k, vals in attribute_filters.items() if set(parse_attribute_tokens(cand.attributes.get(k))) & set(parse_attribute_tokens(vals)))) if (attribute_filters and cand.attributes) else 0.0

            raw_rel = min(1.0, 0.50 * title_cov + 0.35 * (doc_hits / denom) + 0.15 * spec_cov + 0.25 * typo_bonus + attr_bonus)
            relevance = 0.0 if hard_mismatch else round(raw_rel, 4)
            final_score = (-10.0 + cand.base_score * 0.01) if hard_mismatch else round(float(cand.base_score) + 1.4 * relevance + 0.2 * title_cov + 0.15 * spec_cov, 6)
            res = RerankResult(cand.item_id, final_score, relevance, 'LOCAL_CROSS_FEATURE', doc_hits + (1 if typo_bonus >= 0.75 else 0), round(max(title_cov, typo_bonus * 0.5), 4), round(spec_cov, 4), hard_mismatch)
            scored.append(((-res.score, idx), res))
        scored.sort(key=lambda pair: pair[0])
        ordered = [r for _, r in scored]
        return ordered if top_k is None else ordered[:top_k]

LocalCrossFeatureReranker = LightweightAttributeReranker

class CrossEncoderReranker:
    _CB_THRESHOLD, _CB_WINDOW_SECONDS, _CB_OPEN_SECONDS = 3, 30.0, 20.0

    def __init__(self, settings: Settings):
        self.settings, self.local = settings, LightweightAttributeReranker()
        self._client_lock, self._cb_lock = threading.Lock(), threading.Lock()
        self._http_client: httpx.Client | None = None
        self._failure_times: list[float] = []
        self._circuit_open_until: float = 0.0

    @property
    def remote_enabled(self) -> bool:
        return bool(self.settings.reranker_url and self.settings.reranker_key and self.settings.reranker_model)

    @property
    def circuit_open(self) -> bool:
        with self._cb_lock:
            return time.monotonic() < self._circuit_open_until

    @contextmanager
    def _client(self):
        if _is_real_httpx_client():
            with self._client_lock:
                if self._http_client is None or self._http_client.is_closed:
                    self._http_client = httpx.Client(timeout=10.0, follow_redirects=False, trust_env=False, limits=httpx.Limits(max_connections=16, max_keepalive_connections=8))
                client = self._http_client
            yield client
            return
        with httpx.Client(timeout=10.0, follow_redirects=False, trust_env=False) as client:
            yield client

    def close(self) -> None:
        with self._client_lock:
            if self._http_client is not None and not self._http_client.is_closed:
                try:
                    self._http_client.close()
                except Exception:
                    pass
            self._http_client = None

    def _record_failure(self) -> None:
        now = time.monotonic()
        with self._cb_lock:
            self._failure_times = [t for t in self._failure_times if t >= now - self._CB_WINDOW_SECONDS] + [now]
            if len(self._failure_times) >= self._CB_THRESHOLD:
                self._circuit_open_until = now + self._CB_OPEN_SECONDS
                self._failure_times.clear()

    @observed('reranker')
    def _remote_rerank_egress(self, query: str, egress_candidates: Sequence[RerankCandidate]) -> dict[str, float]:
        docs = [minimized(f'{c.title} {c.spec_key} {c.text}'.strip(), 'content') for c in egress_candidates]
        with self._cb_lock:
            if time.monotonic() < self._circuit_open_until:
                raise RerankerCircuitOpenError('远端重排服务软熔断开启')
        now = time.monotonic()
        outer_dl = request_deadline_mono.get()
        if outer_dl is not None:
            rem = outer_dl - now
            if rem <= 0.0:
                raise DeadlineExceededError('轮次截止时间已耗尽')
            eff_timeout = min(10.0, max(0.05, rem))
        else:
            eff_timeout = 10.0
        eff_deadline = now + eff_timeout
        s = self.settings
        adapter = 'DASHSCOPE' if ('dashscope.aliyuncs.com' in s.reranker_url.lower() and not s.reranker_url.rstrip('/').endswith('/rerank')) else 'OPENAI_COMPAT'
        url = resolve_rerank_url(s.reranker_url, adapter=adapter, trusted_http_hosts=s.trusted_http_hosts, label='Reranker')
        payload = build_rerank_payload(s.reranker_model, minimized(query, 'question'), docs, top_n=len(docs), adapter=adapter)
        audit(url, 'rerank', len(docs), payload)
        try:
            with self._client() as client:
                if bounded_json is _DEFAULT_BOUNDED_JSON:
                    data = bounded_json(
                        client,
                        'POST',
                        url,
                        limit=2_097_152,
                        headers=build_outbound_headers(s.reranker_key),
                        deadline=eff_deadline,
                        timeout=eff_timeout,
                        json=payload,
                    )
                else:
                    data = bounded_json(client, 'POST', url, limit=2_097_152, headers=build_outbound_headers(s.reranker_key), json=payload)
        except httpx.HTTPError as err:
            self._record_failure(); raise sanitized_http_error(err, 'reranker') from None
        except (ValueError, OSError):
            self._record_failure(); raise
        remote_scores = {
            egress_candidates[idx].item_id: float(sc)
            for item in extract_rerank_results(data) if isinstance(item, dict)
            and not isinstance((idx := item.get('index')), bool) and isinstance(idx, int) and 0 <= idx < len(egress_candidates)
            and not isinstance((sc := item.get('relevance_score', item.get('score'))), bool) and isinstance(sc, (int, float)) and math.isfinite(sc)
        }
        if not remote_scores:
            self._record_failure(); raise ValueError('远端重排未返回有效得分')
        with self._cb_lock:
            self._failure_times.clear(); self._circuit_open_until = 0.0
        return remote_scores

    def rerank(
        self, query: str, candidates: Sequence[RerankCandidate], *, top_k: int | None = None,
        demand_clause: str = '', taste_keywords: Sequence[str] = (),
        attribute_filters: Mapping[str, Sequence[str]] | None = None, excluded_attributes: Mapping[str, Sequence[str]] | None = None,
    ) -> list[RerankResult]:
        if not candidates:
            return []
        local_results = self.local.rerank(query, candidates, top_k=None, demand_clause=demand_clause, taste_keywords=taste_keywords, attribute_filters=attribute_filters, excluded_attributes=excluded_attributes)
        egress_cands = [c for c in candidates if c.external_allowed] if self.remote_enabled else []
        if not egress_cands:
            return local_results if top_k is None else local_results[:top_k]
        local_by_id, idx_map = {r.item_id: r for r in local_results}, {c.item_id: idx for idx, c in enumerate(candidates)}
        try:
            remote_scores = self._remote_rerank_egress(query, egress_cands)
        except Exception as error:
            if not getattr(error, '_observed_recorded', False):
                failure('reranker.fallback', error)
            deg = [RerankResult(r.item_id, r.score, r.relevance, 'LOCAL_FALLBACK', r.matched_terms, r.title_coverage, r.spec_coverage, r.hard_mismatch) for r in local_results]
            return deg if top_k is None else deg[:top_k]
        merged = [
            RerankResult(c.item_id, -10.0 if loc.hard_mismatch else (0.75 * remote_scores[c.item_id] + 0.25 * loc.score), max(loc.relevance, remote_scores[c.item_id]) if not loc.hard_mismatch else 0.0, 'REMOTE_RERANKER', loc.matched_terms, loc.title_coverage, loc.spec_coverage, loc.hard_mismatch)
            if (c.external_allowed and c.item_id in remote_scores) else loc
            for c in candidates if (loc := local_by_id[c.item_id])
        ]
        merged.sort(key=lambda item: (-item.score, idx_map[item.item_id]))
        return merged if top_k is None else merged[:top_k]

def build_offer_index_text(offer: Mapping[str, Any]) -> str:
    attrs = offer.get('attributes') if isinstance(offer.get('attributes'), Mapping) else {}
    attr_parts = ' '.join(tok for v in attrs.values() for tok in parse_attribute_tokens(v))
    cat = str(offer.get('categoryCode') or attrs.get('categoryCode') or '').strip()
    return ' '.join(p for p in (str(offer.get('title') or ''), str(offer.get('specKey') or ''), cat, attr_parts, str(offer.get('description') or '')) if p)

def build_offer_vector_filter(model: Any) -> VectorFilterSpec:
    attrs: dict[str, Any] = {k: (v[0] if len(v) == 1 else tuple(v)) for k, v in model.attribute_filters.items() if v}
    exc: dict[str, tuple[str, ...]] = {k: tuple(v) for k, v in model.excluded_attributes.items() if v}
    return VectorFilterSpec(scope='product', attributes=attrs, excluded_attributes=exc, max_price_cent=model.budget_cent if (model.budget_cent is not None and model.unit_quantity == 1) else None)

def filter_offers_by_structured_attributes(offers: Sequence[dict[str, Any]], model: Any) -> list[dict[str, Any]]:
    if not model.attribute_filters and not model.excluded_attributes:
        return list(offers)
    pop_keys = {k for o in offers for k in ((o.get('attributes') or {}).keys())} | ({'categoryCode', 'category'} if any(o.get('categoryCode') for o in offers) else set())
    eff_req = {k: v for k, v in model.attribute_filters.items() if k in pop_keys}
    return [o for o in offers if matches_structured_attributes(o.get('attributes'), required_attributes=eff_req, excluded_attributes=model.excluded_attributes, category_code=str(o.get('categoryCode') or '').strip())]

def hybrid_retrieve_offers(
    eligible: list[dict[str, Any]], offer_texts: list[str], product_query: str, model: Any,
    semantic_sku_ids: list[str] | None, reranker: Any, local_reranker: LightweightAttributeReranker, *, category_key_fn: Any = None,
) -> tuple[list[RerankResult], dict[str, RerankResult], float]:
    if not eligible:
        return [], {}, 0.0
    norm_q = (product_query or '').strip()
    demand_q = model.canvas_add_clause.strip() if (model.is_canvas_add and model.canvas_add_clause.strip()) else norm_q
    rankings, weights = [bm25(norm_q, offer_texts) if norm_q else []], [1.0]
    if demand_q and demand_q != norm_q and (d_hits := bm25(demand_q, offer_texts)):
        rankings.append(d_hits); weights.append(1.1)
    for branch in model.or_branches:
        if b_hits := bm25(branch, offer_texts):
            rankings.append(b_hits); weights.append(0.95)
    if model.attribute_filters and (a_hits := bm25(' '.join(t for vals in model.attribute_filters.values() for t in vals), offer_texts)):
        rankings.append(a_hits); weights.append(0.9)

    scores = reciprocal_rank_fusion(*rankings, weights=weights)
    sem_rank = {sid: r for r, sid in enumerate(semantic_sku_ids or [], 1)}
    src_ng = demand_q or norm_q
    q_ng = {src_ng[j:j + k] for k in (3, 2) for j in range(max(0, len(src_ng) - k + 1)) if all('\u3400' <= c <= '\u9fff' for c in src_ng[j:j + k])}
    for i, o in enumerate(eligible):
        if o['skuId'] in sem_rank:
            scores[i] = scores.get(i, 0.0) + reciprocal_rank_contribution(sem_rank[o['skuId']])
        if model.attribute_filters and o.get('attributes') and (mk := sum(1 for k, vals in model.attribute_filters.items() if set(parse_attribute_tokens((o.get('attributes') or {}).get(k))) & set(vals))):
            scores[i] = scores.get(i, 0.0) + 0.02 * mk
        if q_ng and (ov := sum((3 if len(g) == 3 else 1) for g in q_ng if g in str(o.get('title') or ''))):
            scores[i] = scores.get(i, 0.0) + 0.006 * ov

    pool_limit = 48 if model.price_sort_asc else 36
    if not (pool_indices := stable_top_k(scores, tie_breaker=lambda i: i, limit=pool_limit)):
        return [], {}, 0.0
    pop_keys = {k for o in eligible for k in ((o.get('attributes') or {}).keys())}
    eff_req = {k: v for k, v in model.attribute_filters.items() if k in pop_keys}
    rr_cands = [RerankCandidate(str(i), eligible[i]['title'], eligible[i].get('description', ''), eligible[i]['specKey'], eligible[i].get('attributes') or {}, scores.get(i, 0.0), True, eligible[i]['priceCent'], category_key_fn(eligible[i]) if callable(category_key_fn) else str(eligible[i].get('categoryCode') or '')) for i in pool_indices]
    rerank_fn = reranker.rerank if isinstance(reranker, CrossEncoderReranker) else local_reranker.rerank
    t0 = time.perf_counter()
    rerank_results = rerank_fn(norm_q, rr_cands, top_k=pool_limit, demand_clause=demand_q, attribute_filters=eff_req, excluded_attributes=model.excluded_attributes)
    rerank_ms = (time.perf_counter() - t0) * 1000.0
    rerank_map = {eligible[int(r.item_id)]['skuId']: r for r in rerank_results}
    if rerank_results:
        if all(r.hard_mismatch for r in rerank_results):
            return [], rerank_map, rerank_ms
        top_rr = rerank_results[0]
        if not semantic_sku_ids and not eff_req:
            if top_rr.relevance <= 0.06 and top_rr.spec_coverage == 0.0 and top_rr.title_coverage < 0.14 and top_rr.matched_terms <= 1 and re.search(r'[\u3400-\u9fff]{2,}', demand_q or norm_q):
                return [], rerank_map, rerank_ms
        elif (spec_models := [tok.lower() for tok in _ASCII_MODEL_TOKEN_RE.findall(norm_q) if tok.lower() not in _GENERIC_ENGLISH_WORDS]) and top_rr.relevance <= 0.02 and top_rr.matched_terms == 0 and top_rr.title_coverage == 0.0:
            if not any(tok in ' '.join(offer_texts[int(r.item_id)].lower() for r in rerank_results[:6]) for tok in spec_models):
                return [], rerank_map, rerank_ms
    return [r for r in rerank_results if not r.hard_mismatch], rerank_map, rerank_ms

def reconcile_citations(raw_evidence: Any, *, allowed_ids: set[str], egress_ids: set[str]) -> list[dict[str, Any]]:
    if not isinstance(raw_evidence, list) or not allowed_ids:
        return []
    reconciled, seen = [], set()
    for item in raw_evidence:
        if not isinstance(item, dict) or not isinstance((doc_id := item.get('documentId')), str) or doc_id not in allowed_ids:
            continue
        if (key := (doc_id, str(item.get('chunkId')) if item.get('chunkId') is not None else '')) in seen:
            continue
        seen.add(key)
        is_pub, entry = doc_id in egress_ids, dict(item)
        entry['title'] = _CONTROL_OR_SURROGATE_RE.sub('', item.get('title', '')) if (is_pub and isinstance(item.get('title'), str)) else INTERNAL_TITLE
        entry['snippet'] = _CONTROL_OR_SURROGATE_RE.sub('', item.get('snippet', '')) if (is_pub and isinstance(item.get('snippet'), str)) else INTERNAL_SNIPPET
        reconciled.append(entry)
    return reconciled

def retrieve_authorized_knowledge(
    store: Any, query: str, allowed_list: list[str], allowed_set: set[str], egress_set: set[str],
    *, needs_full_knowledge: bool = True, external_ids_provided: bool = False,
) -> tuple[list[dict[str, Any]], str, float, dict[str, Any]]:
    t0 = time.perf_counter()
    kwargs: dict[str, Any] = {'external_document_ids': sorted(egress_set) if external_ids_provided else None}
    if not needs_full_knowledge and isinstance(store, KnowledgeStore):
        kwargs['_strategy'] = 'sparse'
    raw_ev, r_mode = store.search(query, allowed_list, 6, **kwargs)
    return reconcile_citations(raw_ev, allowed_ids=allowed_set, egress_ids=egress_set), r_mode, (time.perf_counter() - t0) * 1000.0, current_knowledge_vector_meta(store)
