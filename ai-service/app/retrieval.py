"""无状态知识库混合检索（BM25 + 双模式向量 Exact/Milvus + RRF）。

彻底移除进程内 SQLite：
1. 知识分片正文与向量唯一权威事实源为 MySQL `ai_knowledge_chunk`（只读加载，单测/评测可注入 `MemoryVectorSource`）。
2. 内部文档（`external_allowed=False`）物理零外发双重拦截：强制仅使用 `local-char-ngram-v1` 与本地精确检索，绝不调用外部 Embedding API、绝不写入 Milvus。
3. 严格执行 `VECTOR_MILVUS_FAILURE_POLICY=fail_fast|fallback_to_exact` 显式故障与前置校验降级，输出标准 `VectorMeta`。
"""
from __future__ import annotations

from collections import Counter, OrderedDict
from contextvars import ContextVar
import dataclasses
import hashlib
import json
import logging
import math
import re
import threading
import time
from typing import Any
import uuid

import httpx

from .config import Settings
from .egress import audit, minimized
from .http_limits import bounded_json
from .milvus_rest import MilvusRestError
from .observability import (
    counts,
    failure,
    format_structured_log,
    lock,
    observed,
    record_vector_fallback,
    record_vector_search,
)
from .provider import Provider
from .ranking import reciprocal_rank_fusion, stable_top_k
from .retrieval_cache import RetrievalCache
from .vector_backend import (
    LOCAL_INTERNAL_DIM,
    LOCAL_INTERNAL_MODEL,
    DualModeVectorRuntime,
    FallbackReadiness,
    KnowledgeChunkRow,
    MemoryVectorSource,
    MilvusVectorBackend,
    MySqlReadOnlyVectorSource,
    VectorBackendUnavailableError,
    VectorFilterSpec,
    VectorMeta,
    VectorValidationError,
    classify_embedding_error,
    normalize_and_encode_f32,
    versioned_collection_name,
)

_logger = logging.getLogger("uvicorn.error")

# 未获服务端外发许可的文档只回传受控标识；原文与标题留在检索服务内。
INTERNAL_TITLE = "内部资料"
INTERNAL_SNIPPET = "内部资料来源，原文片段不公开展示"

_last_knowledge_vector_meta: ContextVar[dict[str, Any] | None] = ContextVar("_last_knowledge_vector_meta", default=None)

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9_]+")
_CJK_SEQ_RE = re.compile(r"[\u3400-\u9fff]+")
_LEADING_CJK_RE = re.compile(r"[\u3400-\u9fff]+")
_CLAUSE_SPLIT_RE = re.compile(r"[，,。；;！？!?\n]+")
_TURN_SPLIT_RE = re.compile(r"(?<=[？?。！!])\s+")
_PASSAGE_SENT_SPLIT_RE = re.compile(r"[。；;！？!?\n]+")
_DOC_HEADER_ECHO_RE = re.compile(r"^(?:\s*【[^】]{1,40}】\s*)*(?:\s*《[^》]{1,80}》\s*)?")
_SECTION_HEADING_RE = re.compile(
    r"(?:^|[\s。；;！？!?])("
    r"第[一二三四五六七八九十百\d]+[条章节款项]\s*[^：:\n。；;]{2,48}"
    r"|[一二三四五六七八九十]+、[^：:\n。；;]{2,48}"
    r")[：:]"
    r"|(?:^|\n)#{1,4}\s+([^\n]{2,64})"
)
_GENERIC_SUBJECT_PREFIX_RE = re.compile(r"^(?:校园|全站|平台|学生|智能|通用|系统|内部|商户|门店|后台|运营|风控)")
_SERVICE_FOCUS_RE = re.compile(
    r"规则|规定|政策|须知|说明|流程|办法|细则|规范|指南|标准|质保|保修|换新|调换|退换|退款|退货|售后|"
    r"自提|取货|代领|代取|延时|核销|分单|拆单|不同门店|跨店|多门店|营业|配送|快递|邮寄|支付|付款|发票|"
    r"限电|功率|用电|温控|保质|仲裁|风控|举证|隐私|不外发|条件|要求|限制|时限|时间|费用|"
    r"顺便|另外|请问|怎么|如何|怎样|多久|几点|多少|在哪|哪里|位置|地址|能否|是否|能不能|可以吗|吗$|呢$"
)
_PURE_KNOWLEDGE_CLAUSE_RE = re.compile(
    r"请问|多久|过期|失效|怎么规定|什么规定|怎么算|怎么走|怎么处理|怎么执行|"
    r"有这回事|支持吗|能不能用|是否合规|合不合规|怎么写|怎么界定|是不是|听说|求证|赔付|赔偿"
)
_KNOWLEDGE_NOISE_PHRASES = (
    "请问", "一下", "帮我", "给我", "顺便", "另外", "同时", "问下", "查下", "确认下", "看看",
    "怎么", "如何", "怎样", "什么", "哪些", "有没有", "能不能", "可以", "是否", "能否",
    "如果", "的话", "就是", "这个", "那个", "这些", "那些", "以及", "或者", "还有", "但是", "不过",
)
_SHOPPING_CLAUSE_HINT_RE = re.compile(
    r"预算|元以内|块钱|想买|要买|帮我买|帮我挑|帮我选|帮我配|搭配买|想入|"
    r"买\s*(?:\d+|[一二两三四五六七八九十]+)\s*[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对枚盏筒]|"
    r"来[一二两三四五六七八九十\d]|对比|比一下|比比|求推荐|帮我推荐|推荐[一几]|"
    r"有没有.{1,25}(?:东西|穿戴|用品|款式)|\d+\s*[元块](?:以内|以下|之内|左右|整)?"
)
_DOC_ID_FORBIDDEN_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff\s"\'\\;]|--|/\*|\*/')


def current_knowledge_vector_meta(store: Any = None) -> dict[str, Any]:
    """获取当前请求上下文最近一次知识检索的 `VectorMeta`；若本轮未触发知识检索则返回配置态基线。"""
    val = _last_knowledge_vector_meta.get()
    if isinstance(val, dict):
        return dict(val)
    if store is not None and hasattr(store, "default_vector_meta"):
        return store.default_vector_meta()
    return VectorMeta(
        configured_backend="exact",
        effective_backend="exact",
        index_type="NONE",
        embedding_model=LOCAL_INTERNAL_MODEL,
        embedding_dim=LOCAL_INTERNAL_DIM,
        degraded=False,
        degrade_reason=None,
        fallback_validated=False,
        vector_count_scanned=0,
        latency_ms=0,
    ).to_dict()


def tokens(text: str) -> list[str]:
    text = text.lower()
    words = _ASCII_TOKEN_RE.findall(text)
    for seq in _CJK_SEQ_RE.findall(text):
        words.extend(seq)
        words.extend(seq[i : i + 2] for i in range(len(seq) - 1))
    return words


def _phrase_tokens(text: str) -> Counter[str]:
    """提取多字符词项（CJK 二元组与 >=2 字符 ASCII/数字词），过滤单字噪声同时避免 3-gram 重复放大长词。"""
    lowered = text.lower()
    bag: Counter[str] = Counter()
    for word in _ASCII_TOKEN_RE.findall(lowered):
        if len(word) >= 2:
            bag[word] += 1
    for seq in _CJK_SEQ_RE.findall(lowered):
        seq_len = len(seq)
        if seq_len < 2:
            continue
        for i in range(seq_len - 1):
            bag[seq[i : i + 2]] += 1
    return bag


def _extract_section_headings(body: str) -> str:
    """提取分片正文中的结构化章节/条款标题（第X条…：/一、…：/Markdown # 标题）。"""
    headings: list[str] = []
    for match in _SECTION_HEADING_RE.finditer(body or ""):
        heading = (match.group(1) or match.group(2) or "").strip()
        if heading:
            headings.append(heading)
    return " ".join(headings)


def _strip_doc_header_echo(body: str) -> str:
    """剥离首片开头重复回显的文档级横幅与书名号总标题，避免 ord0 重复累计文档总标题而压制深层精准条款。"""
    stripped = _DOC_HEADER_ECHO_RE.sub("", body or "", count=1).strip()
    return stripped if stripped else (body or "")


def _is_shopping_clause(clause: str) -> bool:
    if _PURE_KNOWLEDGE_CLAUSE_RE.search(clause):
        return False
    return bool(_SHOPPING_CLAUSE_HINT_RE.search(clause))


def _extract_service_focus_query(query: str) -> str:
    """在“购物+规则”混合提问中提取规则/服务聚焦子句；纯知识问答返回空串以保持全句语义完整。"""
    clauses = [part.strip() for part in _CLAUSE_SPLIT_RE.split(query) if part.strip()]
    if len(clauses) < 2 or not any(_is_shopping_clause(c) for c in clauses):
        return ""
    focus_clauses = [c for c in clauses if _SERVICE_FOCUS_RE.search(c) and not _is_shopping_clause(c)]
    if not focus_clauses or len(focus_clauses) >= len(clauses):
        return ""
    return " ".join(focus_clauses)


def _query_phrase_weights(query: str) -> dict[str, float]:
    """为知识检索生成多字词项权重：混合提问聚焦规则子句，多轮改写对最新追问施加温和近因加权。"""
    cleaned = query.lower()
    for noise in _KNOWLEDGE_NOISE_PHRASES:
        cleaned = cleaned.replace(noise, " ")
    base_counts = _phrase_tokens(cleaned)
    if not base_counts:
        return {}

    focus_query = _extract_service_focus_query(query)
    if focus_query:
        focus_text = focus_query.lower()
        for noise in _KNOWLEDGE_NOISE_PHRASES:
            focus_text = focus_text.replace(noise, " ")
        focus_terms = set(_phrase_tokens(focus_text))
        if focus_terms:
            weights = {term: (3.0 if term in focus_terms else 0.30) for term in base_counts}
            for term in focus_terms:
                weights.setdefault(term, 3.0)
            return weights

    turns = [t.strip() for t in _TURN_SPLIT_RE.split(query.strip()) if t.strip()]
    if len(turns) >= 2 and len(turns[-1]) >= 6:
        latest_text = turns[-1].lower()
        for noise in _KNOWLEDGE_NOISE_PHRASES:
            latest_text = latest_text.replace(noise, " ")
        latest_terms = set(_phrase_tokens(latest_text))
        if latest_terms:
            weights = {term: (2.05 if term in latest_terms else 0.60) for term in base_counts}
            for term in latest_terms:
                weights.setdefault(term, 2.05)
            return weights

    return {term: 1.0 for term in base_counts}


def _discover_doc_subjects(rows: list[dict[str, Any]]) -> tuple[dict[str, str], tuple[str, ...]]:
    """从已授权文档标题中自动聚类出独立实体/门店主体名称，用于消解跨主体引用干扰（严格限于已授权集合）。"""
    doc_titles: dict[str, str] = {}
    for r in rows:
        did = r["doc_id"]
        if did not in doc_titles:
            doc_titles[did] = (r.get("title") or "").strip()
    n_docs = len(doc_titles)
    if n_docs < 4:
        return {}, ()
    clean_titles: dict[str, str] = {}
    for did, title in doc_titles.items():
        clean_titles[did] = _DOC_HEADER_ECHO_RE.sub("", title, count=1).strip() or title
    prefix_docs: dict[str, set[str]] = {}
    for did, title in clean_titles.items():
        m = _LEADING_CJK_RE.match(title)
        if not m:
            continue
        lead = m.group(0)
        max_len = min(8, len(lead))
        for length in range(4, max_len + 1):
            prefix_docs.setdefault(lead[:length], set()).add(did)
    max_entity_docs = max(4, int(n_docs * 0.16))
    global_prefixes = {
        p for p, dids in prefix_docs.items() if len(dids) > max_entity_docs or _GENERIC_SUBJECT_PREFIX_RE.match(p)
    }
    candidates = {
        p: dids
        for p, dids in prefix_docs.items()
        if 2 <= len(dids) <= max_entity_docs and not any(p.startswith(gp) for gp in global_prefixes)
    }
    if not candidates:
        return {}, ()
    maximal: dict[str, set[str]] = {}
    for p, dids in sorted(candidates.items(), key=lambda kv: (-len(kv[0]), kv[0])):
        if any(long_p.startswith(p) and long_dids == dids for long_p, long_dids in maximal.items()):
            continue
        maximal[p] = dids
    merged: dict[str, set[str]] = {}
    for p, dids in sorted(maximal.items(), key=lambda kv: (len(kv[0]), kv[0])):
        if any(p.startswith(parent_p) and dids < parent_dids for parent_p, parent_dids in merged.items()):
            continue
        merged[p] = dids
    subjects = tuple(sorted(merged.keys(), key=lambda s: (-len(s), s)))
    doc_to_subject: dict[str, str] = {}
    for did, title in doc_titles.items():
        for subj in subjects:
            if subj in title:
                doc_to_subject[did] = subj
                break
    return doc_to_subject, subjects


def _match_queried_subjects(query: str, subjects: tuple[str, ...]) -> set[str]:
    if not query or not subjects:
        return set()
    matched: set[str] = set()
    for subj in subjects:
        if subj in query:
            matched.add(subj)
        elif len(subj) >= 5 and re.search(re.escape(subj[:2]) + r"[\u3400-\u9fff]{0,2}" + re.escape(subj[-2:]), query):
            matched.add(subj)
    return matched


def local_vector(text: str, size: int = LOCAL_INTERNAL_DIM) -> list[float]:
    values = [0.0] * size
    for token, count in Counter(tokens(text)).items():
        digest = hashlib.sha256(token.encode()).digest()
        values[int.from_bytes(digest[:4], "big") % size] += (1 if digest[4] & 1 else -1) * (1 + math.log(count))
    norm = math.sqrt(sum(x * x for x in values)) or 1.0
    return [v / norm for v in values]


def bm25(query: str, texts: list[str], *, _prepared: list[tuple[Counter[str], int]] | None = None) -> list[tuple[int, float]]:
    if _prepared is not None:
        if not _prepared:
            return []
        documents = [item[0] for item in _prepared]
        lengths = [item[1] for item in _prepared]
    else:
        if not texts:
            return []
        documents = [Counter(tokens(t)) for t in texts]
        lengths = [sum(d.values()) for d in documents]
    doc_count = len(documents)
    avg = sum(lengths) / doc_count or 1
    terms = set(tokens(query))
    scores: list[tuple[int, float]] = []
    if not terms:
        return []
    idfs = {t: math.log(1 + (doc_count - df + 0.5) / (df + 0.5)) for t in terms for df in (sum(t in d for d in documents),)}
    for i, d in enumerate(documents):
        score = 0.0
        denom_base = 1.2 * (0.25 + 0.75 * lengths[i] / avg)
        for term, idf in idfs.items():
            count = d.get(term, 0)
            if count:
                score += idf * count * 2.2 / (count + denom_base)
        if score > 0:
            scores.append((i, score))
    return sorted(scores, key=lambda s: (-s[1], s[0]))


def chunks(text: str, length: int = 700, overlap: int = 80) -> list[str]:
    normalized = text.replace("\x00", "").strip()
    if not normalized or len(normalized) > 100000:
        raise ValueError("文档文字须为1至100000字符")
    return [normalized[i : i + length] for i in range(0, len(normalized), length - overlap)]


def _apply_doc_diversity_damping(
    scores: dict[int, float],
    rows: list[dict[str, Any]],
    *,
    full_score_chunks_per_doc: int = 2,
    third_chunk_factor: float = 0.95,
    extra_chunk_step: float = 0.84,
) -> dict[int, float]:
    """混合检索多文档覆盖阻尼：同文档前 2 片保留全额得分，第 3 片温和阻尼、第 4+ 片渐进衰减。"""
    if not scores:
        return scores
    ordered = stable_top_k(scores, tie_breaker=lambda i: rows[i]["id"])
    seen_per_doc: dict[str, int] = {}
    damped: dict[int, float] = {}
    for idx in ordered:
        doc_id = rows[idx]["doc_id"]
        seen = seen_per_doc.get(doc_id, 0)
        seen_per_doc[doc_id] = seen + 1
        if seen < full_score_chunks_per_doc:
            damped[idx] = scores[idx]
        else:
            extra = seen - full_score_chunks_per_doc
            factor = third_chunk_factor * (extra_chunk_step**extra)
            damped[idx] = scores[idx] * factor
    return damped


def _validate_doc_id(doc_id: str) -> str:
    if not isinstance(doc_id, str) or not 1 <= len(doc_id) <= 64 or _DOC_ID_FORBIDDEN_RE.search(doc_id):
        raise ValueError("知识文档 ID 包含非法字符")
    return doc_id


class KnowledgeStore:
    _CHUNK_CACHE_MAX = 4096

    def __init__(
        self,
        settings: Settings,
        *,
        milvus_client: Any = None,
        vector_runtime: DualModeVectorRuntime | None = None,
        vector_source: MemoryVectorSource | MySqlReadOnlyVectorSource | None = None,
    ):
        self.settings = settings
        self.provider = Provider(settings)
        self.iui_provider: Provider | None = None
        if settings.iui_llm_provider and settings.iui_llm_url and settings.iui_llm_key and settings.iui_llm_model:
            iui_settings = dataclasses.replace(
                settings,
                llm_url=settings.iui_llm_url,
                llm_key=settings.iui_llm_key,
                llm_model=settings.iui_llm_model,
            )
            self.iui_provider = Provider(iui_settings)
        from .hybrid_retriever import CrossEncoderReranker

        self.reranker = CrossEncoderReranker(settings)
        self.lock = threading.RLock()
        self._delete_epoch: dict[str, int] = {}
        self._deleting: dict[str, int] = {}
        self._owns_runtime = vector_runtime is None
        self.runtime = vector_runtime or DualModeVectorRuntime(
            settings,
            vector_source=vector_source,
            knowledge_milvus_client=milvus_client,
        )
        if milvus_client is not None and vector_runtime is not None:
            self.runtime.knowledge_milvus.set_client(milvus_client)
        self._chunk_cache_lock = threading.Lock()
        self._doc_titles_cache: list[tuple[str, str]] | None = None
        self._retrieval_cache = RetrievalCache()
        self._meta_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._subject_cache: OrderedDict[tuple[int, tuple[str, ...]], tuple[dict[str, str], tuple[str, ...]]] = OrderedDict()
        self._chunk_cache: OrderedDict[
            tuple[str, int, str, str, str],
            tuple[
                Counter[str], int, str,
                Counter[str], int, Counter[str], int, Counter[str], int, tuple[frozenset[str], ...],
            ],
        ] = OrderedDict()
        self._exact_invalidation_cb = self._on_exact_delta_invalidated
        self.runtime.exact.add_invalidation_callback(self._exact_invalidation_cb)

    def _on_exact_delta_invalidated(self, _products_changed: bool, chunks_changed: bool) -> None:
        if chunks_changed:
            self._retrieval_cache.invalidate()

    @property
    def vector_source(self) -> MemoryVectorSource | MySqlReadOnlyVectorSource:
        return self.runtime.source

    @property
    def _milvus_client(self) -> Any:
        return self.runtime.knowledge_milvus.get_client()

    @_milvus_client.setter
    def _milvus_client(self, client: Any) -> None:
        self.runtime.knowledge_milvus.set_client(client)

    @property
    def vector_backend(self) -> str:
        return self.settings.vector_backend

    @property
    def knowledge_collection(self) -> str:
        return self.settings.resolved_knowledge_collection

    def _milvus_connect(self) -> Any:
        return self.runtime.knowledge_milvus.connect()

    def _provider_model_tag(self) -> str:
        raw = getattr(self.provider, "model_tag", LOCAL_INTERNAL_MODEL)
        return str(raw).strip() if isinstance(raw, str) and raw.strip() else LOCAL_INTERNAL_MODEL

    def _provider_vector_mode(self) -> str:
        raw = getattr(self.provider, "vector_mode", "LOCAL_CHAR_NGRAM_DEMO")
        return str(raw).strip() if isinstance(raw, str) and raw.strip() else "LOCAL_CHAR_NGRAM_DEMO"

    def resolved_physical_knowledge_collection(self) -> str:
        emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
        model_tag = self._provider_model_tag()
        dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=model_tag)
        return versioned_collection_name(self.knowledge_collection, model_tag, dim)

    def default_vector_meta(self, *, index_type: str = "NONE") -> dict[str, Any]:
        emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
        model_tag = self._provider_model_tag() if emb_cfg else LOCAL_INTERNAL_MODEL
        dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=model_tag)
        cfg = self.vector_backend
        return VectorMeta(
            configured_backend=cfg,
            effective_backend=cfg,
            index_type=index_type,
            embedding_model=model_tag,
            embedding_dim=dim,
            degraded=False,
            degrade_reason=None,
            fallback_validated=False,
            vector_count_scanned=0,
            latency_ms=0,
        ).to_dict()

    def ping_storage(self) -> bool:
        return self.runtime.source.ping()

    def close(self) -> None:
        self.runtime.exact.remove_invalidation_callback(self._exact_invalidation_cb)
        self._retrieval_cache.clear()
        with self._chunk_cache_lock:
            self._chunk_cache.clear()
            self._subject_cache.clear()
            self._meta_cache.clear()
            self._doc_titles_cache = None
        if self._owns_runtime:
            self.runtime.close()
        else:
            self.runtime.knowledge_milvus.close()
        if hasattr(self, "reranker") and self.reranker is not None:
            self.reranker.close()
        if hasattr(self.provider, "close"):
            self.provider.close()

    def _evict_doc_cache(self, doc_id: str | None = None) -> None:
        with self._chunk_cache_lock:
            if doc_id is None:
                self._chunk_cache.clear()
            else:
                stale = [k for k in self._chunk_cache if k[0].startswith(doc_id + ":") or k[0] == doc_id]
                for k in stale:
                    self._chunk_cache.pop(k, None)
            self._subject_cache.clear()
            self._meta_cache.clear()
            self._doc_titles_cache = None

    def list_doc_titles(self) -> list[tuple[str, str]]:
        """返回 (doc_id, title) 内存缓存快照；index/upsert/delete 自动失效。"""
        with self._chunk_cache_lock:
            cached = self._doc_titles_cache
        if cached is not None:
            return cached
        snapshot = self.runtime.source.list_doc_titles()
        with self._chunk_cache_lock:
            self._doc_titles_cache = snapshot
        return snapshot

    def _chunk_features(
        self,
        row: dict[str, Any],
    ) -> tuple[
        Counter[str], int, str,
        Counter[str], int, Counter[str], int, Counter[str], int, tuple[frozenset[str], ...],
    ]:
        """缓存分片分词频次、内容哈希及标题/章节小标题/正文/句级短语特征。"""
        key = (row["id"], row["document_version"], row["model"], row["title"], row["body"])
        with self._chunk_cache_lock:
            cached = self._chunk_cache.get(key)
            if cached is not None:
                self._chunk_cache.move_to_end(key)
                return cached
        body_text = row["body"]
        stripped_body = _strip_doc_header_echo(body_text)
        term_counts = Counter(tokens(row["title"] + " " + body_text))
        term_len = sum(term_counts.values())
        content_hash = row.get("content_hash") or hashlib.sha256(body_text.encode("utf-8")).hexdigest()
        body_phrases = _phrase_tokens(stripped_body)
        body_phrase_len = sum(body_phrases.values())
        title_phrases = _phrase_tokens(row["title"])
        title_phrase_len = sum(title_phrases.values())
        heading_phrases = _phrase_tokens(_extract_section_headings(body_text))
        heading_phrase_len = sum(heading_phrases.values())
        sentence_phrases = tuple(
            frozenset(_phrase_tokens(sent))
            for sent in _PASSAGE_SENT_SPLIT_RE.split(stripped_body)
            if sent.strip()
        )
        entry = (
            term_counts, term_len, content_hash,
            body_phrases, body_phrase_len, title_phrases, title_phrase_len,
            heading_phrases, heading_phrase_len, sentence_phrases,
        )
        with self._chunk_cache_lock:
            self._chunk_cache[key] = entry
            self._chunk_cache.move_to_end(key)
            while len(self._chunk_cache) > self._CHUNK_CACHE_MAX:
                self._chunk_cache.popitem(last=False)
        return entry

    @staticmethod
    def _phrase_specificity_ranking(
        query: str,
        rows: list[dict[str, Any]],
        features: list[tuple[Any, ...]],
        candidate_indices: list[int],
        *,
        entity_terms: set[str] | None = None,
    ) -> list[tuple[int, float]]:
        """BM25F 分片级精排：融合正文、章节小标题、文档标题与局部窗口覆盖度。"""
        if not candidate_indices:
            return []
        q_weights = _query_phrase_weights(query)
        if not q_weights:
            return []
        if entity_terms:
            q_weights = {term: (w * 0.48 if term in entity_terms else w) for term, w in q_weights.items()}
        doc_count = len(rows)
        avg_body_len = (sum(f[4] for f in features) / doc_count) or 1.0
        avg_title_len = (sum(f[6] for f in features) / doc_count) or 1.0
        heading_lens = [f[8] for f in features if f[8] > 0]
        avg_heading_len = (sum(heading_lens) / len(heading_lens)) if heading_lens else 12.0
        idfs: dict[str, float] = {}
        for term in q_weights:
            df = sum(1 for f in features if term in f[3] or term in f[5])
            if df > 0:
                idfs[term] = math.log(1.0 + (doc_count - df + 0.5) / (df + 0.5))
        if not idfs:
            return []
        weighted_idfs = {term: q_weights[term] * idf for term, idf in idfs.items()}
        prelim: list[tuple[int, float, set[str]]] = []
        for i in candidate_indices:
            body_bag, body_len = features[i][3], features[i][4]
            title_bag, title_len = features[i][5], features[i][6]
            heading_bag, heading_len = features[i][7], features[i][8]

            denom_body = 1.2 * (0.25 + 0.75 * body_len / avg_body_len)
            denom_title = 1.2 * (0.35 + 0.65 * title_len / avg_title_len)
            denom_heading = 1.2 * (0.35 + 0.65 * heading_len / avg_heading_len) if heading_len > 0 else 1.2

            body_score, title_score, heading_score, unique_body_idf = 0.0, 0.0, 0.0, 0.0
            matched_body_terms: set[str] = set()
            for term, w_idf in weighted_idfs.items():
                b_tf = body_bag.get(term, 0)
                t_tf = title_bag.get(term, 0)
                h_tf = heading_bag.get(term, 0)
                if b_tf:
                    body_score += w_idf * (b_tf * 2.2) / (b_tf + denom_body)
                if h_tf:
                    heading_score += w_idf * (h_tf * 2.2) / (h_tf + denom_heading)
                if t_tf:
                    title_score += w_idf * (t_tf * 2.2) / (t_tf + denom_title)
                if b_tf or h_tf:
                    unique_body_idf += w_idf
                    matched_body_terms.add(term)

            base_total = body_score + 0.34 * heading_score + 1.05 * title_score + 0.30 * unique_body_idf
            if base_total > 0.0:
                prelim.append((i, base_total, matched_body_terms))

        if not prelim:
            return []
        prelim.sort(key=lambda item: (-item[1], rows[item[0]]["id"]))
        scored: list[tuple[int, float]] = []
        for idx_p, (i, base_total, matched_body_terms) in enumerate(prelim):
            best_window_idf = 0.0
            if idx_p < 32 and len(matched_body_terms) >= 2:
                sent_sets = features[i][9]
                if sent_sets:
                    n_sent = len(sent_sets)
                    for s_idx in range(n_sent):
                        window_terms = sent_sets[s_idx]
                        if s_idx + 1 < n_sent:
                            window_terms = window_terms | sent_sets[s_idx + 1]
                        hits = matched_body_terms & window_terms
                        if hits:
                            win_score = sum(weighted_idfs[t] for t in hits)
                            if win_score > best_window_idf:
                                best_window_idf = win_score
            scored.append((i, base_total + 0.35 * best_window_idf))
        scored.sort(key=lambda item: (-item[1], rows[item[0]]["id"]))
        return scored[:30]

    def _embed_knowledge_pieces(self, pieces: list[str], *, external_allowed: bool) -> tuple[str, list[list[float]]]:
        """内部知识零外发双重拦截第 1 道硬闸门：`external_allowed=False` 强制走本地 `local-char-ngram-v1`，物理零调用远端 Provider。"""
        if not external_allowed:
            return LOCAL_INTERNAL_MODEL, [local_vector(p) for p in pieces]
        model = self._provider_model_tag()
        emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
        try:
            if MilvusVectorBackend._client_accepts_kwarg(self.provider.embed, "input_type"):
                vectors = self.provider.embed(pieces, input_type="passage")
            else:
                vectors = self.provider.embed(pieces)
        except VectorValidationError:
            raise
        except Exception as err:
            raise VectorBackendUnavailableError(
                classify_embedding_error(err),
                "知识分片向量嵌入不可用",
                retryable=True,
            ) from None
        if (
            not emb_cfg
            and model == LOCAL_INTERNAL_MODEL
            and vectors
            and all(all(float(x) == 0.0 for x in v) for v in vectors)
        ):
            vectors = [local_vector(p) for p in pieces]
        if vectors:
            self.runtime.record_observed_dim(model, len(vectors[0]))
        return model, vectors

    @observed("vector.knowledge.chunk_embed")
    def chunk_embed(
        self,
        doc_id: str,
        title: str,
        text: str,
        *,
        version: int = 1,
        external_allowed: bool = False,
    ) -> dict[str, Any]:
        """无状态知识切片与 float32 L2 归一化向量编码（Python 零写库，返回给 Java 落库 `ai_knowledge_chunk`）。"""
        safe_doc_id = _validate_doc_id(doc_id)
        if isinstance(version, bool) or not isinstance(version, int) or version < 1:
            raise ValueError("文档版本无效")
        clean_title = (title or "").replace("\x00", "").strip()
        if not clean_title or len(clean_title) > 120:
            raise ValueError("文档标题长度须为1至120字符")
        pieces = chunks(text)
        model, vectors = self._embed_knowledge_pieces(pieces, external_allowed=bool(external_allowed))
        if len(vectors) != len(pieces) or not vectors:
            raise VectorBackendUnavailableError("EMBEDDING_UPSTREAM_ERROR", "向量嵌入返回分片数量不匹配", retryable=True)
        dim = len(vectors[0])
        out_chunks: list[dict[str, Any]] = []
        for ordinal, (body, vec) in enumerate(zip(pieces, vectors)):
            if len(vec) != dim:
                raise VectorBackendUnavailableError("EMBEDDING_UPSTREAM_ERROR", "向量维度不一致", retryable=True)
            _, b64, raw_norm, _ = normalize_and_encode_f32(vec)
            chunk_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"{safe_doc_id}:{ordinal}"))
            content_hash = hashlib.sha256(body.encode("utf-8")).hexdigest()
            out_chunks.append(
                {
                    "chunkId": chunk_id,
                    "ordinal": ordinal,
                    "title": clean_title,
                    "body": body,
                    "contentHash": content_hash,
                    "vectorBase64": b64,
                    "vectorNorm": raw_norm,
                }
            )
        return {
            "documentId": safe_doc_id,
            "documentVersion": version,
            "embeddingModel": model,
            "embeddingDim": dim,
            "encoding": "float32_le_l2norm_base64",
            "chunks": out_chunks,
        }

    @observed("vector.knowledge.upsert")
    def upsert_knowledge_vectors(
        self,
        *,
        embedding_model: str,
        embedding_dim: int,
        items: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """将 Java 已写入 MySQL 的公开知识切片向量同步至 Milvus 并刷新 Exact 热缓存；严禁 `externalAllowed=false` 切片进入。"""
        clean_model = (embedding_model or "").strip()
        if not clean_model or len(clean_model) > 128:
            raise VectorValidationError("embeddingModel 无效")
        if isinstance(embedding_dim, bool) or not isinstance(embedding_dim, int) or not 1 <= embedding_dim <= 8192:
            raise VectorValidationError("embeddingDim 无效")
        if clean_model == LOCAL_INTERNAL_MODEL:
            raise VectorValidationError("内部本地字符向量切片禁止外发同步")

        from .vector_backend import decode_f32_base64

        parsed_rows: list[KnowledgeChunkRow] = []
        touched_docs: set[str] = set()
        for raw in items:
            if not isinstance(raw, dict):
                raise VectorValidationError("知识切片条目无效")
            if not bool(raw.get("externalAllowed", True)):
                raise VectorValidationError("内部知识切片禁止外发同步")
            doc_id = _validate_doc_id(str(raw.get("documentId") or ""))
            ordinal = raw.get("ordinal", 0)
            if isinstance(ordinal, bool) or not isinstance(ordinal, int) or ordinal < 0:
                raise VectorValidationError("ordinal 无效")
            chunk_id = str(raw.get("chunkId") or uuid.uuid5(uuid.NAMESPACE_URL, f"{doc_id}:{ordinal}")).strip()
            if not chunk_id or len(chunk_id) > 64:
                raise VectorValidationError("chunkId 无效")
            blob, _ = decode_f32_base64(str(raw.get("vectorBase64") or ""), expected_dim=embedding_dim)
            body_text = str(raw.get("body") or "")
            c_hash = str(raw.get("contentHash") or hashlib.sha256(body_text.encode("utf-8")).hexdigest())
            doc_ver = int(raw.get("documentVersion") or 1)
            src_ver = int(raw.get("sourceVersion") or 1)
            vis = str(raw.get("visibility") or "PUBLIC")
            parsed_rows.append(
                KnowledgeChunkRow(
                    chunk_id=chunk_id,
                    document_id=doc_id,
                    root_id=str(raw.get("rootId") or doc_id),
                    base_id=str(raw.get("baseId") or doc_id),
                    merchant_id=str(raw["merchantId"]) if raw.get("merchantId") else None,
                    visibility=vis,
                    document_version=doc_ver,
                    source_version=src_ver,
                    ordinal=ordinal,
                    title=str(raw.get("title") or ""),
                    body=body_text,
                    content_hash=c_hash,
                    external_allowed=True,
                    is_active=bool(raw.get("isActive", True)),
                    embedding_model=clean_model,
                    embedding_dim=embedding_dim,
                    vector_blob=blob,
                    vector_norm=float(raw.get("vectorNorm") or 1.0),
                    sync_status="SYNCED",
                    updated_at=time.time(),
                )
            )
            touched_docs.add(doc_id)

        self.runtime.record_observed_dim(clean_model, embedding_dim)
        self.runtime.exact.upsert_knowledge_hot(parsed_rows)
        for did in touched_docs:
            self._retrieval_cache.invalidate(did)
            self._evict_doc_cache(did)

        physical_col = versioned_collection_name(self.knowledge_collection, clean_model, embedding_dim)
        if self.vector_backend == "milvus":
            self._milvus_connect()
            upserted, physical_col = self.runtime.knowledge_milvus.upsert_knowledge(
                parsed_rows,
                base_collection=self.knowledge_collection,
                model_tag=clean_model,
                dim=embedding_dim,
            )
            return {
                "upserted": upserted,
                "backend": "milvus",
                "collection": physical_col,
            }
        return {
            "upserted": len(parsed_rows),
            "backend": "exact",
            "collection": physical_col,
        }

    @observed("vector.knowledge.delete")
    def delete_knowledge_vectors(self, doc_id: str) -> dict[str, Any]:
        safe_id = _validate_doc_id(doc_id)
        emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
        model_tag = self._provider_model_tag()
        dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=model_tag)
        evicted = self.runtime.exact.evict_knowledge_doc_hot(safe_id)
        self._retrieval_cache.invalidate(safe_id)
        self._evict_doc_cache(safe_id)
        if self.vector_backend == "milvus":
            self._milvus_connect()
            deleted_remote, col = self.runtime.knowledge_milvus.delete_knowledge_document(
                safe_id,
                base_collection=self.knowledge_collection,
                model_tag=model_tag,
                dim=dim,
            )
            return {"deleted": bool(deleted_remote or evicted > 0), "evicted": evicted, "backend": "milvus", "collection": col}
        return {
            "deleted": True,
            "evicted": evicted,
            "backend": "exact",
            "collection": versioned_collection_name(self.knowledge_collection, model_tag, dim),
        }

    @observed("knowledge.index")
    def index(
        self,
        doc_id: str,
        title: str,
        text: str,
        version: int = 1,
        external_allowed: bool = False,
    ) -> int:
        safe_doc_id = _validate_doc_id(doc_id)
        if version < 1:
            raise ValueError("文档版本无效")
        pieces = chunks(text)
        fingerprint = hashlib.sha256((title + "\0" + text).encode("utf-8")).hexdigest()
        prior_model: str | None = None

        with self.lock:
            if self._deleting.get(safe_doc_id, 0) > 0:
                raise ValueError("文档正在删除，无法重新索引")
            epoch = self._delete_epoch.get(safe_doc_id, 0)
            if isinstance(self.runtime.source, MemoryVectorSource):
                prior = self.runtime.source.get_doc_fingerprint(safe_doc_id)
                if prior is not None:
                    prior_fp, prior_model, _ = prior
                    if prior_fp != fingerprint:
                        raise ValueError("文档版本内容不可变；请使用新版本ID")

        model, vectors = self._embed_knowledge_pieces(pieces, external_allowed=bool(external_allowed))
        dim = len(vectors[0])
        chunk_rows: list[KnowledgeChunkRow] = []
        now_ts = time.time()
        for ordinal, (body, vec) in enumerate(zip(pieces, vectors)):
            blob, _, raw_norm, _ = normalize_and_encode_f32(vec)
            chunk_rows.append(
                KnowledgeChunkRow(
                    chunk_id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"{safe_doc_id}:{ordinal}")),
                    document_id=safe_doc_id,
                    root_id=safe_doc_id,
                    base_id=safe_doc_id,
                    merchant_id=None,
                    visibility="PUBLIC" if external_allowed else "MERCHANT_INTERNAL",
                    document_version=version,
                    source_version=version,
                    ordinal=ordinal,
                    title=title,
                    body=body,
                    content_hash=hashlib.sha256(body.encode("utf-8")).hexdigest(),
                    external_allowed=bool(external_allowed),
                    is_active=True,
                    embedding_model=model,
                    embedding_dim=dim,
                    vector_blob=blob,
                    vector_norm=raw_norm,
                    sync_status="SYNCED",
                    updated_at=now_ts,
                )
            )

        backend = self.vector_backend
        # 内部文档（external_allowed=False）物理零外发，绝不写入远端向量库。
        if backend == "milvus" and external_allowed:
            self._milvus_connect()
            self.runtime.knowledge_milvus.upsert_knowledge(
                chunk_rows,
                base_collection=self.knowledge_collection,
                model_tag=model,
                dim=dim,
            )
        elif backend == "milvus" and not external_allowed and prior_model and prior_model != LOCAL_INTERNAL_MODEL:
            self._milvus_connect()
            emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
            prev_dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=prior_model)
            self.runtime.knowledge_milvus.delete_knowledge_document(
                safe_doc_id,
                base_collection=self.knowledge_collection,
                model_tag=prior_model,
                dim=prev_dim,
            )

        deleted_during_index = False
        with self.lock:
            if self._deleting.get(safe_doc_id, 0) > 0 or self._delete_epoch.get(safe_doc_id, 0) != epoch:
                deleted_during_index = True
            else:
                if isinstance(self.runtime.source, MemoryVectorSource):
                    self.runtime.source.put_knowledge_document(
                        safe_doc_id,
                        fingerprint=fingerprint,
                        model=model,
                        version=version,
                        chunks=chunk_rows,
                    )
                self.runtime.exact.upsert_knowledge_hot(chunk_rows)
                self._retrieval_cache.invalidate(safe_doc_id)
        self._evict_doc_cache(safe_doc_id)

        if deleted_during_index:
            if external_allowed and backend == "milvus":
                try:
                    self.runtime.knowledge_milvus.delete_knowledge_document(
                        safe_doc_id,
                        base_collection=self.knowledge_collection,
                        model_tag=model,
                        dim=dim,
                    )
                except Exception as error:
                    failure("knowledge.delete_race_cleanup", error)
            raise ValueError("文档在索引期间已被删除")
        return len(chunk_rows)

    def delete(self, doc_id: str) -> None:
        safe_doc_id = _validate_doc_id(doc_id)
        with self.lock:
            self._deleting[safe_doc_id] = self._deleting.get(safe_doc_id, 0) + 1
            self._delete_epoch[safe_doc_id] = self._delete_epoch.get(safe_doc_id, 0) + 1
            self._retrieval_cache.invalidate(safe_doc_id)
        try:
            if self.vector_backend == "milvus":
                emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
                model_tag = self._provider_model_tag()
                dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=model_tag)
                self._milvus_connect()
                self.runtime.knowledge_milvus.delete_knowledge_document(
                    safe_doc_id,
                    base_collection=self.knowledge_collection,
                    model_tag=model_tag,
                    dim=dim,
                )
            with self.lock:
                self.runtime.exact.evict_knowledge_doc_hot(safe_doc_id)
                self._retrieval_cache.invalidate(safe_doc_id)
            self._evict_doc_cache(safe_doc_id)
        finally:
            with self.lock:
                self._delete_epoch[safe_doc_id] = self._delete_epoch.get(safe_doc_id, 0) + 1
                remaining = self._deleting.get(safe_doc_id, 1) - 1
                if remaining <= 0:
                    self._deleting.pop(safe_doc_id, None)
                else:
                    self._deleting[safe_doc_id] = remaining

    def search_with_meta(
        self,
        query: str,
        allowed: list[str],
        top_k: int = 6,
        *,
        _strategy: str = "hybrid",
        _trace: dict | None = None,
        external_document_ids: list[str] | None = None,
        filter_spec: VectorFilterSpec | None = None,
    ) -> tuple[list[dict[str, Any]], str, dict[str, Any]]:
        results, mode = self.search(
            query,
            allowed,
            top_k,
            _strategy=_strategy,
            _trace=_trace,
            external_document_ids=external_document_ids,
            filter_spec=filter_spec,
        )
        return results, mode, current_knowledge_vector_meta(self)

    @observed("knowledge.search")
    def search(
        self,
        query: str,
        allowed: list[str],
        top_k: int = 6,
        *,
        _strategy: str = "hybrid",
        _trace: dict | None = None,
        external_document_ids: list[str] | None = None,
        filter_spec: VectorFilterSpec | None = None,
    ) -> tuple[list[dict[str, Any]], str]:
        started = time.perf_counter()
        if _strategy not in ("hybrid", "sparse", "dense"):
            raise ValueError("unknown retrieval strategy")
        if filter_spec is not None:
            filter_spec.validate_supported()
        configured = self.vector_backend
        vector_mode = self._provider_vector_mode()
        model_tag = self._provider_model_tag()
        emb_cfg = bool(getattr(self.provider, "is_embedding_configured", bool(self.settings.embedding_key)))
        default_dim = self.runtime.resolve_active_dim(embedding_configured=emb_cfg, model_tag=model_tag)

        if not allowed:
            empty_meta = self.default_vector_meta(index_type="NONE")
            _last_knowledge_vector_meta.set(empty_meta)
            return [], vector_mode

        allowed = list(dict.fromkeys(allowed))
        if len(allowed) > 1000:
            raise ValueError("allowed document scope exceeds 1000")
        egress = set(external_document_ids or [])
        cache_mode_tag = (
            f"{configured}:{vector_mode}:{filter_spec.cache_signature()}"
            if filter_spec is not None
            else f"{configured}:{vector_mode}"
        )

        if _trace is None:
            lookup_key = self._retrieval_cache.make_key(
                mutation_epoch=self._retrieval_cache.mutation_epoch,
                query=query,
                allowed_doc_ids=allowed,
                egress_doc_ids=egress,
                top_k=top_k,
                strategy=_strategy,
                vector_mode=cache_mode_tag,
                model_tag=model_tag,
            )
            cached = self._retrieval_cache.get(lookup_key)
            if cached is not None:
                with self._chunk_cache_lock:
                    cached_meta = self._meta_cache.get(lookup_key)
                _last_knowledge_vector_meta.set(dict(cached_meta) if cached_meta is not None else self.default_vector_meta())
                return cached

        snapshot_epoch = self._retrieval_cache.mutation_epoch
        safe_allowed = [did for did in allowed if isinstance(did, str) and 1 <= len(did) <= 64 and not _DOC_ID_FORBIDDEN_RE.search(did)]
        chunk_objs = self.runtime.exact.get_knowledge_chunks_for_docs(safe_allowed)
        if filter_spec is not None:
            chunk_objs = [c for c in chunk_objs if filter_spec.matches_knowledge(c)]

        rows: list[dict[str, Any]] = [
            {
                "id": c.chunk_id,
                "doc_id": c.document_id,
                "title": c.title,
                "body": c.body,
                "ordinal": c.ordinal,
                "model": c.embedding_model,
                "document_version": c.document_version,
                "content_hash": c.content_hash,
                "external_allowed": c.external_allowed,
                "_chunk_obj": c,
            }
            for c in chunk_objs
        ]
        if not rows:
            empty_meta = VectorMeta(
                configured_backend=configured,
                effective_backend=configured,
                index_type="NONE",
                embedding_model=model_tag if emb_cfg else LOCAL_INTERNAL_MODEL,
                embedding_dim=default_dim,
                degraded=False,
                degrade_reason=None,
                fallback_validated=False,
                vector_count_scanned=0,
                latency_ms=round((time.perf_counter() - started) * 1000.0),
            ).to_dict()
            _last_knowledge_vector_meta.set(empty_meta)
            if _trace is None:
                empty_key = self._retrieval_cache.make_key(
                    mutation_epoch=snapshot_epoch,
                    query=query,
                    allowed_doc_ids=allowed,
                    egress_doc_ids=egress,
                    top_k=top_k,
                    strategy=_strategy,
                    vector_mode=cache_mode_tag,
                    model_tag=model_tag,
                )
                self._retrieval_cache.put(empty_key, [], vector_mode)
                with self._chunk_cache_lock:
                    self._meta_cache[empty_key] = empty_meta
            return [], vector_mode

        features = [self._chunk_features(r) for r in rows]
        prepared_bm25 = [(f[0], f[1]) for f in features]
        sparse = bm25(query, [], _prepared=prepared_bm25)[:30]
        by_id = {r["id"]: i for i, r in enumerate(rows)}
        dense: list[tuple[int, float]] = []
        mode = self._provider_vector_mode()

        eff_backend = configured
        eff_index_type = "NONE"
        eff_model = model_tag if emb_cfg else LOCAL_INTERNAL_MODEL
        eff_dim = default_dim
        degraded = False
        degrade_reason: str | None = None
        fallback_validated = False
        scanned_vectors = 0

        try:
            if _strategy == "sparse":
                raise _SparseOnly()

            # 1) 内部文档 / 本地字符向量切片：始终本地精确余弦检索，物理零外发
            local_chunk_objs = [c for c in chunk_objs if c.embedding_model == LOCAL_INTERNAL_MODEL]
            if local_chunk_objs:
                q_local = local_vector(query)
                local_filter = (
                    VectorFilterSpec(
                        scope="knowledge",
                        allowed_document_ids=tuple(safe_allowed),
                        merchant_ids=filter_spec.merchant_ids,
                        visibilities=filter_spec.visibilities,
                        base_ids=filter_spec.base_ids,
                        only_active=filter_spec.only_active,
                    )
                    if filter_spec is not None
                    else VectorFilterSpec(scope="knowledge", allowed_document_ids=tuple(safe_allowed))
                )
                local_hits, local_scanned = self.runtime.exact.search_knowledge_chunks(
                    q_local,
                    rows=local_chunk_objs,
                    model_tag=LOCAL_INTERNAL_MODEL,
                    filter_spec=local_filter,
                    top_k=30,
                    min_score=0.05,
                )
                scanned_vectors += local_scanned
                for cid, sc in local_hits:
                    if cid in by_id:
                        dense.append((by_id[cid], sc))

            # 2) 已获外发授权的公开知识切片：按 VECTOR_BACKEND=exact|milvus 检索
            remote_chunk_objs = [
                c
                for c in chunk_objs
                if c.external_allowed
                and c.embedding_model == model_tag
                and c.embedding_model != LOCAL_INTERNAL_MODEL
                and c.document_id in egress
            ]
            remote_ids = list(dict.fromkeys(c.document_id for c in remote_chunk_objs))
            if not remote_ids:
                mode = "LOCAL_CHAR_NGRAM_DEMO"
                eff_index_type = "LOCAL_CHAR_NGRAM"
                eff_model = LOCAL_INTERNAL_MODEL
                eff_dim = LOCAL_INTERNAL_DIM
                dense = sorted(dense, key=lambda x: -x[1])[:30]
                record_vector_search(
                    scope="knowledge",
                    configured_backend=configured,
                    effective_backend=configured,
                    degraded=False,
                    status="ok",
                )
                raise _SparseOnly()

            try:
                q_vec = self.provider.embed([query], input_type="query")[0]
            except Exception as emb_err:
                failure("knowledge.vector_fallback", emb_err)
                mode = "BM25_DEGRADED"
                eff_backend = "bm25_only"
                eff_index_type = "NONE"
                degraded = True
                degrade_reason = "EMBEDDING_UNAVAILABLE"
                record_vector_fallback(scope="knowledge", reason="EMBEDDING_UNAVAILABLE")
                record_vector_search(
                    scope="knowledge",
                    configured_backend=configured,
                    effective_backend="bm25_only",
                    degraded=True,
                    status="ok",
                )
                raise _SparseOnly() from None

            eff_dim = len(q_vec)
            eff_model = model_tag
            self.runtime.record_observed_dim(model_tag, eff_dim)
            kb_filter = (
                VectorFilterSpec(
                    scope="knowledge",
                    allowed_document_ids=tuple(remote_ids),
                    merchant_ids=filter_spec.merchant_ids,
                    visibilities=filter_spec.visibilities,
                    base_ids=filter_spec.base_ids,
                    only_active=filter_spec.only_active,
                )
                if filter_spec is not None
                else VectorFilterSpec(scope="knowledge", allowed_document_ids=tuple(remote_ids))
            )

            if configured == "exact":
                exact_hits, remote_scanned = self.runtime.exact.search_knowledge_chunks(
                    q_vec,
                    rows=remote_chunk_objs,
                    model_tag=model_tag,
                    filter_spec=kb_filter,
                    top_k=30,
                    min_score=0.05,
                )
                scanned_vectors += remote_scanned
                for cid, sc in exact_hits:
                    if cid in by_id:
                        dense.append((by_id[cid], sc))
                dense = sorted(dense, key=lambda x: -x[1])[:30]
                eff_backend = "exact"
                eff_index_type = "EXACT_COSINE"
                record_vector_search(
                    scope="knowledge",
                    configured_backend="exact",
                    effective_backend="exact",
                    degraded=False,
                    status="ok",
                )
            else:
                try:
                    self._milvus_connect()
                    milvus_hits, _ = self.runtime.knowledge_milvus.search_knowledge(
                        q_vec,
                        base_collection=self.knowledge_collection,
                        model_tag=model_tag,
                        remote_doc_ids=remote_ids,
                        filter_spec=kb_filter,
                        top_k=30,
                        min_score=0.05,
                    )
                    allowed_remote_set = set(remote_ids)
                    for cid, sc, hit_doc in milvus_hits:
                        if cid not in by_id:
                            continue
                        idx = by_id[cid]
                        if rows[idx]["doc_id"] not in allowed_remote_set:
                            continue
                        if hit_doc is not None and hit_doc != rows[idx]["doc_id"]:
                            continue
                        dense.append((idx, sc))
                    scanned_vectors += len(milvus_hits)
                    dense = sorted(dense, key=lambda x: -x[1])[:30]
                    eff_backend = "milvus"
                    eff_index_type = self.runtime.knowledge_milvus.index_type_label
                    record_vector_search(
                        scope="knowledge",
                        configured_backend="milvus",
                        effective_backend="milvus",
                        degraded=False,
                        status="ok",
                    )
                except VectorBackendUnavailableError as milvus_err:
                    m_reason = milvus_err.error_code
                    policy = self.settings.vector_milvus_failure_policy
                    if policy != "fallback_to_exact":
                        record_vector_fallback(scope="knowledge", reason=m_reason)
                        record_vector_search(
                            scope="knowledge",
                            configured_backend="milvus",
                            effective_backend="milvus",
                            degraded=True,
                            status="error",
                        )
                        _logger.warning(
                            format_structured_log(
                                "vector_milvus_fail_fast",
                                scope="knowledge",
                                reason=m_reason,
                                policy=policy,
                            )
                        )
                        raise

                    try:
                        kb_filter.validate_supported()
                        readiness = self.runtime.source.check_fallback_readiness(
                            scope="knowledge",
                            expected_model=model_tag,
                            expected_dim=eff_dim,
                            max_memory_mb=self.settings.exact_max_memory_mb,
                            allowed_doc_ids=allowed,
                            external_doc_ids=egress,
                        )
                    except VectorValidationError as val_err:
                        readiness = FallbackReadiness(False, f"UNSUPPORTED_FILTER:{val_err}", 0, 0)
                    except Exception:
                        readiness = FallbackReadiness(False, "EXACT_SOURCE_UNAVAILABLE", 0, 0)

                    if not readiness.ok:
                        record_vector_fallback(scope="knowledge", reason="FALLBACK_PRECHECK_FAILED")
                        record_vector_search(
                            scope="knowledge",
                            configured_backend="milvus",
                            effective_backend="milvus",
                            degraded=True,
                            status="error",
                        )
                        _logger.warning(
                            format_structured_log(
                                "vector_fallback_precheck_failed",
                                scope="knowledge",
                                milvus_reason=m_reason,
                                precheck_reason=readiness.reason,
                            )
                        )
                        raise VectorBackendUnavailableError(
                            "FALLBACK_PRECHECK_FAILED",
                            f"知识向量降级预检未通过: {readiness.reason}",
                            retryable=False,
                            reason=readiness.reason,
                        ) from None

                    fb_hits, fb_scanned = self.runtime.exact.search_knowledge_chunks(
                        q_vec,
                        rows=remote_chunk_objs,
                        model_tag=model_tag,
                        filter_spec=kb_filter,
                        top_k=30,
                        min_score=0.05,
                    )
                    scanned_vectors += fb_scanned
                    for cid, sc in fb_hits:
                        if cid in by_id:
                            dense.append((by_id[cid], sc))
                    dense = sorted(dense, key=lambda x: -x[1])[:30]
                    eff_backend = "exact"
                    eff_index_type = "EXACT_COSINE"
                    degraded = True
                    degrade_reason = m_reason
                    fallback_validated = True
                    record_vector_fallback(scope="knowledge", reason=m_reason)
                    record_vector_search(
                        scope="knowledge",
                        configured_backend="milvus",
                        effective_backend="exact",
                        degraded=True,
                        status="ok",
                    )
                    _logger.warning(
                        format_structured_log(
                            "vector_fallback_to_exact",
                            scope="knowledge",
                            configured_backend="milvus",
                            effective_backend="exact",
                            degrade_reason=m_reason,
                            scanned=fb_scanned,
                        )
                    )
        except _SparseOnly:
            pass

        scores: dict[int, float] = {}
        if _strategy == "sparse":
            scores = reciprocal_rank_fusion(sparse)
        elif _strategy == "dense":
            scores = reciprocal_rank_fusion(dense)
        elif mode == "REMOTE_EMBEDDING":
            scores = reciprocal_rank_fusion(sparse, dense, weights=(1.0, 1.0))
        else:
            candidate_pool = (
                list(range(len(rows)))
                if len(rows) <= 256
                else list(dict.fromkeys([i for i, _ in sparse] + [i for i, _ in dense]))
            )
            focus_query = _extract_service_focus_query(query)
            subj_key = (snapshot_epoch, tuple(sorted(allowed)))
            with self._chunk_cache_lock:
                cached_subj = self._subject_cache.get(subj_key)
                if cached_subj is not None:
                    self._subject_cache.move_to_end(subj_key)
            if cached_subj is None:
                cached_subj = _discover_doc_subjects(rows)
                with self._chunk_cache_lock:
                    self._subject_cache[subj_key] = cached_subj
                    self._subject_cache.move_to_end(subj_key)
                    while len(self._subject_cache) > 256:
                        self._subject_cache.popitem(last=False)
            doc_to_subject, all_subjects = cached_subj
            queried_subjects = _match_queried_subjects(focus_query, all_subjects) if focus_query else set()
            if not queried_subjects and all_subjects:
                queried_subjects = _match_queried_subjects(query, all_subjects)
            entity_terms: set[str] = set()
            for subj in queried_subjects:
                entity_terms.update(_phrase_tokens(subj).keys())
            focus_sparse = bm25(focus_query, [], _prepared=prepared_bm25)[:30] if focus_query else []
            phrase_rank = self._phrase_specificity_ranking(
                query, rows, features, candidate_pool, entity_terms=entity_terms or None
            )
            if focus_sparse and phrase_rank:
                scores = reciprocal_rank_fusion(sparse, focus_sparse, phrase_rank, weights=(0.40, 1.15, 1.40))
            elif phrase_rank:
                scores = reciprocal_rank_fusion(sparse, phrase_rank, weights=(1.0, 1.30))
            elif focus_sparse:
                scores = reciprocal_rank_fusion(sparse, focus_sparse, weights=(0.50, 1.15))
            else:
                scores = reciprocal_rank_fusion(sparse, dense, weights=(1.0, 0.08))

            if not focus_query:
                turns = [t.strip() for t in _TURN_SPLIT_RE.split(query.strip()) if t.strip()]
                is_multiturn = len(turns) >= 2 and len(turns[-1]) >= 6
                latest_turn = turns[-1] if is_multiturn else ""
                sub_clauses = [
                    c.strip()
                    for c in _CLAUSE_SPLIT_RE.split(query)
                    if len(c.strip()) >= 6 and not _is_shopping_clause(c.strip())
                ]
                if 2 <= len(sub_clauses) <= 4:
                    n_sub = len(sub_clauses)
                    for clause in sub_clauses:
                        recency_mult = (1.55 if clause in latest_turn else 0.45) if is_multiturn else 1.0
                        aspect_w = (0.55 / n_sub) * recency_mult
                        c_rank = bm25(clause, [], _prepared=prepared_bm25)[:4]
                        if not c_rank:
                            continue
                        c_max = c_rank[0][1] or 1.0
                        for rank_pos, (idx_c, c_val) in enumerate(c_rank, 1):
                            scores[idx_c] = (
                                scores.get(idx_c, 0.0)
                                + aspect_w * (1.0 / (60 + rank_pos))
                                + (0.004 * recency_mult) * (c_val / c_max) / n_sub
                            )
            if dense:
                for i, d_val in dense:
                    if d_val > 0:
                        scores[i] = scores.get(i, 0.0) + 0.002 * min(1.0, float(d_val))
            if sparse:
                max_sparse = sparse[0][1]
                if max_sparse > 0:
                    s_scale = 0.004 if focus_sparse else 0.010
                    for i, s_val in sparse:
                        scores[i] = scores.get(i, 0.0) + s_scale * (s_val / max_sparse)
            if focus_sparse:
                max_focus = focus_sparse[0][1]
                if max_focus > 0:
                    for i, fs_val in focus_sparse:
                        scores[i] = scores.get(i, 0.0) + 0.010 * (fs_val / max_focus)
            if phrase_rank:
                max_phrase = phrase_rank[0][1]
                if max_phrase > 0:
                    p_scale = 0.018 if focus_sparse else 0.015
                    for i, p_val in phrase_rank:
                        scores[i] = scores.get(i, 0.0) + p_scale * (p_val / max_phrase)
            if queried_subjects:
                for i in list(scores):
                    subj = doc_to_subject.get(rows[i]["doc_id"])
                    if subj in queried_subjects:
                        scores[i] *= 1.08
                    elif subj is not None and not any(subj.startswith(qs) or qs.startswith(subj) for qs in queried_subjects):
                        scores[i] *= 0.58

        if _strategy == "hybrid":
            scores = _apply_doc_diversity_damping(scores, rows)
        selected = stable_top_k(scores, tie_breaker=lambda i: rows[i]["id"], limit=top_k)
        if _trace is not None:
            _trace.update(
                authorized=[r["id"] for r in rows],
                sparse=[rows[i]["id"] for i, _ in sparse],
                dense=[rows[i]["id"] for i, _ in dense],
                selected=[rows[i]["id"] for i in selected],
                selectionDepth=top_k,
                strategy=_strategy,
                scores={rows[i]["id"]: v for i, v in scores.items()},
            )
        results = [
            {
                "documentId": rows[i]["doc_id"],
                "chunkId": rows[i]["id"],
                "title": rows[i]["title"] if rows[i]["doc_id"] in egress else INTERNAL_TITLE,
                "snippet": rows[i]["body"][:500] if rows[i]["doc_id"] in egress else INTERNAL_SNIPPET,
                "score": scores[i],
                "documentVersion": rows[i]["document_version"],
                "ordinal": rows[i]["ordinal"],
                "contentHash": features[i][2],
            }
            for i in selected
        ]

        final_meta = VectorMeta(
            configured_backend=configured,
            effective_backend=eff_backend,
            index_type=eff_index_type,
            embedding_model=eff_model,
            embedding_dim=eff_dim,
            degraded=degraded,
            degrade_reason=degrade_reason,
            fallback_validated=fallback_validated,
            vector_count_scanned=scanned_vectors,
            latency_ms=round((time.perf_counter() - started) * 1000.0),
        ).to_dict()
        _last_knowledge_vector_meta.set(final_meta)

        if _trace is None and not degraded and mode != "BM25_DEGRADED":
            store_key = self._retrieval_cache.make_key(
                mutation_epoch=snapshot_epoch,
                query=query,
                allowed_doc_ids=allowed,
                egress_doc_ids=egress,
                top_k=top_k,
                strategy=_strategy,
                vector_mode=cache_mode_tag,
                model_tag=model_tag,
            )
            self._retrieval_cache.put(store_key, results, mode)
            with self._chunk_cache_lock:
                self._meta_cache[store_key] = final_meta
                while len(self._meta_cache) > 512:
                    self._meta_cache.popitem(last=False)
        return results, mode


class _SparseOnly(Exception):
    """只在内部稀疏或已记录降级分支跳过后续远端向量调用。"""
