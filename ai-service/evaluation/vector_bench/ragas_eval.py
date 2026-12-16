"""RAGAS end-to-end quality evaluation interface (honest NOT_RUN when unconfigured)."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
import json
import re
from typing import Any

import httpx

from .models import QueryItem, VectorCorpus


_JSON_OBJECT_RE = re.compile(r"\{.*\}", re.DOTALL)


@dataclass(frozen=True)
class RagasEvaluationResult:
    """Structured RAGAS result covering all requested quality dimensions."""

    status: str  # SCORED | NOT_RUN | FAILED
    reason: str | None
    llm_model: str | None
    sample_count: int
    context_relevancy: float | None
    faithfulness: float | None
    answer_relevancy: float | None
    context_precision: float | None
    context_recall: float | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "reason": self.reason,
            "llmModel": self.llm_model,
            "sampleCount": self.sample_count,
            "context_relevancy": self.context_relevancy,
            "faithfulness": self.faithfulness,
            "answer_relevancy": self.answer_relevancy,
            "context_precision": self.context_precision,
            "context_recall": self.context_recall,
        }


def _not_run_ragas(reason: str) -> RagasEvaluationResult:
    return RagasEvaluationResult(
        status="NOT_RUN",
        reason=reason,
        llm_model=None,
        sample_count=0,
        context_relevancy=None,
        faithfulness=None,
        answer_relevancy=None,
        context_precision=None,
        context_recall=None,
    )


def evaluate_ragas_for_backend(
    *,
    corpus: VectorCorpus,
    queries: Sequence[QueryItem],
    rankings_by_query: dict[str, list[str]],
    enable_ragas: bool = False,
    llm_base_url: str = "",
    llm_api_key: str = "",
    llm_model: str = "",
    max_samples: int = 20,
    top_k_context: int = 5,
    http_client: httpx.Client | None = None,
) -> RagasEvaluationResult:
    """Evaluate end-to-end RAGAS metrics via real LLM Judge (temperature=0) or return NOT_RUN."""
    if not enable_ragas:
        return _not_run_ragas("RAGAS_DISABLED")
    if not (llm_base_url.strip() and llm_api_key.strip() and llm_model.strip()):
        return _not_run_ragas("RAGAS_LLM_NOT_CONFIGURED")

    id_to_idx = {item_id: idx for idx, item_id in enumerate(corpus.ids)}
    eligible_queries: list[QueryItem] = []
    for q in queries:
        ranked = rankings_by_query.get(q.query_id, [])[:top_k_context]
        if not ranked:
            continue
        # Zero-egress guard: never send non-PUBLIC (external_allowed == False) texts externally.
        if corpus.external_allowed is not None:
            if any(
                item_id in id_to_idx and not bool(corpus.external_allowed[id_to_idx[item_id]])
                for item_id in ranked
            ):
                continue
        eligible_queries.append(q)
        if len(eligible_queries) >= max_samples:
            break

    if not eligible_queries:
        return _not_run_ragas("NO_ELIGIBLE_PUBLIC_CONTEXT_SAMPLES")

    owns_client = http_client is None
    client = http_client or httpx.Client(timeout=30.0, trust_env=False)
    headers = {"Authorization": f"Bearer {llm_api_key}", "Content-Type": "application/json"}
    url = f"{llm_base_url.rstrip('/')}/chat/completions"

    cr_scores: list[float] = []
    f_scores: list[float] = []
    ar_scores: list[float] = []
    cp_scores: list[float] = []
    crec_scores: list[float] = []

    try:
        for q in eligible_queries:
            ranked = rankings_by_query.get(q.query_id, [])[:top_k_context]
            contexts = [
                corpus.texts[id_to_idx[item_id]][:500]
                for item_id in ranked
                if item_id in id_to_idx and corpus.texts[id_to_idx[item_id]]
            ]
            if not contexts:
                continue
            gen_prompt = (
                "仅依据以下检索上下文简洁回答用户问题（禁止编造上下文之外的信息）：\n"
                f"上下文:\n" + "\n---\n".join(contexts) + f"\n\n问题: {q.query_text}"
            )
            gen_resp = client.post(
                url,
                headers=headers,
                json={
                    "model": llm_model,
                    "temperature": 0,
                    "messages": [{"role": "user", "content": gen_prompt}],
                },
            )
            gen_resp.raise_for_status()
            answer = gen_resp.json()["choices"][0]["message"]["content"]

            judge_prompt = (
                "请作为严格 RAG 评审员，对以下问答给出 [0,1] 区间 JSON 评分，键名必须为："
                "context_relevancy, faithfulness, answer_relevancy, context_precision, context_recall。\n"
                f"问题: {q.query_text}\n"
                f"检索上下文:\n" + "\n---\n".join(contexts) + "\n"
                f"参考背景:\n" + "\n---\n".join(q.reference_contexts[:3]) + "\n"
                f"模型回答: {answer}\n"
                "仅输出 JSON 对象。"
            )
            judge_resp = client.post(
                url,
                headers=headers,
                json={
                    "model": llm_model,
                    "temperature": 0,
                    "messages": [{"role": "user", "content": judge_prompt}],
                },
            )
            judge_resp.raise_for_status()
            raw_content = judge_resp.json()["choices"][0]["message"]["content"]
            match = _JSON_OBJECT_RE.search(raw_content or "")
            if not match:
                continue
            parsed = json.loads(match.group(0))
            for key, bucket in (
                ("context_relevancy", cr_scores),
                ("faithfulness", f_scores),
                ("answer_relevancy", ar_scores),
                ("context_precision", cp_scores),
                ("context_recall", crec_scores),
            ):
                val = parsed.get(key)
                if isinstance(val, (int, float)) and not isinstance(val, bool):
                    bucket.append(max(0.0, min(1.0, float(val))))
    except Exception as exc:  # noqa: BLE001 - surface failure without secrets
        return RagasEvaluationResult(
            status="FAILED",
            reason=f"RAGAS_EVAL_ERROR: {type(exc).__name__}",
            llm_model=llm_model,
            sample_count=len(f_scores),
            context_relevancy=None,
            faithfulness=None,
            answer_relevancy=None,
            context_precision=None,
            context_recall=None,
        )
    finally:
        if owns_client:
            client.close()

    if not f_scores:
        return _not_run_ragas("RAGAS_NO_VALID_JUDGE_OUTPUT")

    def _avg(vals: list[float]) -> float | None:
        return round(sum(vals) / len(vals), 4) if vals else None

    return RagasEvaluationResult(
        status="SCORED",
        reason=None,
        llm_model=llm_model,
        sample_count=len(f_scores),
        context_relevancy=_avg(cr_scores),
        faithfulness=_avg(f_scores),
        answer_relevancy=_avg(ar_scores),
        context_precision=_avg(cp_scores),
        context_recall=_avg(crec_scores),
    )
