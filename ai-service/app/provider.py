"""模型调用边界：聊天生成与向量嵌入分开，Provider 保留兼容外观。

底层 HTTP 传输韧性原语位于 provider_http.py，有界流式解析与增量提取位于 provider_stream.py；
本模块保留完整公共符号重导出与既有 monkeypatch 兼容钩子。
"""
from __future__ import annotations

import hashlib
import inspect
import json
import time
from typing import Any, Callable
from urllib.parse import urlsplit

import httpx

from .config import Settings
from .egress import audit, minimized
from .http_limits import bounded_json
from .observability import (
    counts, failure, lock, observed, record_embedding_cache, record_latency,
    span_id as obs_span_id, trace_flags as obs_trace_flags, trace_id as obs_trace_id,
)
from .provider_http import (
    EmbeddingCircuitOpenError, EndpointCircuitBreaker, EndpointHttpPool, LlmCircuitOpenError,
    MAX_EMBED_REQUEST_BYTES, MAX_EMBED_RESPONSE_BYTES, MAX_LLM_REQUEST_BYTES, MAX_LLM_RESPONSE_BYTES,
    RETRYABLE_HTTP_STATUSES, RetryBudgetPolicy,
    _CONTENT_LENGTH_RE, _HEADER_NAME_RE, _REAL_HTTPX_CLIENT, _W3C_TRACEPARENT_RE,
    _is_circuit_failure, _is_real_httpx_client as _http_is_real_client,
    assert_payload_size, backoff_if_budget_allows, build_chat_request_payload, build_outbound_headers,
    current_traceparent, extract_embedding_vectors, extract_usage_tokens, has_control_chars, is_circuit_failure,
    is_retryable_status, is_retryable_transport_error, is_valid_vector as _valid_vector, open_stream_with_retry,
    read_bounded_json, read_bounded_response_bytes, redact_secrets, redact_url_for_log,
    remaining_timeout, run_with_retry, sanitize_traceparent, sanitized_http_error,
    tighten_deadline, validate_outbound_url, validate_stream_response_headers,
)
from .provider_stream import (
    BoundedUtf8LineDecoder, IncrementalAnswerExtractor, IncrementalStreamParser,
    MAX_STREAM_CONTENT_BYTES, MAX_STREAM_EVENT_BYTES, MAX_STREAM_LINE_BYTES, MAX_STREAM_RESPONSE_BYTES,
    StreamDelta, StreamEvent, _DEFAULT_FAKE_EXEC_RE, _LONE_SURROGATE_RE, _contains_surrogate,
    extract_openai_chat_delta, iter_bounded_sse_lines, iter_openai_chat_stream, parse_json_content,
)
from .redis_cache import RedisCache, _DEFAULT_EMBED_TTL_SECONDS, _encode_embedding_f32_safe


def _is_real_httpx_client() -> bool:
    return _http_is_real_client(httpx.Client)


def _bounded_json(*args, **kwargs):
    # 保留旧测试/联调入口 app.retrieval.bounded_json 的替换能力。
    from . import retrieval

    return retrieval.bounded_json(*args, **kwargs)


class _ProviderCore:
    _CB_THRESHOLD = 3
    _CB_WINDOW_SECONDS = 30.0
    _CB_OPEN_SECONDS = 20.0
    _RETRY_DELAY_SECONDS = 0.25
    _RETRY_MAX_DELAY_SECONDS = 1.0
    _MAX_RETRIES = 2

    def __init__(self, settings: Settings, *, clock: Callable[[], float] | None = None):
        self.settings, self._clock = settings, clock or time.monotonic
        self.redis_cache = RedisCache(url=settings.redis_url, username=getattr(settings, "redis_username", ""), password=settings.redis_password, namespace=settings.redis_namespace)
        self._http_pool = EndpointHttpPool(
            llm_timeout_seconds=settings.llm_timeout_seconds,
            embed_proxy=settings.embedding_proxy,
            llm_proxy=getattr(settings, "llm_proxy", ""),
        )
        self._embed_breaker = EndpointCircuitBreaker(threshold=self._CB_THRESHOLD, window_seconds=self._CB_WINDOW_SECONDS, open_seconds=self._CB_OPEN_SECONDS, clock=self._clock)
        self._llm_breaker = EndpointCircuitBreaker(threshold=self._CB_THRESHOLD, window_seconds=self._CB_WINDOW_SECONDS, open_seconds=self._CB_OPEN_SECONDS, clock=self._clock)

    @property
    def _embed_client(self) -> httpx.Client | None: return self._http_pool.embed_client
    @property
    def _llm_client(self) -> httpx.Client | None: return self._http_pool.llm_client
    @property
    def is_chat_configured(self) -> bool: return bool(self.settings.llm_key)
    @property
    def is_fast_chat_configured(self) -> bool: return bool(self.settings.llm_key)
    @property
    def is_embedding_configured(self) -> bool: return bool(self.settings.embedding_key)
    @property
    def is_vision_configured(self) -> bool: return all(self.settings.resolved_vision_config)
    @property
    def active_model_tag(self) -> str:
        if self.settings.embedding_model:
            dims = int(getattr(self.settings, "embedding_dimensions", 0) or 0)
            return f"{self.settings.embedding_model}@{dims}d" if dims > 0 else self.settings.embedding_model
        return "local-char-ngram-v1"
    @property
    def vector_mode(self) -> str: return "REMOTE_EMBEDDING" if self.is_embedding_configured else "LOCAL_CHAR_NGRAM_DEMO"
    @property
    def model_tag(self) -> str: return self.active_model_tag
    @property
    def redis_connected(self) -> bool: return bool(self.settings.redis_url) and self.redis_cache.ping()

    def reset_circuit_breakers(self) -> None:
        """复位嵌入与聊天模型熔断器，供单测隔离与恢复演练调用。"""
        self._embed_breaker.reset()
        self._llm_breaker.reset()

    def circuit_breaker_snapshot(self) -> dict[str, Any]:
        return {"embedding": self._embed_breaker.snapshot(), "llm": self._llm_breaker.snapshot()}

    def _http_client(self, kind: str, read_timeout: float | None = None):
        return self._http_pool.acquire(kind, read_timeout=read_timeout, llm_timeout_seconds=self.settings.llm_timeout_seconds, client_cls=httpx.Client)

    def close(self) -> None:
        self._http_pool.close()
        self.redis_cache.close()

    def _embed_cache_key(self, text: str, input_type: str) -> str:
        text_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
        composite = hashlib.sha256(
            f"{self.model_tag}\0{input_type}\0{text_hash}".encode("utf-8")
        ).hexdigest()
        ns = (self.settings.redis_namespace or "cs:dev").strip() or "cs:dev"
        return f"{ns}:ai:emb:v1:{composite}"

    def _acquire_circuit(self, breaker: EndpointCircuitBreaker, error_factory: Callable[[], BaseException]) -> tuple[bool, int]:
        return breaker.acquire_ticket(
            error_factory,
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
        )

    def _fail_circuit(self, breaker: EndpointCircuitBreaker, *, is_probe: bool, generation: int) -> None:
        breaker.record_failure(
            threshold=self._CB_THRESHOLD,
            window_seconds=self._CB_WINDOW_SECONDS,
            open_seconds=self._CB_OPEN_SECONDS,
            is_probe=is_probe,
            generation=generation,
        )

    def _post_embed(
        self,
        client,
        payload: dict[str, Any],
        *,
        allow_retry: bool,
        deadline: float | None = None,
    ) -> list[dict[str, Any]]:
        s = self.settings
        assert_payload_size(payload, MAX_EMBED_REQUEST_BYTES, "向量嵌入请求")
        headers = build_outbound_headers(s.embedding_key)
        url = validate_outbound_url(s.embedding_url, "/embeddings", trusted_http_hosts=s.trusted_http_hosts, label="Embedding")
        eff_deadline = tighten_deadline(deadline if deadline is not None else (self._clock() + 25.0), clock=self._clock)

        def _send(_remaining: float) -> list[dict[str, Any]]:
            req_kwargs: dict[str, Any] = {"headers": headers, "json": payload}
            if isinstance(client, _REAL_HTTPX_CLIENT):
                req_kwargs["timeout"] = remaining_timeout(eff_deadline, clock=self._clock, connect_cap=25.0)
            body = _bounded_json(client, "POST", url, limit=MAX_EMBED_RESPONSE_BYTES, deadline=eff_deadline, clock=self._clock, **req_kwargs)
            data = body.get("data") if isinstance(body, dict) else None
            if not isinstance(data, list):
                raise ValueError("向量嵌入响应格式无效")
            return data

        try:
            return run_with_retry(
                _send,
                deadline=eff_deadline,
                max_retries=1 if allow_retry else 0,
                base_delay=self._RETRY_DELAY_SECONDS,
                max_delay=self._RETRY_MAX_DELAY_SECONDS,
                operation="embedding",
                clock=self._clock,
                sleeper=time.sleep,
            )
        except httpx.HTTPError as error:
            raise sanitized_http_error(error, "embedding") from None
        except json.JSONDecodeError:
            raise ValueError("向量嵌入响应不是合法 JSON") from None

    @observed("embedding")
    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]:
        from .retrieval import local_vector

        s = self.settings
        if not s.embedding_key:
            return [local_vector(t) for t in texts]
        if not texts:
            return []

        real_http = _is_real_httpx_client()
        prepared = [minimized(t, "content") for t in texts]
        resolved: list[list[float] | None] = [None] * len(prepared)
        missing: list[tuple[int, str, str | None]] = []

        cache_hits = 0
        if real_http:
            cache_keys = [self._embed_cache_key(m_text, input_type) for m_text in prepared]
            cached_map = self.redis_cache.get_embedding_many(cache_keys)
            for idx, (m_text, cache_key) in enumerate(zip(prepared, cache_keys)):
                cached = cached_map.get(cache_key)
                if _valid_vector(cached):
                    resolved[idx] = cached
                    cache_hits += 1
                else:
                    missing.append((idx, m_text, cache_key))
            record_embedding_cache(hits=cache_hits, misses=len(missing))
            if not missing:
                vectors = [v for v in resolved if v is not None]
                if len({len(v) for v in vectors}) != 1:
                    raise ValueError("向量维度不一致")
                return vectors
        else:
            missing = [(idx, m_text, None) for idx, m_text in enumerate(prepared)]

        # 同批次重复文本只发送一次远端嵌入，再回填全部索引。
        unique_order: list[tuple[str, str | None, list[int]]] = []
        unique_lookup: dict[str, int] = {}
        for orig_idx, m_text, cache_key in missing:
            pos = unique_lookup.get(m_text)
            if pos is None:
                unique_lookup[m_text] = len(unique_order)
                unique_order.append((m_text, cache_key, [orig_idx]))
            else:
                unique_order[pos][2].append(orig_idx)

        embed_is_probe, embed_gen = self._acquire_circuit(
            self._embed_breaker, lambda: EmbeddingCircuitOpenError("远端向量嵌入软熔断开启")
        )
        recorded_outcome = False
        to_cache: list[tuple[str, list[float]]] = []
        deadline = self._clock() + 25.0
        try:
            with self._http_client("embed") as client:
                fallback_model = (getattr(s, "embedding_fallback_model", "") or "").strip()
                if fallback_model == s.embedding_model:
                    fallback_model = ""
                for start in range(0, len(unique_order), 32):
                    slice_items = unique_order[start : start + 32]
                    batch = [item[0] for item in slice_items]
                    dims = int(getattr(s, "embedding_dimensions", 0) or 0)

                    def _build_embed_payload(model_name: str, items: list[str]) -> dict[str, Any]:
                        body: dict[str, Any] = {"model": model_name, "input": items}
                        if dims > 0:
                            body["dimensions"] = dims
                        if model_name.startswith("nvidia/"):
                            body.update(input_type=input_type, truncate="END")
                        return body

                    def _fetch_batch(model_name: str) -> list[list[float]]:
                        body = _build_embed_payload(model_name, batch)
                        # 审计仅含供应商、用途、数量和字节，不含待嵌入文本。
                        audit(s.embedding_url, "embedding." + input_type, len(batch), body)
                        try:
                            data = self._post_embed(client, body, allow_retry=real_http and len(batch) == 1, deadline=deadline)
                            return extract_embedding_vectors(data, len(batch))
                        except httpx.HTTPStatusError as error:
                            status = getattr(getattr(error, "response", None), "status_code", None)
                            # 若已配置兜底模型且主模型返回 500 服务端故障，优先直接切兜底模型而非串行耗尽总超时预算。
                            if fallback_model and model_name == s.embedding_model and status == 500:
                                raise
                            if len(batch) <= 1 or status not in (413, 422, 500):
                                raise
                            out: list[list[float]] = []
                            for text in batch:
                                single_payload = _build_embed_payload(model_name, [text])
                                audit(s.embedding_url, "embedding." + input_type, 1, single_payload)
                                single_data = self._post_embed(client, single_payload, allow_retry=real_http, deadline=deadline)
                                out.extend(extract_embedding_vectors(single_data, 1))
                            return out

                    used_fallback = False
                    try:
                        vectors = _fetch_batch(s.embedding_model)
                    except (httpx.HTTPError, ValueError):
                        if not fallback_model or self._clock() >= deadline:
                            raise
                        used_fallback = True
                        vectors = _fetch_batch(fallback_model)
                    for (_, cache_key, orig_indices), vector in zip(slice_items, vectors):
                        out_vec = vector
                        if real_http and cache_key and not used_fallback:
                            _, quantized = _encode_embedding_f32_safe(vector)
                            if quantized is not None:
                                out_vec = quantized
                                to_cache.append((cache_key, quantized))
                        for orig_idx in orig_indices:
                            resolved[orig_idx] = out_vec
            self._embed_breaker.record_success(is_probe=embed_is_probe, generation=embed_gen)
            recorded_outcome = True
        except httpx.HTTPError as error:
            if is_circuit_failure(error):
                self._fail_circuit(self._embed_breaker, is_probe=embed_is_probe, generation=embed_gen)
                recorded_outcome = True
            raise sanitized_http_error(error, "embedding") from None
        finally:
            if not recorded_outcome:
                self._embed_breaker.release_probe(is_probe=embed_is_probe, generation=embed_gen)
        if to_cache:
            self.redis_cache.set_embedding_many(to_cache, ttl_seconds=_DEFAULT_EMBED_TTL_SECONDS)

        result = [v for v in resolved if v is not None]
        if len(result) != len(texts) or len({len(v) for v in result}) != 1:
            raise ValueError("向量维度不一致")
        return result

    @observed("llm")
    def complete(self, system: str, payload: dict[str, Any], *, timeout_seconds: float | None = None, max_retries: int | None = None, max_completion_tokens: int | None = None, response_schema: dict[str, Any] | None = None, affect_circuit_breaker: bool = True, meta_sink: dict[str, Any] | None = None) -> dict[str, Any]:
        s = self.settings
        if not s.llm_key: raise RuntimeError("未配置真实模型")
        clean_payload = minimized(payload)
        data = build_chat_request_payload(s.llm_model, system, clean_payload, stream=False, response_schema=response_schema, max_completion_tokens=max_completion_tokens)
        headers = build_outbound_headers(s.llm_key)
        url = validate_outbound_url(s.llm_url, "/chat/completions", trusted_http_hosts=s.trusted_http_hosts, label="LLM")
        if meta_sink is not None:
            meta_sink.update(providerHost=urlsplit(url).hostname or "", model=s.llm_model)
        audit(s.llm_url, "completion", len(clean_payload.get("authorizedEvidence", [])), clean_payload)
        llm_is_probe, llm_gen = self._acquire_circuit(self._llm_breaker, lambda: LlmCircuitOpenError("远端模型软熔断开启")) if affect_circuit_breaker else (False, 0)
        recorded_outcome = attempted = False
        eff_timeout = float(s.llm_timeout_seconds) if timeout_seconds is None else min(float(s.llm_timeout_seconds), float(timeout_seconds))
        eff_retries = self._MAX_RETRIES if max_retries is None else max(0, int(max_retries))
        deadline = tighten_deadline(self._clock() + max(0.05, eff_timeout), clock=self._clock)
        def _mark_attempted() -> None:
            nonlocal attempted
            attempted = True
        def _send_body(req_body: dict[str, Any], remaining: float) -> dict[str, Any]:
            with self._http_client("llm", read_timeout=remaining) as client:
                req_kwargs: dict[str, Any] = {"headers": headers, "json": req_body}
                if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client():
                    req_kwargs["timeout"] = remaining_timeout(deadline, clock=self._clock, connect_cap=8.0)
                return _bounded_json(client, "POST", url, limit=MAX_LLM_RESPONSE_BYTES, deadline=deadline, clock=self._clock, **req_kwargs)
        def _send(remaining: float) -> dict[str, Any]:
            try: return _send_body(data, remaining)
            except httpx.HTTPStatusError as status_err:
                code = getattr(getattr(status_err, "response", None), "status_code", None)
                if response_schema and code in (400, 422) and self._clock() < deadline:
                    fb = build_chat_request_payload(s.llm_model, system, clean_payload, stream=False, response_schema=None, max_completion_tokens=max_completion_tokens)
                    return _send_body(fb, max(0.05, deadline - self._clock()))
                raise
        try:
            result = run_with_retry(_send, deadline=deadline, max_retries=eff_retries, base_delay=self._RETRY_DELAY_SECONDS, max_delay=self._RETRY_MAX_DELAY_SECONDS, operation="llm", clock=self._clock, sleeper=time.sleep, on_attempt=_mark_attempted)
            if meta_sink is not None and isinstance(result, dict):
                if isinstance(result.get("model"), str) and result["model"].strip(): meta_sink["model"] = result["model"].strip()
                pt, ct, tt = extract_usage_tokens(result)
                if tt > 0 or pt > 0 or ct > 0: meta_sink.update(promptTokens=pt, completionTokens=ct, totalTokens=tt)
            try: content = result["choices"][0]["message"]["content"]
            except (KeyError, IndexError, TypeError): raise ValueError("模型输出无效或超限") from None
            if not isinstance(content, str) or len(content) > MAX_STREAM_CONTENT_BYTES: raise ValueError("模型输出无效或超限")
            if affect_circuit_breaker:
                self._llm_breaker.record_success(is_probe=llm_is_probe, generation=llm_gen)
                recorded_outcome = True
            return self.parse_json_content(content)
        except httpx.HTTPError as error:
            if meta_sink is not None and isinstance(error, httpx.HTTPStatusError) and error.response is not None:
                meta_sink["upstreamHttpStatus"] = int(error.response.status_code)
            if affect_circuit_breaker and attempted and is_circuit_failure(error):
                self._fail_circuit(self._llm_breaker, is_probe=llm_is_probe, generation=llm_gen)
                recorded_outcome = True
            raise sanitized_http_error(error, "llm") from None
        except json.JSONDecodeError: raise ValueError("模型输出不是合法 JSON") from None
        finally:
            if affect_circuit_breaker and not recorded_outcome:
                self._llm_breaker.release_probe(is_probe=llm_is_probe, generation=llm_gen)

    def stream_complete(self, system: str, payload: dict[str, Any], *, json_mode: bool = True, meta_sink: dict[str, Any] | None = None, cancel_check: Callable[[], bool] | None = None, on_reasoning_activity: Callable[[int], None] | None = None, include_usage: bool = True):
        """读取 OpenAI 兼容供应商的真实 SSE 分块；json_mode=False 时直出纯文本免去 JSON 增量解析开销。"""
        started, operation, succeeded = time.perf_counter(), "llm", False
        with lock: counts[operation + ".calls"] += 1
        s = self.settings
        recorded_outcome = circuit_acquired = llm_is_probe = attempted = False
        llm_gen: int | None = None
        def _mark_attempted() -> None:
            nonlocal attempted
            attempted = True
        try:
            if not s.llm_key: raise RuntimeError("未配置真实模型")
            clean_payload = minimized(payload)
            want_usage = bool(include_usage and not (s.llm_model or "").startswith("spark-"))
            data = build_chat_request_payload(s.llm_model, system, clean_payload, stream=True, json_mode=json_mode, supports_stream_usage=want_usage)
            headers = build_outbound_headers(s.llm_key, extra={"Accept-Encoding": "identity"})
            url = validate_outbound_url(s.llm_url, "/chat/completions", trusted_http_hosts=s.trusted_http_hosts, label="LLM")
            if meta_sink is not None: meta_sink.update(providerHost=urlsplit(url).hostname or "", model=s.llm_model)
            audit(s.llm_url, "completion.stream", len(clean_payload.get("authorizedEvidence", [])), clean_payload)
            llm_is_probe, llm_gen = self._acquire_circuit(self._llm_breaker, lambda: LlmCircuitOpenError("远端模型软熔断开启"))
            circuit_acquired = True
            deadline = tighten_deadline(self._clock() + max(0.05, float(s.llm_timeout_seconds)), clock=self._clock)
            usage_sink: dict[str, Any] = {}
            def _open_stream(req_body: dict[str, Any]):
                return open_stream_with_retry(lambda rem: self._http_client("llm", read_timeout=rem), method="POST", url=url, headers=headers, json_body=req_body, deadline=deadline, max_retries=self._MAX_RETRIES, base_delay=self._RETRY_DELAY_SECONDS, max_delay=self._RETRY_MAX_DELAY_SECONDS, max_response_bytes=MAX_STREAM_RESPONSE_BYTES, operation="llm", clock=self._clock, sleeper=time.sleep, on_attempt=_mark_attempted, use_real_timeout=lambda c: isinstance(c, _REAL_HTTPX_CLIENT) and _is_real_httpx_client())
            try:
                stream_cm = _open_stream(data)
                response = stream_cm.__enter__()
            except httpx.HTTPStatusError as status_err:
                code = getattr(getattr(status_err, "response", None), "status_code", None)
                if want_usage and code in (400, 422) and self._clock() < deadline:
                    stream_cm = _open_stream(build_chat_request_payload(s.llm_model, system, clean_payload, stream=True, json_mode=json_mode, supports_stream_usage=False))
                    response = stream_cm.__enter__()
                else: raise
            try:
                yield from iter_openai_chat_stream(response, deadline=deadline, clock=self._clock, timeout_error=lambda: sanitized_http_error(httpx.ReadTimeout("stream timeout"), "llm"), usage_sink=usage_sink, meta_sink=meta_sink, on_reasoning_activity=on_reasoning_activity, cancel_check=cancel_check)
            finally: stream_cm.__exit__(None, None, None)
            if meta_sink is not None and usage_sink:
                pt, ct, tt = extract_usage_tokens(usage_sink)
                if tt > 0 or pt > 0 or ct > 0: meta_sink.update(promptTokens=pt, completionTokens=ct, totalTokens=tt)
            self._llm_breaker.record_success(is_probe=llm_is_probe, generation=llm_gen)
            recorded_outcome = succeeded = True
        except httpx.HTTPError as error:
            if meta_sink is not None and isinstance(error, httpx.HTTPStatusError) and error.response is not None:
                meta_sink["upstreamHttpStatus"] = int(error.response.status_code)
            safe_error = sanitized_http_error(error, "llm")
            if circuit_acquired and attempted and is_circuit_failure(safe_error):
                self._fail_circuit(self._llm_breaker, is_probe=llm_is_probe, generation=llm_gen)
                recorded_outcome = True
            failure(operation, safe_error)
            raise safe_error from None
        except Exception as error:
            failure(operation, error)
            raise
        finally:
            if circuit_acquired and not recorded_outcome:
                self._llm_breaker.release_probe(is_probe=llm_is_probe, generation=llm_gen)
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            with lock:
                if succeeded: counts[operation + ".last_success_at"] = time.time()
                counts[operation + ".duration_ms"] += round(elapsed_ms)
            record_latency(operation, elapsed_ms)

    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]:
        return parse_json_content(content)


class EmbeddingProvider:
    """负责向量嵌入；不向调用方暴露聊天生成。"""

    def __init__(self, core: _ProviderCore): self._core = core
    @property
    def is_embedding_configured(self) -> bool: return self._core.is_embedding_configured
    @property
    def active_model_tag(self) -> str: return self._core.active_model_tag
    @property
    def vector_mode(self) -> str: return self._core.vector_mode
    @property
    def model_tag(self) -> str: return self._core.model_tag
    @property
    def redis_cache(self) -> RedisCache: return self._core.redis_cache
    @property
    def redis_connected(self) -> bool: return self._core.redis_connected
    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]: return self._core.embed(texts, input_type)
    def reset_circuit_breakers(self) -> None: self._core.reset_circuit_breakers()
    def close(self) -> None: self._core.close()


def _call_compat(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    if not kwargs:
        return fn(*args)
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return fn(*args)
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()):
        return fn(*args, **kwargs)
    filtered = {k: v for k, v in kwargs.items() if k in params}
    return fn(*args, **filtered)


class ChatProvider:
    """负责一次性/流式聊天生成和 JSON 内容解析。"""

    def __init__(self, core: _ProviderCore): self._core = core
    @property
    def is_chat_configured(self) -> bool: return self._core.is_chat_configured
    @property
    def is_fast_chat_configured(self) -> bool: return self._core.is_fast_chat_configured

    def complete(self, system: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        return _call_compat(self._core.complete, system, payload, **kwargs)

    def stream_complete(self, system: str, payload: dict[str, Any], *, json_mode: bool = True, **kwargs: Any):
        extra = dict(kwargs)
        if not json_mode:
            extra["json_mode"] = False
        return _call_compat(self._core.stream_complete, system, payload, **extra)

    def reset_circuit_breakers(self) -> None: self._core.reset_circuit_breakers()
    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]: return parse_json_content(content)


class Provider:
    """兼容外观：旧调用方继续使用 Provider，新代码可依赖窄 Provider。"""

    def __init__(self, settings: Settings):
        self.settings = settings
        self._core = _ProviderCore(settings)
        self.chat, self.embedding = ChatProvider(self._core), EmbeddingProvider(self._core)

    @property
    def is_chat_configured(self) -> bool: return self._core.is_chat_configured
    @property
    def is_fast_chat_configured(self) -> bool: return self._core.is_fast_chat_configured
    @property
    def is_embedding_configured(self) -> bool: return self._core.is_embedding_configured
    @property
    def is_vision_configured(self) -> bool: return self._core.is_vision_configured
    @property
    def active_model_tag(self) -> str: return self._core.active_model_tag
    @property
    def vector_mode(self) -> str: return self.embedding.vector_mode
    @property
    def model_tag(self) -> str: return self.embedding.model_tag
    @property
    def redis_cache(self) -> RedisCache: return self.embedding.redis_cache
    @property
    def redis_connected(self) -> bool: return self.embedding.redis_connected
    def embed(self, texts: list[str], input_type: str = "passage") -> list[list[float]]: return self.embedding.embed(texts, input_type)

    def complete(self, system: str, payload: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        return self.chat.complete(system, payload, **kwargs)

    def stream_complete(self, system: str, payload: dict[str, Any], *, json_mode: bool = True, **kwargs: Any):
        return self.chat.stream_complete(system, payload, json_mode=json_mode, **kwargs)

    def reset_circuit_breakers(self) -> None: self._core.reset_circuit_breakers()
    def circuit_breaker_snapshot(self) -> dict[str, Any]: return self._core.circuit_breaker_snapshot()
    def close(self) -> None: self._core.close()
    @staticmethod
    def parse_json_content(content: str) -> dict[str, Any]: return ChatProvider.parse_json_content(content)
