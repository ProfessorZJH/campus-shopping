"""仅接受 Java 后端持有的共享密钥。ACL 白名单在 Java 构造，前端不能直接访问此服务。"""
from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import contextvars
import hmac
import inspect
import json
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from typing import Annotated, Any, Optional
import uuid

import anyio
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.requests import ClientDisconnect

from .config import Settings
from .engine import StreamCancelled, answer, iter_answer_chunks, recall_terms
from .observability import (
    ExecutionGate,
    RequestContext,
    diagnostics,
    embedding_cache_hits,
    failure,
    parse_or_create_traceparent,
    redact_sensitive_text,
    render_prometheus_metrics,
    request_id as obs_request_id,
    span_id as obs_span_id,
    trace_flags as obs_trace_flags,
    trace_id as obs_trace_id,
)
from .image_search import search_products_by_image
from .product_index import ProductIndex
from .provider_http import request_deadline_mono
from .retrieval import KnowledgeStore

_DEFAULT_BODY_LIMIT_BYTES = 4_000_000
_MAX_DEADLINE_HEADER_SECONDS = 180.0
_MIN_DEADLINE_HEADER_SECONDS = 0.05
_LIFESPAN_CLOSE_TIMEOUT_SECONDS = 5.0
_NO_STORE_HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
}
_SSE_HEADERS = {
    "Cache-Control": "no-cache, no-store",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
}
_NO_STORE_RAW_HEADERS = [
    (b"content-type", b"application/json; charset=utf-8"),
    (b"cache-control", b"no-store"),
    (b"x-content-type-options", b"nosniff"),
]
_SAFE_SSE_EVENT_RE = re.compile(r"^[a-zA-Z0-9_.-]{1,32}$")
_SAFE_HEADER_NAME_RE = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$")
_FORBIDDEN_HTTP_EXC_HEADERS = frozenset(
    {
        "cache-control",
        "x-content-type-options",
        "x-request-id",
        "traceparent",
        "x-service-key",
        "authorization",
        "set-cookie",
    }
)
_ASCII_DIGITS_RE = re.compile(r"^[0-9]+$")
_INTERNAL_PATH_OR_TRACE_RE = re.compile(
    r"(?i)(?:Traceback \(most recent call last\)|File \"[^\"]+\"|line \d+, in [^\s]+|"
    r"[A-Za-z]:[/\\][^\s\"']+|\\\\[A-Za-z0-9_.-]+\\[^\s\"']+|"
    r"(?<![A-Za-z0-9])/(?:usr|var|etc|home|opt|app|tmp|srv|root|proc|mnt|users|data|run|lib|bin)/[^\s\"']+|"
    r"[^\s\"']+\.py(?::\d+)?|<!doctype|<html\b)"
)
_URL_SCHEME_RE = re.compile(r"(?i)[a-z][a-z0-9+.-]*://")


def _has_control_or_non_ascii(value: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) >= 127 for ch in value)


def _verify_service_key(supplied: str | None, expected: str) -> bool:
    """常量时间校验内部共享密钥，拒绝空白填充、控制字符、非 ASCII 与空/畸形配置密钥，绝不回显或记录密钥值。"""
    expected_valid = (
        isinstance(expected, str)
        and bool(expected)
        and expected == expected.strip()
        and not _has_control_or_non_ascii(expected)
    )
    expected_bytes = expected.encode("utf-8") if expected_valid else b""
    if isinstance(supplied, str):
        supplied_bytes = supplied.encode("utf-8", errors="replace")
        valid_shape = bool(supplied) and supplied == supplied.strip() and not _has_control_or_non_ascii(supplied)
    else:
        supplied_bytes = b""
        valid_shape = False
    matched = hmac.compare_digest(supplied_bytes, expected_bytes)
    return bool(expected_valid and valid_shape and matched)


def _extract_single_header(request: Request, header_name: str, fallback: str | None = None) -> tuple[bool, str | None]:
    values = request.headers.getlist(header_name)
    if len(values) > 1:
        return False, None
    if len(values) == 1:
        return True, values[0]
    return True, fallback


def _parse_deadline_seconds(request: Request) -> float | None:
    """解析上游透传的 X-Deadline-Ms 剩余预算（单位毫秒），仅接受纯 ASCII 十进制数字，非法值静默忽略并钳制在 [50ms, 180s]。"""
    ok, raw = _extract_single_header(request, "x-deadline-ms", None)
    if not ok or not isinstance(raw, str) or not raw or len(raw) > 9 or not _ASCII_DIGITS_RE.fullmatch(raw):
        return None
    try:
        ms = int(raw)
    except ValueError:
        return None
    if ms <= 0:
        return _MIN_DEADLINE_HEADER_SECONDS
    return max(_MIN_DEADLINE_HEADER_SECONDS, min(_MAX_DEADLINE_HEADER_SECONDS, ms / 1000.0))


def _sanitize_client_message(message: Any, *, fallback: str = "请求无效", max_len: int = 200) -> str:
    """净化返回给客户端的错误说明：剥离堆栈、内部文件路径、URL、凭据与控制字符。"""
    if not isinstance(message, str) or not message.strip():
        return fallback
    if _INTERNAL_PATH_OR_TRACE_RE.search(message) or _URL_SCHEME_RE.search(message):
        return fallback
    cleaned = redact_sensitive_text(message, max_len=max_len)
    if not cleaned or "[REDACTED]" in cleaned:
        return fallback
    return cleaned


def _accepts_wait_kwarg(fn: Any) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == "wait" and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


async def _safe_is_disconnected(http_request: Request) -> bool:
    """安全探测客户端是否已断开，避免在 ASGI 断开态抛出 ClientDisconnect/通道异常干扰清理。"""
    try:
        return bool(await http_request.is_disconnected())
    except asyncio.CancelledError:
        raise
    except Exception:
        return True


async def _safe_close(name: str, resource: Any, *, timeout: float | None = None) -> None:
    """安全关闭同步或异步资源（aclose/close/shutdown），对异步清理加超时保护，不吞异常日志也不阻断其余资源清理。"""
    if resource is None:
        return
    effective_timeout = _LIFESPAN_CLOSE_TIMEOUT_SECONDS if timeout is None else timeout
    aclose_fn = getattr(resource, "aclose", None)
    if callable(aclose_fn):
        try:
            result = aclose_fn()
            if inspect.isawaitable(result):
                await asyncio.wait_for(result, timeout=effective_timeout)
        except Exception as error:
            failure(f"lifespan.{name}", error)
        return
    close_fn = getattr(resource, "close", None)
    if callable(close_fn):
        try:
            result = close_fn()
            if inspect.isawaitable(result):
                await asyncio.wait_for(result, timeout=effective_timeout)
        except Exception as error:
            failure(f"lifespan.{name}", error)
        return
    shutdown_fn = getattr(resource, "shutdown", None)
    if callable(shutdown_fn):
        try:
            result = shutdown_fn(wait=False) if _accepts_wait_kwarg(shutdown_fn) else shutdown_fn()
            if inspect.isawaitable(result):
                await asyncio.wait_for(result, timeout=effective_timeout)
        except Exception as error:
            failure(f"lifespan.{name}", error)


class RequestBodyLimit:
    """同时限制有 Content-Length 和分块传输的请求，拦截 CL+TE 走私与畸形头并逐块限流，防止超大载荷耗尽内存。"""

    def __init__(self, app, limit: int):
        if isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0:
            raise ValueError("RequestBodyLimit limit must be a positive integer")
        self.app = app
        self.limit = limit

    async def _send_json_error(self, send, status: int, detail: str, *, head_only: bool = False) -> None:
        payload = json.dumps({"detail": detail}, ensure_ascii=False).encode("utf-8")
        headers = list(_NO_STORE_RAW_HEADERS) + [(b"content-length", str(len(payload)).encode("ascii"))]
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": b"" if head_only else payload, "more_body": False})

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        head_only = str(scope.get("method", "")).upper() == "HEAD"
        cl_norm_values: list[str] = []
        has_transfer_encoding = False
        for raw_name, raw_val in scope.get("headers", []):
            low_name = raw_name.lower()
            if low_name == b"transfer-encoding":
                try:
                    te_raw = raw_val.decode("ascii")
                except UnicodeDecodeError:
                    await self._send_json_error(send, 400, "传输编码头无效", head_only=head_only)
                    return
                if _has_control_or_non_ascii(te_raw) or not te_raw.strip(" "):
                    await self._send_json_error(send, 400, "传输编码头无效", head_only=head_only)
                    return
                has_transfer_encoding = True
            elif low_name == b"content-length":
                try:
                    cl_raw = raw_val.decode("ascii")
                except UnicodeDecodeError:
                    await self._send_json_error(send, 400, "请求长度头无效", head_only=head_only)
                    return
                if _has_control_or_non_ascii(cl_raw):
                    await self._send_json_error(send, 400, "请求长度头无效", head_only=head_only)
                    return
                text = cl_raw.strip(" ")
                if not text or not _ASCII_DIGITS_RE.fullmatch(text):
                    await self._send_json_error(send, 400, "请求长度头无效", head_only=head_only)
                    return
                cl_norm_values.append(text.lstrip("0") or "0")

        if has_transfer_encoding and cl_norm_values:
            await self._send_json_error(send, 400, "请求头存在传输编码与长度冲突", head_only=head_only)
            return
        if len(cl_norm_values) > 1:
            await self._send_json_error(send, 400, "请求长度头冲突", head_only=head_only)
            return
        if cl_norm_values:
            norm_cl = cl_norm_values[0]
            if len(norm_cl) > 18 or int(norm_cl) > self.limit:
                await self._send_json_error(send, 413, "请求体超过允许大小", head_only=head_only)
                return

        body = bytearray()
        single_chunk: bytes | None = None
        while True:
            message = await receive()
            msg_type = message.get("type")
            if msg_type == "http.disconnect":
                return
            if msg_type != "http.request":
                continue
            part = message.get("body") or b""
            if len(part) > self.limit - len(body):
                body.clear()
                await self._send_json_error(send, 413, "请求体超过允许大小", head_only=head_only)
                return
            more_body = bool(message.get("more_body", False))
            if not body and not more_body:
                single_chunk = bytes(part)
                break
            body.extend(part)
            if not more_body:
                break

        final_body = single_chunk if single_chunk is not None else bytes(body)
        delivered = False

        async def replay():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": final_body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


class _GuardedStreamingResponse(StreamingResponse):
    """确保在进入 body_iterator 前即发生连接异常/取消时也能触发门控回收兜底。"""

    def __init__(self, content, *, on_close, **kwargs):
        super().__init__(content, **kwargs)
        self._on_close = on_close

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._on_close()


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class IndexRequest(StrictModel):
    externalAllowed: bool = False
    documentId: str = Field(min_length=1, max_length=64)
    documentVersion: int = Field(default=1, ge=1, le=1000000)
    title: str = Field(min_length=1, max_length=120)
    content: str = Field(min_length=1, max_length=100000)


class HistoryItem(StrictModel):
    role: str = Field(pattern="^(user|assistant)$")
    content: str = Field(max_length=8000)


class Offer(StrictModel):
    skuId: str = Field(max_length=64)
    merchantId: str = Field(max_length=64)
    title: str = Field(max_length=100)
    specKey: str = Field(max_length=100)
    description: str = Field(default="", max_length=5000)
    attributes: dict[str, str] = Field(default_factory=dict, max_length=32)
    priceCent: int = Field(gt=0, le=100000000)
    available: int = Field(ge=0)


class PriorProposalItem(BaseModel):
    model_config = ConfigDict(extra="ignore")
    skuId: str = Field(default="", max_length=64)
    title: str = Field(default="", max_length=120)
    specKey: str = Field(default="", max_length=120)
    priceCent: int = Field(default=0, ge=0, le=100000000)
    merchantId: str = Field(default="", max_length=64)
    quantity: int = Field(default=1, ge=1, le=99)


class PriorProposal(BaseModel):
    model_config = ConfigDict(extra="ignore")
    totalPriceCent: int | None = Field(default=None, ge=0, le=100000000)
    items: list[PriorProposalItem] = Field(default_factory=list, max_length=20)


class UiState(BaseModel):
    model_config = ConfigDict(extra="ignore")
    selectedSkuIds: list[str] = Field(default_factory=list, max_length=20)
    itemQuantities: dict[str, int] = Field(default_factory=dict, max_length=20)
    activeCanvasTab: Optional[str] = None


class QueryRequest(StrictModel):
    externalDocumentIds: list[str] = Field(default_factory=list, max_length=1000)
    question: str = Field(min_length=1, max_length=2000)
    allowedDocumentIds: list[str] = Field(max_length=1000)
    offers: list[Offer] = Field(max_length=300)
    retrievalQuery: str = Field(default="", max_length=2000)
    history: list[HistoryItem] = Field(default_factory=list, max_length=12)
    semanticSkuIds: list[str] = Field(default_factory=list, max_length=300)
    priorProposal: PriorProposal | None = None
    excludeSkuIds: list[str] = Field(default_factory=list, max_length=100)
    uiState: Optional[UiState] = None
    answerPreview: bool = True
    streamText: bool = False
    streamBlocks: bool = False


class RecallRequest(StrictModel):
    question: str = Field(min_length=1, max_length=2000)
    history: list[HistoryItem] = Field(default_factory=list, max_length=12)
    priorProposal: PriorProposal | None = None
    excludeSkuIds: list[str] = Field(default_factory=list, max_length=100)
    uiState: Optional[UiState] = None


class ProductRecord(StrictModel):
    productId: str = Field(min_length=1, max_length=64)
    merchantId: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=5000)
    categoryCode: str = Field(min_length=1, max_length=32)
    specs: list[str] = Field(min_length=1, max_length=20)


class ProductIndexRequest(StrictModel):
    products: list[ProductRecord] = Field(min_length=1, max_length=100)


class ProductSearchRequest(StrictModel):
    query: str = Field(min_length=1, max_length=2000)
    limit: int = Field(default=80, ge=1, le=100)


class ProductDeleteRequest(StrictModel):
    productIds: list[str] = Field(min_length=1, max_length=100)


class ExtractRequest(StrictModel):
    filename: str = Field(min_length=1, max_length=120)
    contentType: str = Field(default="", max_length=100)
    base64: str = Field(max_length=2800000)


class ImageSearchOffer(StrictModel):
    productId: str = Field(min_length=1, max_length=64)
    title: str = Field(min_length=1, max_length=200)
    categoryCode: str = Field(default="", max_length=64)
    description: str = Field(default="", max_length=5000)
    specs: list[str] = Field(default_factory=list, max_length=20)
    minPriceCent: int = Field(default=0, ge=0)
    totalAvailable: int = Field(default=0, ge=0)


class ImageSearchRequest(StrictModel):
    filename: str = Field(default="", max_length=200)
    contentType: str = Field(default="", max_length=64)
    base64: str = Field(min_length=1, max_length=2800000)
    hint: str = Field(default="", max_length=200)
    limit: int = Field(default=8, ge=1, le=20)
    offers: list[ImageSearchOffer] = Field(default_factory=list, max_length=200)


class ProviderKeySnapshotModel(StrictModel):
    keyId: str = Field(min_length=1, max_length=64)
    label: str = Field(default="", max_length=64)
    apiKey: str = Field(default="", max_length=1024)
    keyMask: str = Field(default="****", max_length=32)
    weight: int = Field(default=100, ge=1, le=10000)
    status: str = Field(default="ACTIVE", max_length=24)


class ProviderSnapshotItemModel(StrictModel):
    providerId: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=80)
    protocol: str = Field(default="OPENAI_COMPAT", max_length=32)
    baseUrl: str = Field(min_length=1, max_length=512)
    egressProxyUrl: str = Field(default="", max_length=512)
    connectTimeoutMs: int = Field(default=8000, ge=500, le=60000)
    readTimeoutMs: int = Field(default=60000, ge=1000, le=300000)
    enabled: bool = True
    keys: list[ProviderKeySnapshotModel] = Field(default_factory=list, max_length=64)
    extraHeaders: dict[str, str] = Field(default_factory=dict)
    endpointPaths: dict[str, str] = Field(default_factory=dict)
    compatOptions: dict[str, Any] = Field(default_factory=dict)


class RouteTargetSnapshotModel(StrictModel):
    targetId: str = Field(default="", max_length=64)
    providerId: str = Field(min_length=1, max_length=64)
    upstreamModel: str = Field(min_length=1, max_length=128)
    priority: int = Field(default=10, ge=0, le=10000)
    weight: int = Field(default=100, ge=1, le=10000)
    dimensions: Optional[int] = Field(default=None)
    enabled: bool = True


class RoutingPolicySnapshotModel(StrictModel):
    capability: str = Field(min_length=1, max_length=32)
    strategy: str = Field(default="PRIORITY_FAILOVER", max_length=32)
    maxAttempts: int = Field(default=3, ge=1, le=10)
    firstTokenTimeoutMs: int = Field(default=15000, ge=1000, le=120000)
    fallbackToEnv: bool = True
    cbFailureThreshold: int = Field(default=3, ge=1, le=20)
    cbCooldownSeconds: int = Field(default=20, ge=5, le=3600)
    targets: list[RouteTargetSnapshotModel] = Field(default_factory=list, max_length=64)


class ProviderSnapshotRequest(StrictModel):
    revision: int = Field(ge=0)
    providers: list[ProviderSnapshotItemModel] = Field(default_factory=list, max_length=128)
    policies: list[RoutingPolicySnapshotModel] = Field(default_factory=list, max_length=16)


class ProviderProbeRequest(StrictModel):
    capability: str = Field(default="CHAT_MAIN", min_length=1, max_length=32)
    protocol: str = Field(default="OPENAI_COMPAT", min_length=1, max_length=32)
    baseUrl: str = Field(min_length=1, max_length=512)
    egressProxyUrl: str = Field(default="", max_length=512)
    apiKey: str = Field(min_length=1, max_length=1024)
    model: str = Field(min_length=1, max_length=128)
    timeoutMs: int = Field(default=10000, ge=1000, le=30000)
    dimensions: Optional[int] = Field(default=None)
    extraHeaders: dict[str, str] = Field(default_factory=dict)
    endpointPaths: dict[str, str] = Field(default_factory=dict)
    compatOptions: dict[str, Any] = Field(default_factory=dict)


class ProviderDiscoverModelsRequest(StrictModel):
    protocol: str = Field(default="OPENAI_COMPAT", min_length=1, max_length=32)
    baseUrl: str = Field(min_length=1, max_length=512)
    egressProxyUrl: str = Field(default="", max_length=512)
    apiKey: str = Field(min_length=1, max_length=1024)
    extraHeaders: dict[str, str] = Field(default_factory=dict)
    endpointPaths: dict[str, str] = Field(default_factory=dict)
    timeoutMs: int = Field(default=12000, ge=1000, le=30000)


class ProviderPlaygroundRequest(StrictModel):
    capability: str = Field(default="CHAT_MAIN", min_length=1, max_length=32)
    prompt: str = Field(default="", max_length=2000)
    secondText: str = Field(default="", max_length=2000)
    documents: list[str] = Field(default_factory=list, max_length=20)
    imageBase64: str = Field(default="", max_length=2800000)
    simulatePrimaryFailure: bool = False
    maxTokens: int = Field(default=256, ge=16, le=2048)
    timeoutMs: int = Field(default=20000, ge=1000, le=120000)


class ProviderResetHealthRequest(StrictModel):
    capability: str = Field(default="", max_length=32)
    providerId: str = Field(default="", max_length=64)
    keyId: str = Field(default="", max_length=64)


def create_app(settings: Settings | None = None):
    settings = settings or Settings.from_env()
    settings.validate()
    store = KnowledgeStore(settings)
    products = ProductIndex(settings, store.provider)
    gate = ExecutionGate(settings.max_concurrent_requests)

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            with anyio.CancelScope(shield=True):
                products_ref = getattr(app.state, "products", None)
                has_products_closer = products_ref is not None and (
                    callable(getattr(products_ref, "aclose", None)) or callable(getattr(products_ref, "close", None))
                )
                await _safe_close("products", products_ref)
                if products_ref is not None and not has_products_closer:
                    await _safe_close("products.client", getattr(products_ref, "_client", None))
                await _safe_close("executor", getattr(app.state, "executor", None))
                await _safe_close("store", getattr(app.state, "store", None))

    app = FastAPI(
        title="校园导购检索服务",
        version="1.0.0",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.store = store
    app.state.products = products
    app.state.gate = gate
    app.state.provider_router = store.provider.router

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(_request: Request, exc: RequestValidationError):
        sanitized_errors = []
        for err in exc.errors()[:20]:
            loc: list[str | int] = []
            for seg in err.get("loc", ()):
                if isinstance(seg, int) and not isinstance(seg, bool):
                    loc.append(seg)
                elif isinstance(seg, str):
                    loc.append(_sanitize_client_message(seg, fallback="field", max_len=64))
            sanitized_errors.append(
                {
                    "loc": loc,
                    "type": _sanitize_client_message(str(err.get("type", "value_error")), fallback="value_error", max_len=64),
                    "msg": _sanitize_client_message(err.get("msg", "请求参数校验失败"), fallback="请求参数校验失败"),
                }
            )
        return JSONResponse(status_code=422, content={"detail": sanitized_errors}, headers=_NO_STORE_HEADERS)

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_exception(_request: Request, exc: StarletteHTTPException):
        detail = _sanitize_client_message(exc.detail, fallback="请求处理失败") if isinstance(exc.detail, str) else "请求处理失败"
        headers = dict(_NO_STORE_HEADERS)
        if exc.headers:
            for k, v in exc.headers.items():
                if (
                    isinstance(k, str)
                    and isinstance(v, str)
                    and _SAFE_HEADER_NAME_RE.fullmatch(k)
                    and k.lower() not in _FORBIDDEN_HTTP_EXC_HEADERS
                    and not _has_control_or_non_ascii(v)
                ):
                    headers[k] = v
        return JSONResponse(status_code=exc.status_code, content={"detail": detail}, headers=headers)

    @app.exception_handler(Exception)
    async def handle_unexpected_exception(request: Request, exc: Exception):
        saved_ctx = request.scope.get("_campus_request_context")
        if isinstance(saved_ctx, tuple) and len(saved_ctx) == 5:
            rid, tid, sid, flg, outbound_tp = saved_ctx
        else:
            rid = uuid.uuid4().hex
            tid, sid, flg, outbound_tp = parse_or_create_traceparent(None)
        req_tok = obs_request_id.set(rid)
        tid_tok = obs_trace_id.set(tid)
        sid_tok = obs_span_id.set(sid)
        flg_tok = obs_trace_flags.set(flg)
        try:
            failure("http.unhandled", exc)
        finally:
            obs_request_id.reset(req_tok)
            obs_trace_id.reset(tid_tok)
            obs_span_id.reset(sid_tok)
            obs_trace_flags.reset(flg_tok)
        headers = dict(_NO_STORE_HEADERS)
        headers["X-Request-ID"] = rid
        headers["traceparent"] = outbound_tp
        return JSONResponse(status_code=500, content={"detail": "服务内部错误"}, headers=headers)

    def authorized(request: Request, x_service_key: Annotated[str | None, Header()] = None):
        single, raw_key = _extract_single_header(request, "x-service-key", x_service_key)
        if not single or not _verify_service_key(raw_key, settings.api_key):
            raise HTTPException(401, "服务身份无效")

    app.add_middleware(RequestBodyLimit, limit=_DEFAULT_BODY_LIMIT_BYTES)
    app.add_middleware(RequestContext)

    def _chat_configured() -> bool:
        p = store.provider
        router = getattr(p, "router", None)
        if router is not None:
            if router.has_db_routes("CHAT_MAIN"):
                return True
            if not router.is_fallback_to_env_enabled("CHAT_MAIN"):
                return False
        return bool(getattr(store.settings, "llm_key", ""))

    def _embedding_configured() -> bool:
        p = store.provider
        router = getattr(p, "router", None)
        if router is not None:
            if router.has_db_routes("EMBEDDING"):
                return True
            if not router.is_fallback_to_env_enabled("EMBEDDING"):
                return False
        return bool(getattr(store.settings, "embedding_key", ""))

    @app.get("/health")
    def health():
        return JSONResponse(
            content={
                "status": "UP",
                "llmConfigured": _chat_configured(),
                "retrievalMode": store.provider.vector_mode,
                "vectorStore": "MILVUS" if store.vector_backend == "milvus" else "LOCAL_SQLITE",
                "productIndex": "MILVUS" if products.enabled else "DISABLED",
                "redisConnected": store.provider.redis_connected,
                "embeddingCacheHits": embedding_cache_hits(),
                "providerRevision": app.state.provider_router.current_revision,
            },
            headers=_NO_STORE_HEADERS,
        )

    @app.get("/ready", dependencies=[Depends(authorized)])
    def readiness():
        # 本地事实可读决定就绪；外部依赖只报告最近实际调用，不为探针额外发送数据。
        try:
            with store.lock:
                store.db.execute("SELECT 1").fetchone()
        except Exception:
            return JSONResponse(
                status_code=503,
                content={"status": "DOWN", "storage": "UNAVAILABLE", "execution": gate.snapshot()},
                headers=_NO_STORE_HEADERS,
            )
        values = diagnostics()
        dependencies = {}
        for name, configured in [
            ("llm", _chat_configured()),
            ("embedding", _embedding_configured()),
            ("product.search", products.enabled),
            ("milvus.knowledge", store.vector_backend == "milvus"),
            ("knowledge.index", True),
        ]:
            success = values.get(name + ".last_success_at", 0)
            failed = values.get(name + ".last_failure_at", 0)
            dependencies[name] = {
                "configured": configured,
                "state": "DISABLED" if not configured else "DEGRADED" if failed > success else "UP" if success else "UNVERIFIED",
                "lastSuccessAt": success or None,
                "lastFailureAt": failed or None,
            }
        degraded = any(d["configured"] and d["state"] in ("DEGRADED", "UNVERIFIED") for d in dependencies.values())
        return JSONResponse(
            content={
                "status": "DEGRADED" if degraded else "UP",
                "storage": "UP",
                "execution": gate.snapshot(),
                "dependencies": dependencies,
            },
            headers=_NO_STORE_HEADERS,
        )

    @app.post("/v1/index", dependencies=[Depends(authorized)])
    def index(request: IndexRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "索引服务繁忙")
        try:
            return {
                "chunks": store.index(
                    request.documentId,
                    request.title,
                    request.content,
                    version=request.documentVersion,
                    external_allowed=request.externalAllowed,
                ),
                "mode": store.provider.vector_mode if request.externalAllowed else "LOCAL_CHAR_NGRAM_DEMO",
            }
        except ValueError as e:
            raise HTTPException(400, _sanitize_client_message(str(e), fallback="索引请求参数无效")) from None
        except Exception as error:
            failure("knowledge.index", error)
            raise HTTPException(503, "索引依赖不可用，请重试") from None
        finally:
            gate.release()

    @app.delete("/v1/index/{document_id}", dependencies=[Depends(authorized)])
    def delete(document_id: str):
        if not document_id.strip() or len(document_id) > 64 or _has_control_or_non_ascii(document_id):
            raise HTTPException(400, "编号无效")
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "索引服务繁忙")
        try:
            store.delete(document_id)
            return {"deleted": True}
        except Exception as error:
            failure("knowledge.delete", error)
            raise HTTPException(503, "索引删除失败") from None
        finally:
            gate.release()

    @app.post("/v1/recall", dependencies=[Depends(authorized)])
    def recall(request: RecallRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "推理服务繁忙")
        try:
            hist = [h.model_dump() for h in request.history]
            recall_kwargs: dict[str, Any] = {}
            if request.priorProposal is not None:
                recall_kwargs["prior_proposal"] = request.priorProposal.model_dump()
            if request.excludeSkuIds:
                recall_kwargs["exclude_sku_ids"] = request.excludeSkuIds
            if request.uiState is not None:
                recall_kwargs["ui_state"] = request.uiState.model_dump()
            if recall_kwargs:
                return recall_terms(store, request.question, hist, **recall_kwargs)
            return recall_terms(store, request.question, hist)
        except Exception as error:
            failure("recall", error)
            raise HTTPException(503, "检索意图暂不可用") from None
        finally:
            gate.release()

    @app.post("/v1/query", dependencies=[Depends(authorized)])
    def query(request: QueryRequest, http_request: Request):
        deadline_sec = _parse_deadline_seconds(http_request)
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "推理服务繁忙")
        deadline_tok = request_deadline_mono.set(time.monotonic() + deadline_sec) if deadline_sec is not None else None
        try:
            constraints_meta: dict[str, Any] = {}
            query_kwargs: dict[str, Any] = {}
            if request.uiState is not None:
                query_kwargs["ui_state"] = request.uiState.model_dump()
            result = answer(
                store,
                request.question,
                request.allowedDocumentIds,
                [o.model_dump() for o in request.offers],
                [h.model_dump() for h in request.history],
                request.retrievalQuery,
                request.semanticSkuIds,
                _constraints=constraints_meta,
                external_document_ids=request.externalDocumentIds,
                answer_preview=request.answerPreview,
                prior_proposal=request.priorProposal.model_dump() if request.priorProposal is not None else None,
                exclude_sku_ids=request.excludeSkuIds or None,
                **query_kwargs,
            )
            return {
                **result,
                "budgetMaxCent": constraints_meta.get("budgetMaxCent"),
                "specConstrained": bool(constraints_meta.get("specConstrained")),
            }
        except Exception as error:
            failure("query", error)
            raise HTTPException(503, "检索暂不可用") from None
        finally:
            if deadline_tok is not None:
                request_deadline_mono.reset(deadline_tok)
            gate.release()

    @app.post("/v1/query/stream", dependencies=[Depends(authorized)])
    async def query_stream(request: QueryRequest, http_request: Request):
        header_deadline_sec = _parse_deadline_seconds(http_request)
        stream_deadline_mono = (time.monotonic() + header_deadline_sec) if header_deadline_sec is not None else None
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "推理服务繁忙")

        release_lock = threading.Lock()
        released = False

        def release_gate():
            nonlocal released
            with release_lock:
                if not released:
                    released = True
                    gate.release()

        stopped = threading.Event()
        started = False

        async def on_stream_exit():
            stopped.set()
            if not started:
                release_gate()

        def event(name: str, payload: Any) -> str:
            safe_name = name if isinstance(name, str) and _SAFE_SSE_EVENT_RE.fullmatch(name) else "failed"
            try:
                encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                encoded = encoded.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
                encoded.encode("utf-8")
            except Exception as error:
                failure("query.stream.serialize", error)
                safe_name = "failed"
                encoded = '{"errorCode":"AI_UNAVAILABLE"}'
            return f"event: {safe_name}\ndata: {encoded}\n\n"

        async def generate():
            nonlocal started
            max_buffered = 32
            loop = asyncio.get_running_loop()
            queue: asyncio.Queue[tuple[str, Any] | None] = asyncio.Queue(maxsize=max_buffered + 1)
            space_available = asyncio.Event()
            space_available.set()
            pending_tasks: set[asyncio.Task[None]] = set()
            emitted_delta = False
            loop_seen_delta = False

            def _cancel_pending() -> None:
                space_available.set()
                for pending in list(pending_tasks):
                    pending.cancel()

            def _enqueue_advisory(item: tuple[str, Any]) -> None:
                if stopped.is_set() or loop.is_closed():
                    return

                def _try_put() -> None:
                    if stopped.is_set() or loop_seen_delta:
                        return
                    if queue.qsize() < max_buffered:
                        queue.put_nowait(item)
                        if queue.qsize() >= max_buffered:
                            space_available.clear()

                try:
                    loop.call_soon_threadsafe(_try_put)
                except RuntimeError:
                    pass

            def _publish_threadsafe(item: tuple[str, Any]) -> bool:
                if stopped.is_set() or loop.is_closed():
                    return False
                done = threading.Event()
                accepted = False

                def _schedule() -> None:
                    nonlocal accepted, loop_seen_delta
                    if stopped.is_set():
                        done.set()
                        return
                    if item[0] in ("delta", "reset", "block_start", "block_delta", "ui_block", "block_end"):
                        loop_seen_delta = True
                    if queue.qsize() < max_buffered:
                        queue.put_nowait(item)
                        if queue.qsize() >= max_buffered:
                            space_available.clear()
                        accepted = True
                        done.set()
                        return

                    async def _wait_put() -> None:
                        nonlocal accepted
                        try:
                            while queue.qsize() >= max_buffered:
                                if stopped.is_set():
                                    return
                                space_available.clear()
                                await space_available.wait()
                            if stopped.is_set():
                                return
                            queue.put_nowait(item)
                            if queue.qsize() >= max_buffered:
                                space_available.clear()
                            accepted = True
                        except asyncio.CancelledError:
                            pass
                        finally:
                            pending_tasks.discard(task)
                            done.set()

                    task = loop.create_task(_wait_put())
                    pending_tasks.add(task)

                try:
                    loop.call_soon_threadsafe(_schedule)
                except RuntimeError:
                    return False
                while not done.wait(timeout=0.05):
                    if stopped.is_set() or loop.is_closed():
                        try:
                            loop.call_soon_threadsafe(_cancel_pending)
                        except RuntimeError:
                            pass
                        return False
                return accepted

            def _signal_done() -> None:
                if loop.is_closed():
                    return

                def _put_sentinel() -> None:
                    try:
                        queue.put_nowait(None)
                    except asyncio.QueueFull:
                        pass

                try:
                    loop.call_soon_threadsafe(_put_sentinel)
                except RuntimeError:
                    pass

            def progress(size):
                if stopped.is_set():
                    return True
                # 一旦进入实时文本 delta 阶段，不再下发 progress，保证 SSE 事件顺序始终合法。
                if emitted_delta:
                    return False
                _enqueue_advisory(("progress", {"bytes": size}))
                return False

            def publish(name, payload):
                _publish_threadsafe((name, payload))

            def preview(payload):
                if stopped.is_set():
                    return True
                publish("proposal_preview", payload)
                return stopped.is_set()

            revision = 1

            def emit_reset(replacement_text, reason="STREAM_RECONCILED", clear_preview=True, replacement_blocks=None):
                nonlocal emitted_delta, revision
                if stopped.is_set():
                    return True
                emitted_delta = True
                revision += 1
                reset_payload: dict[str, Any] = {
                    "schemaVersion": 2,
                    "revision": revision,
                    "reason": reason or "STREAM_RECONCILED",
                    "clearPreview": bool(clear_preview),
                    "replacementText": replacement_text or "",
                }
                if isinstance(replacement_blocks, list) and replacement_blocks:
                    reset_payload["replacementBlocks"] = replacement_blocks
                publish("reset", reset_payload)
                return stopped.is_set()

            def emit_delta(chunk, reset=False):
                nonlocal emitted_delta
                if stopped.is_set():
                    return True
                if reset:
                    return emit_reset(chunk or "", reason="STREAM_RECONCILED", clear_preview=True)
                if not chunk:
                    return False
                emitted_delta = True
                publish("delta", {"schemaVersion": 2, "revision": revision, "text": chunk})
                return stopped.is_set()

            def emit_block(event_name, block_payload):
                nonlocal emitted_delta
                if stopped.is_set():
                    return True
                if event_name not in ("block_start", "block_delta", "ui_block", "block_end"):
                    return False
                emitted_delta = True
                body = {"schemaVersion": 2, "revision": revision}
                if isinstance(block_payload, dict):
                    body.update(block_payload)
                publish(event_name, body)
                return stopped.is_set()

            def emit_stage(stage_payload):
                if stopped.is_set():
                    return True
                if not isinstance(stage_payload, dict):
                    return False
                stage_name = stage_payload.get("stage")
                if stage_name not in ("recall", "verifying", "generating"):
                    return False
                if emitted_delta:
                    return False
                publish("stage", stage_payload)
                return stopped.is_set()

            def work():
                deadline_tok = request_deadline_mono.set(stream_deadline_mono) if stream_deadline_mono is not None else None
                try:
                    chat_configured = _chat_configured()
                    enable_preview = bool(request.streamText or request.streamBlocks or chat_configured)
                    enable_delta = bool(request.streamText or request.streamBlocks)
                    enable_blocks = bool(request.streamBlocks)
                    extra_kwargs: dict[str, Any] = {}
                    if enable_preview:
                        extra_kwargs["_stream_preview"] = preview
                    if enable_delta:
                        extra_kwargs["_stream_delta"] = emit_delta
                        extra_kwargs["_stream_reset"] = emit_reset
                    if enable_blocks:
                        extra_kwargs["_stream_block"] = emit_block
                        extra_kwargs["_stream_stage"] = emit_stage
                        extra_kwargs["stream_blocks"] = True
                    if request.uiState is not None:
                        extra_kwargs["ui_state"] = request.uiState.model_dump()
                    constraints_meta: dict[str, Any] = {}
                    result = answer(
                        store,
                        request.question,
                        request.allowedDocumentIds,
                        [o.model_dump() for o in request.offers],
                        [h.model_dump() for h in request.history],
                        request.retrievalQuery,
                        request.semanticSkuIds,
                        _constraints=constraints_meta,
                        external_document_ids=request.externalDocumentIds,
                        _stream_progress=progress if chat_configured else None,
                        answer_preview=request.answerPreview,
                        prior_proposal=request.priorProposal.model_dump() if request.priorProposal is not None else None,
                        exclude_sku_ids=request.excludeSkuIds or None,
                        cancel_event=stopped,
                        **extra_kwargs,
                    )
                    if (request.streamText or request.streamBlocks) and not emitted_delta and isinstance(result, dict):
                        final_answer = result.get("answer") or ""
                        if isinstance(final_answer, str) and final_answer:
                            if enable_blocks:
                                emit_block("block_start", {"blockId": "blk-md-0", "index": 0, "kind": "markdown", "status": "streaming"})
                            for chunk in iter_answer_chunks(final_answer):
                                if stopped.is_set():
                                    raise StreamCancelled()
                                if enable_blocks:
                                    emit_block("block_delta", {"blockId": "blk-md-0", "index": 0, "kind": "markdown", "status": "streaming", "text": chunk})
                                publish("delta", {"schemaVersion": 2, "revision": revision, "text": chunk})
                            if enable_blocks:
                                emit_block("block_end", {"blockId": "blk-md-0", "index": 0, "kind": "markdown", "status": "done"})
                    completed_payload = (
                        {
                            **result,
                            "budgetMaxCent": constraints_meta.get("budgetMaxCent"),
                            "specConstrained": bool(constraints_meta.get("specConstrained")),
                        }
                        if isinstance(result, dict)
                        else result
                    )
                    publish("completed", completed_payload)
                except StreamCancelled:
                    if not stopped.is_set():
                        publish("failed", {"errorCode": "CANCELLED"})
                except Exception as error:
                    failure("query.stream", error)
                    publish("failed", {"errorCode": "AI_UNAVAILABLE"})
                finally:
                    if deadline_tok is not None:
                        request_deadline_mono.reset(deadline_tok)
                    # 必须先释放并发准入门控再投递终止哨兵，避免客户端收到结束帧时 gate.active 尚未归零。
                    release_gate()
                    _signal_done()

            try:
                if await _safe_is_disconnected(http_request):
                    stopped.set()
                    return
                ctx = contextvars.copy_context()
                thread = threading.Thread(target=ctx.run, args=(work,), name="ai-query-stream", daemon=True)
                thread.start()
                started = True
                yield event("started", {"mode": "FULL_RESPONSE" if not _chat_configured() else "UPSTREAM_STREAMING_JSON"})
                while True:
                    if await _safe_is_disconnected(http_request):
                        stopped.set()
                        break
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=0.1)
                    except asyncio.TimeoutError:
                        continue
                    if queue.qsize() < max_buffered:
                        space_available.set()
                    if item is None:
                        break
                    name, payload = item
                    if await _safe_is_disconnected(http_request):
                        stopped.set()
                        break
                    yield event(name, payload)
            except (asyncio.CancelledError, ClientDisconnect):
                stopped.set()
                raise
            except Exception as error:
                stopped.set()
                failure("query.stream", error)
                yield event("failed", {"errorCode": "AI_UNAVAILABLE"})
            finally:
                stopped.set()
                _cancel_pending()
                if not started:
                    release_gate()

        try:
            return _GuardedStreamingResponse(
                generate(),
                on_close=on_stream_exit,
                media_type="text/event-stream",
                headers=_SSE_HEADERS,
            )
        except Exception:
            release_gate()
            raise

    @app.post("/v1/products/index", dependencies=[Depends(authorized)])
    def index_products(request: ProductIndexRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "向量索引繁忙")
        try:
            return products.upsert([p.model_dump() for p in request.products])
        except ValueError as e:
            raise HTTPException(400, _sanitize_client_message(str(e), fallback="商品参数无效")) from None
        except Exception as error:
            if not getattr(error, "_observed_recorded", False):
                failure("product.index", error)
            raise HTTPException(503, "商品向量索引不可用") from None
        finally:
            gate.release()

    @app.post("/v1/products/search", dependencies=[Depends(authorized)])
    def search_products(request: ProductSearchRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "向量检索繁忙")
        try:
            return products.search(request.query, request.limit)
        except Exception as error:
            if not getattr(error, "_observed_recorded", False):
                failure("product.search", error)
            raise HTTPException(503, "商品向量检索不可用") from None
        finally:
            gate.release()

    @app.post("/v1/products/delete", dependencies=[Depends(authorized)])
    def delete_products(request: ProductDeleteRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "向量索引繁忙")
        try:
            return products.delete(request.productIds)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="商品编号无效")) from None
        except Exception as error:
            if not getattr(error, "_observed_recorded", False):
                failure("product.delete", error)
            raise HTTPException(503, "商品向量清理不可用") from None
        finally:
            gate.release()

    @app.post("/v1/products/image-search", dependencies=[Depends(authorized)])
    def image_search_products(request: ImageSearchRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "以图搜商品服务繁忙")
        try:
            return search_products_by_image(
                settings=settings,
                provider=store.provider,
                product_index=products if products.enabled else None,
                image_base64=request.base64,
                content_type=request.contentType,
                filename=request.filename,
                hint=request.hint,
                offers=[o.model_dump() for o in request.offers],
                limit=request.limit,
            )
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="图片检索参数无效")) from None
        except Exception as error:
            if not getattr(error, "_observed_recorded", False):
                failure("product.image_search", error)
            raise HTTPException(503, "以图搜商品服务暂不可用") from None
        finally:
            gate.release()

    @app.put("/v1/internal/providers/snapshot", dependencies=[Depends(authorized)])
    def apply_provider_snapshot(request: ProviderSnapshotRequest):
        try:
            result = app.state.provider_router.apply_snapshot(request.model_dump())
            return JSONResponse(content=result, headers=_NO_STORE_HEADERS)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="供应商路由快照无效")) from None

    @app.post("/v1/internal/providers/probe", dependencies=[Depends(authorized)])
    def probe_provider_endpoint(request: ProviderProbeRequest):
        try:
            result = app.state.provider_router.probe_endpoint(request.model_dump())
            return JSONResponse(content=result, headers=_NO_STORE_HEADERS)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="供应商探测参数或地址无效")) from None

    @app.post("/v1/internal/providers/discover-models", dependencies=[Depends(authorized)])
    def discover_provider_models(request: ProviderDiscoverModelsRequest):
        try:
            result = app.state.provider_router.discover_models(request.model_dump())
            return JSONResponse(content=result, headers=_NO_STORE_HEADERS)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="模型发现参数或地址无效")) from None

    @app.post("/v1/internal/providers/playground", dependencies=[Depends(authorized)])
    def run_provider_playground(request: ProviderPlaygroundRequest):
        try:
            result = app.state.provider_router.run_playground(request.model_dump())
            return JSONResponse(content=result, headers=_NO_STORE_HEADERS)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="路由演练参数无效")) from None

    @app.get("/v1/internal/providers/health", dependencies=[Depends(authorized)])
    def provider_router_health():
        return JSONResponse(content=app.state.provider_router.health_snapshot(), headers=_NO_STORE_HEADERS)

    @app.get("/v1/internal/providers/observability", dependencies=[Depends(authorized)])
    def provider_router_observability():
        return JSONResponse(content=app.state.provider_router.observability_snapshot(), headers=_NO_STORE_HEADERS)

    @app.post("/v1/internal/providers/reset-health", dependencies=[Depends(authorized)])
    def reset_provider_router_health(request: ProviderResetHealthRequest):
        try:
            result = app.state.provider_router.reset_health(
                capability=request.capability,
                provider_id=request.providerId,
                key_id=request.keyId,
            )
            return JSONResponse(content=result, headers=_NO_STORE_HEADERS)
        except ValueError as error:
            raise HTTPException(400, _sanitize_client_message(str(error), fallback="复位参数无效")) from None

    @app.get("/v1/diagnostics", dependencies=[Depends(authorized)])
    def dependency_diagnostics():
        return JSONResponse(content=diagnostics(), headers=_NO_STORE_HEADERS)

    @app.get("/metrics", dependencies=[Depends(authorized)])
    def prometheus_metrics():
        return PlainTextResponse(
            render_prometheus_metrics(
                gate.snapshot(),
                provider_metrics=app.state.provider_router.prometheus_snapshot(),
            ),
            media_type="text/plain; version=0.0.4; charset=utf-8",
            headers=_NO_STORE_HEADERS,
        )

    @app.post("/v1/extract", dependencies=[Depends(authorized)])
    def extract(request: ExtractRequest):
        if not gate.acquire(blocking=False):
            raise HTTPException(429, "文件解析服务繁忙")
        try:
            try:
                data = base64.b64decode(request.base64, validate=True)
            except Exception:
                raise HTTPException(400, "文件编码错误") from None
            if not data or len(data) > 2_000_000:
                raise HTTPException(400, "文件大小须为1至2000000字节")
            suffix = Path(request.filename).suffix.lower()
            if suffix in (".txt", ".md"):
                try:
                    text = data.decode("utf-8-sig")
                except UnicodeError:
                    raise HTTPException(400, "仅接受UTF-8文本") from None
            elif suffix == ".pdf":
                try:
                    process = subprocess.run(
                        [sys.executable, str(Path(__file__).with_name("pdf_extract.py"))],
                        input=data,
                        capture_output=True,
                        timeout=8,
                        check=False,
                    )
                    result = json.loads(process.stdout)
                    if process.returncode or "text" not in result:
                        raise ValueError()
                    text = result["text"]
                except Exception:
                    raise HTTPException(400, "PDF无法安全解析，扫描件不在本版范围") from None
            else:
                raise HTTPException(400, "仅支持TXT、MD和文本PDF")
            text = text.replace("\x00", "").strip()
            if not text or len(text) > 100000:
                raise HTTPException(400, "文字长度须为1至100000字符")
            return {"text": text}
        finally:
            gate.release()

    return app
