"""Agent v5 精简检索调试与离线评测门面（正式导购全量走 agent_loop.py；已移除全部正则拦截、槽位器与旧 GenUI 管道）。"""
from __future__ import annotations

import re
import threading
import time
from typing import Any

from .hybrid_retriever import retrieve_authorized_knowledge
from .ranking import reciprocal_rank_contribution, stable_top_k
from .retrieval import KnowledgeStore

_CONTROL_OR_SURROGATE_RE = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]"
)
_TOKEN_RE = re.compile(r"[\u3400-\u9fff]{2,}|[A-Za-z][A-Za-z0-9_-]{1,19}")
_CJK_SPAN_RE = re.compile(r"[\u3400-\u9fff]{2,}")
_STOP_PREFIX_RE = re.compile(r"^(?:请|麻烦|帮我|给我|我想|我要|想要|预算|推荐|买|选购|挑选|来|元以内|元以下|元左右|元|块)+")


class StreamCancelled(Exception):
    """调用方已断开 SSE 流，立即停止读取上游输出。"""


def iter_answer_chunks(text: str, chunk_size: int = 16):
    if isinstance(text, str):
        safe = _CONTROL_OR_SURROGATE_RE.sub("", text)
        if safe:
            step = max(1, int(chunk_size))
            for i in range(0, len(safe), step):
                yield safe[i : i + step]


def query_rewrite(question: str, history: list[dict] | None = None, store: KnowledgeStore | None = None) -> str:
    """轻量规范化查询词（供离线检索基准评测使用，零正则意图改写）。"""
    del history, store
    return _CONTROL_OR_SURROGATE_RE.sub("", str(question or "")).strip()[:2000]


def recall_terms(store: KnowledgeStore, question: str, history: list[dict] | None = None, **_kwargs: Any) -> dict[str, Any]:
    """轻量检索词提取（仅保留用于 /v1/debug/retrieval 与兼容检索调试端点）。"""
    del store, history
    clean_q = _CONTROL_OR_SURROGATE_RE.sub("", str(question or "")).strip()[:2000]
    terms: list[str] = []
    for tok in _TOKEN_RE.findall(clean_q):
        low = tok.lower()
        stripped = _STOP_PREFIX_RE.sub("", low)
        for cand in (stripped, low):
            if 2 <= len(cand) <= 20 and cand not in terms:
                terms.append(cand)
                if len(terms) >= 8:
                    break
        if len(terms) >= 8:
            break
    return {"query": clean_q, "terms": terms}


def _lexical_score(query: str, offer: dict[str, Any]) -> float:
    text = f"{offer.get('title', '')} {offer.get('specKey', '')} {offer.get('description', '')}".lower()
    if not query or not text.strip():
        return 0.0
    score = 0.0
    q_low = query.lower()
    if q_low in text:
        score += 2.0
    for span in _CJK_SPAN_RE.findall(q_low):
        clean_span = _STOP_PREFIX_RE.sub("", span) or span
        if clean_span in text:
            score += 1.5
        for n in (2, 3):
            for i in range(0, max(0, len(clean_span) - n + 1)):
                gram = clean_span[i : i + n]
                if gram in text:
                    score += 0.25
    for tok in re.findall(r"[a-z0-9]{2,}", q_low):
        if tok in text:
            score += 0.6
    return score


def answer(
    store: KnowledgeStore,
    question: str,
    allowed: list[str],
    offers: list[dict],
    history: list[dict],
    retrieval_query: str = "",
    semantic_sku_ids: list[str] | None = None,
    *,
    _trace: dict | None = None,
    _constraints: dict | None = None,
    external_document_ids: list[str] | None = None,
    answer_preview: bool = True,
    cancel_event: threading.Event | None = None,
    **_kwargs: Any,
) -> dict[str, Any]:
    """只读授权知识检索与确定性候选排序调试门面（正式导购全量走 /v1/agent/stream 与 agent_loop.py）。"""
    del history
    started = time.perf_counter()
    if cancel_event is not None and cancel_event.is_set():
        raise StreamCancelled()
    clean_q = _CONTROL_OR_SURROGATE_RE.sub("", str(retrieval_query or question or "")).strip()[:2000]
    allowed_list = [d for d in (allowed or []) if isinstance(d, str) and d]
    allowed_set = set(allowed_list)
    egress = allowed_set & {d for d in (external_document_ids or []) if isinstance(d, str) and d}
    evidence, retrieval_mode, _ret_ms, kb_meta = retrieve_authorized_knowledge(
        store,
        clean_q,
        allowed_list,
        allowed_set,
        egress,
        needs_full_knowledge=True,
        external_ids_provided=(external_document_ids is not None),
    )
    if _constraints is not None:
        _constraints["vectorMeta"] = dict(kb_meta)

    raw_offers = [o for o in (offers or []) if isinstance(o, dict) and o.get("skuId")]
    eligible = [
        o for o in raw_offers if int(o.get("priceCent") or 0) > 0 and int(o.get("available") or 0) > 0
    ]

    # 确定性多信号融合排序：保留外部语义排名间隔 + 词面重合分，严格确定性 tie-break
    sem_rank_by_sku: dict[str, int] = {}
    if semantic_sku_ids:
        for idx, sid in enumerate(semantic_sku_ids, start=1):
            if isinstance(sid, str) and sid and sid not in sem_rank_by_sku:
                sem_rank_by_sku[sid] = idx

    order_index = {str(o["skuId"]): idx for idx, o in enumerate(eligible)}
    scores: dict[str, float] = {}
    for o in eligible:
        sid = str(o["skuId"])
        s = _lexical_score(clean_q, o)
        if sid in sem_rank_by_sku:
            s += reciprocal_rank_contribution(sem_rank_by_sku[sid]) * 10.0
        scores[sid] = s

    ranked_ids = stable_top_k(scores, tie_breaker=lambda sid: (order_index.get(sid, 10**9), sid), limit=12)
    selected_ids = ranked_ids[:3]
    by_sku = {str(o["skuId"]): o for o in eligible}
    recommendations = [
        {
            "skuId": sid,
            "quantity": 1,
            "reason": f"{by_sku[sid].get('title', sid)}（¥{int(by_sku[sid].get('priceCent', 0)) / 100:.2f}）",
        }
        for sid in selected_ids
        if sid in by_sku
    ]

    if _trace is not None:
        _trace["offers"] = [str(o["skuId"]) for o in raw_offers]
        _trace["eligible"] = [str(o["skuId"]) for o in eligible]
        _trace["candidates"] = list(ranked_ids)
        _trace["selected"] = list(selected_ids)

    visible = [c for c in evidence if c.get("documentId") in egress]
    preview_text = (
        "\n".join(f"《{c['title']}》：{str(c.get('snippet') or '')[:180]}" for c in visible[:3])
        if (answer_preview and visible)
        else ("未检索到当前授权范围内的匹配资料。" if answer_preview else "仅返回授权检索调试命中结果，未生成回答预览。")
    )
    return {
        "answer": preview_text,
        "mode": "LOCAL_RETRIEVAL_DEMO",
        "retrievalMode": retrieval_mode,
        "rewrittenQuery": clean_q,
        "warning": "",
        "citations": evidence,
        "recommendations": recommendations,
        "latencyMs": round((time.perf_counter() - started) * 1000.0),
    }
