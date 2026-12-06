"""仅接受 Java 后端持有的共享密钥。ACL 白名单在 Java 构造，前端不能直接访问此服务。"""
from __future__ import annotations
import asyncio,base64,contextvars,json,secrets,subprocess,sys,threading
from pathlib import Path
from contextlib import asynccontextmanager
from typing import Annotated,Any
import anyio
from fastapi import FastAPI,Header,HTTPException,Depends,Request
from fastapi.responses import JSONResponse,PlainTextResponse,StreamingResponse
from pydantic import BaseModel,Field,ConfigDict
from .config import Settings
from .retrieval import KnowledgeStore
from .engine import answer,recall_terms,StreamCancelled,iter_answer_chunks
from .product_index import ProductIndex
from .observability import (
    DistributedExecutionGate,
    ExecutionGate,
    RequestContext,
    diagnostics,
    embedding_cache_hits,
    failure,
    render_prometheus_metrics,
)
from .runtime_bridge import RuntimeBridge, RuntimeBridgeError, RuntimeBridgeRequest

class RequestBodyLimit:
    """同时限制有 Content-Length 和分块传输的请求，不能只信任请求头。"""
    def __init__(self,app,limit: int):self.app,self.limit=app,limit
    async def __call__(self,scope,receive,send):
        if scope['type']!='http':return await self.app(scope,receive,send)
        body=bytearray()
        while True:
            message=await receive()
            if message['type']=='http.disconnect':return
            part=message.get('body',b'')
            if len(part)>self.limit-len(body):
                payload=json.dumps({'detail':'请求体超过允许大小'},ensure_ascii=False).encode('utf-8')
                await send({'type':'http.response.start','status':413,'headers':[(b'content-type',b'application/json; charset=utf-8')]})
                await send({'type':'http.response.body','body':payload});return
            body.extend(part)
            if not message.get('more_body',False):break
        delivered=False
        async def replay():
            nonlocal delivered
            if not delivered:
                delivered=True
                return {'type':'http.request','body':bytes(body),'more_body':False}
            return await receive()
        await self.app(scope,replay,send)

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

class StrictModel(BaseModel):model_config=ConfigDict(extra='forbid')
class IndexRequest(StrictModel):
    externalAllowed: bool=False
    documentId: str=Field(min_length=1,max_length=64)
    documentVersion: int=Field(default=1,ge=1,le=1000000)
    title: str=Field(min_length=1,max_length=120)
    content: str=Field(min_length=1,max_length=100000)
class HistoryItem(StrictModel):
    role: str=Field(pattern='^(user|assistant)$')
    content: str=Field(max_length=8000)
class Offer(StrictModel):
    skuId: str=Field(max_length=64);merchantId: str=Field(max_length=64)
    title: str=Field(max_length=100);specKey: str=Field(max_length=100)
    description: str=Field(default='',max_length=5000)
    attributes: dict[str,str]=Field(default_factory=dict,max_length=32)
    priceCent: int=Field(gt=0,le=100000000);available: int=Field(ge=0)
class QueryRequest(StrictModel):
    externalDocumentIds: list[str]=Field(default_factory=list,max_length=1000)
    question: str=Field(min_length=1,max_length=2000)
    allowedDocumentIds: list[str]=Field(max_length=1000)
    offers: list[Offer]=Field(max_length=300)
    retrievalQuery: str=Field(default="",max_length=2000)
    history: list[HistoryItem]=Field(default_factory=list,max_length=12)
    semanticSkuIds: list[str]=Field(default_factory=list,max_length=300)
    answerPreview: bool=True
    streamText: bool=False
class RecallRequest(StrictModel):
    question: str=Field(min_length=1,max_length=2000)
    history: list[HistoryItem]=Field(default_factory=list,max_length=12)
class ProductRecord(StrictModel):
    productId: str=Field(min_length=1,max_length=64)
    merchantId: str=Field(min_length=1,max_length=64)
    title: str=Field(min_length=1,max_length=100)
    description: str=Field(default='',max_length=5000)
    categoryCode: str=Field(min_length=1,max_length=32)
    specs: list[str]=Field(min_length=1,max_length=20)
class ProductIndexRequest(StrictModel):
    products: list[ProductRecord]=Field(min_length=1,max_length=100)
class ProductSearchRequest(StrictModel):
    query: str=Field(min_length=1,max_length=2000)
    limit: int=Field(default=80,ge=1,le=100)
class ProductDeleteRequest(StrictModel):
    productIds: list[str]=Field(min_length=1,max_length=100)
class ExtractRequest(StrictModel):
    filename: str=Field(min_length=1,max_length=120)
    contentType: str=Field(default='',max_length=100)
    base64: str=Field(max_length=2800000)

def create_app(settings: Settings|None=None):
    settings=settings or Settings.from_env();settings.validate();store=KnowledgeStore(settings);products=ProductIndex(settings,store.provider)
    gate=(
        DistributedExecutionGate(
            settings.max_concurrent_requests,
            redis_cache=store.provider.redis_cache,
            enabled=True,
            namespace=settings.redis_namespace,
        )
        if (settings.distributed_gate_enabled and settings.redis_url)
        else ExecutionGate(settings.max_concurrent_requests)
    )
    @asynccontextmanager
    async def lifespan(app):
        yield
        store.close()
    app=FastAPI(title='校园导购检索服务',version='1.0.0',lifespan=lifespan,docs_url=None,redoc_url=None,openapi_url=None)
    app.state.store=store;app.state.products=products;app.state.gate=gate;app.state.runtime_bridge=RuntimeBridge(settings)
    def authorized(x_service_key: Annotated[str|None,Header()]=None):
        if x_service_key is None or not secrets.compare_digest(x_service_key,settings.api_key):raise HTTPException(401,'服务身份无效')
    app.add_middleware(RequestBodyLimit, limit=4_000_000)
    app.add_middleware(RequestContext)
    @app.get('/health')
    def health():return {'status':'UP','llmConfigured':bool(settings.llm_key),'retrievalMode':store.provider.vector_mode,'vectorStore':'QDRANT' if settings.qdrant_url else 'LOCAL_SQLITE','productIndex':'MILVUS' if products.enabled else 'DISABLED','redisConnected':store.provider.redis_connected,'embeddingCacheHits':embedding_cache_hits()}
    @app.get('/ready',dependencies=[Depends(authorized)])
    def readiness():
        # 本地事实可读决定就绪；外部依赖只报告最近实际调用，不为探针额外发送数据。
        try:
            with store.lock:store.db.execute('SELECT 1').fetchone()
        except Exception:
            return JSONResponse(status_code=503,content={'status':'DOWN','storage':'UNAVAILABLE','execution':gate.snapshot()})
        values=diagnostics();dependencies={}
        for name,configured in [('llm',bool(settings.llm_key)),('embedding',bool(settings.embedding_key)),('product.search',products.enabled),('qdrant',bool(settings.qdrant_url)),('knowledge.index',True)]:
            success=values.get(name+'.last_success_at',0);failed=values.get(name+'.last_failure_at',0)
            dependencies[name]={'configured':configured,'state':'DISABLED' if not configured else 'DEGRADED' if failed>success else 'UP' if success else 'UNVERIFIED','lastSuccessAt':success or None,'lastFailureAt':failed or None}
        degraded=any(d['configured'] and d['state'] in ('DEGRADED','UNVERIFIED') for d in dependencies.values())
        return {'status':'DEGRADED' if degraded else 'UP','storage':'UP','execution':gate.snapshot(),'dependencies':dependencies}
    @app.post('/internal/v1/agent/runtime/turn')
    def agent_runtime_turn(
        request: RuntimeBridgeRequest,
        x_service_key: Annotated[str | None, Header(alias="X-Service-Key")] = None,
        x_agent_capability: Annotated[str | None, Header(alias="X-Agent-Capability")] = None,
        x_agent_capability_signature: Annotated[str | None, Header(alias="X-Agent-Capability-Signature")] = None,
        x_agent_capability_digest: Annotated[str | None, Header(alias="X-Agent-Capability-Digest")] = None,
        x_request_id: Annotated[str | None, Header(alias="X-Request-ID")] = None,
    ):
        if not x_service_key or not secrets.compare_digest(x_service_key, settings.api_key):
            return JSONResponse(status_code=401, content={"errorCode": "AUTH_INVALID"})
        if not x_request_id or x_request_id != request.requestId:
            return JSONResponse(status_code=422, content={"errorCode": "REQUEST_ID_INVALID"})
        if not gate.acquire(blocking=False):
            return JSONResponse(status_code=429, content={"errorCode": "RUNTIME_BUSY"})
        try:
            return app.state.runtime_bridge.turn(
                request,
                service_key=x_service_key or "",
                capability=x_agent_capability,
                signature=x_agent_capability_signature,
                capability_digest=x_agent_capability_digest,
            ).model_dump(by_alias=True, exclude_none=True)
        except RuntimeBridgeError as error:
            return JSONResponse(status_code=error.status, content={"errorCode": error.code})
        except Exception as error:
            failure("agent.runtime", error)
            return JSONResponse(status_code=503, content={"errorCode": "AI_UNAVAILABLE"})
        finally:
            gate.release()
    @app.post('/v1/index',dependencies=[Depends(authorized)])
    def index(request: IndexRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'索引服务繁忙')
        try:return {'chunks':store.index(request.documentId,request.title,request.content,version=request.documentVersion,external_allowed=request.externalAllowed),'mode':store.provider.vector_mode if request.externalAllowed else 'LOCAL_CHAR_NGRAM_DEMO'}
        except ValueError as e:raise HTTPException(400,str(e)) from None
        except Exception as error:
            raise HTTPException(503,'索引依赖不可用，请重试') from None
        finally:gate.release()
    @app.delete('/v1/index/{document_id}',dependencies=[Depends(authorized)])
    def delete(document_id: str):
        if len(document_id)>64:raise HTTPException(400,'编号无效')
        if not gate.acquire(blocking=False):raise HTTPException(429,'索引服务繁忙')
        try:store.delete(document_id);return {'deleted':True}
        except Exception as error:
            failure('knowledge.delete', error)
            raise HTTPException(503,'索引删除失败') from None
        finally:gate.release()
    @app.post('/v1/recall',dependencies=[Depends(authorized)])
    def recall(request: RecallRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'推理服务繁忙')
        try:return recall_terms(store,request.question,[h.model_dump() for h in request.history])
        except Exception as error:
            failure('recall', error)
            raise HTTPException(503,'检索意图暂不可用') from None
        finally:gate.release()
    @app.post('/v1/query',dependencies=[Depends(authorized)])
    def query(request: QueryRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'推理服务繁忙')
        try:return answer(store,request.question,request.allowedDocumentIds,[o.model_dump() for o in request.offers],[h.model_dump() for h in request.history],request.retrievalQuery,request.semanticSkuIds,external_document_ids=request.externalDocumentIds,answer_preview=request.answerPreview)
        except Exception as error:
            failure('query', error)
            raise HTTPException(503,'检索暂不可用') from None
        finally:gate.release()
    @app.post('/v1/query/stream',dependencies=[Depends(authorized)])
    async def query_stream(request: QueryRequest, http_request: Request):
        # 显式捕获本次请求的分布式租约令牌，确保跨线程进入流式后台线程后仍精确释放自身租约。
        has_token_handoff = hasattr(gate, 'pop_context_token')
        uses_redis_gate = bool(
            has_token_handoff
            and getattr(gate, 'enabled', False)
            and getattr(gate, 'redis_cache', None) is not None
        )
        def _acquire_gate_handoff():
            if not gate.acquire(blocking=False):
                return False, None
            return True, (gate.pop_context_token() if has_token_handoff else None)
        if uses_redis_gate:
            acquired, lease_token = await asyncio.to_thread(_acquire_gate_handoff)
        else:
            acquired, lease_token = _acquire_gate_handoff()
        if not acquired:
            raise HTTPException(429,'推理服务繁忙')
        release_lock=threading.Lock();released=False
        def release_gate():
            nonlocal released
            with release_lock:
                if not released:
                    released=True
                    if has_token_handoff:
                        gate.release(lease_token)
                    else:
                        gate.release()
        async def release_gate_async():
            if released:
                return
            if uses_redis_gate:
                with anyio.CancelScope(shield=True):
                    await asyncio.to_thread(release_gate)
            else:
                release_gate()
        stopped = threading.Event()
        started = False
        async def on_stream_exit():
            stopped.set()
            if not started:
                await release_gate_async()
        def event(name,payload):return 'event: '+name+'\ndata: '+json.dumps(payload,ensure_ascii=False,separators=(',',':'))+'\n\n'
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
                    if item[0] == 'delta':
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
                _enqueue_advisory(('progress', {'bytes': size}))
                return False

            def publish(name, payload):
                _publish_threadsafe((name, payload))

            def preview(payload):
                if stopped.is_set():
                    return True
                publish('proposal_preview', payload)
                return stopped.is_set()

            def emit_delta(chunk, reset=False):
                nonlocal emitted_delta
                if stopped.is_set():
                    return True
                if not chunk:
                    return False
                emitted_delta = True
                payload = {'text': chunk}
                if reset:
                    payload['reset'] = True
                publish('delta', payload)
                return stopped.is_set()

            def work():
                try:
                    enable_preview = bool(request.streamText or settings.llm_key)
                    enable_delta = bool(request.streamText)
                    extra_kwargs = {}
                    if enable_preview:
                        extra_kwargs['_stream_preview'] = preview
                    if enable_delta:
                        extra_kwargs['_stream_delta'] = emit_delta
                    result = answer(
                        store,
                        request.question,
                        request.allowedDocumentIds,
                        [o.model_dump() for o in request.offers],
                        [h.model_dump() for h in request.history],
                        request.retrievalQuery,
                        request.semanticSkuIds,
                        external_document_ids=request.externalDocumentIds,
                        _stream_progress=progress if settings.llm_key else None,
                        answer_preview=request.answerPreview,
                        **extra_kwargs,
                    )
                    if request.streamText and not emitted_delta and isinstance(result, dict):
                        final_answer = result.get('answer') or ''
                        if isinstance(final_answer, str) and final_answer:
                            for chunk in iter_answer_chunks(final_answer):
                                if stopped.is_set():
                                    raise StreamCancelled()
                                publish('delta', {'text': chunk})
                    publish('completed', result)
                except StreamCancelled:
                    if not stopped.is_set():
                        publish('failed', {'errorCode': 'CANCELLED'})
                except Exception as error:
                    failure('query.stream', error)
                    publish('failed', {'errorCode': 'AI_UNAVAILABLE'})
                finally:
                    # 必须先释放并发准入门控再投递终止哨兵，避免客户端收到结束帧时 gate.active 尚未归零。
                    release_gate()
                    _signal_done()

            try:
                if await http_request.is_disconnected():
                    stopped.set()
                    return
                ctx = contextvars.copy_context()
                thread = threading.Thread(target=ctx.run, args=(work,), name='ai-query-stream', daemon=True)
                thread.start()
                started = True
                yield event('started', {'mode': 'FULL_RESPONSE' if not settings.llm_key else 'UPSTREAM_STREAMING_JSON'})
                while True:
                    if await http_request.is_disconnected():
                        stopped.set()
                        break
                    try:
                        item = await asyncio.wait_for(queue.get(), timeout=0.25)
                    except asyncio.TimeoutError:
                        continue
                    if queue.qsize() < max_buffered:
                        space_available.set()
                    if item is None:
                        break
                    name, payload = item
                    if await http_request.is_disconnected():
                        stopped.set()
                        break
                    yield event(name, payload)
            except asyncio.CancelledError:
                stopped.set()
                raise
            finally:
                stopped.set()
                _cancel_pending()
                if not started:
                    await release_gate_async()
        try:
            return _GuardedStreamingResponse(
                generate(),
                on_close=on_stream_exit,
                media_type='text/event-stream',
            )
        except Exception:
            await release_gate_async()
            raise
    @app.post('/v1/products/index',dependencies=[Depends(authorized)])
    def index_products(request: ProductIndexRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'向量索引繁忙')
        try:return products.upsert([p.model_dump() for p in request.products])
        except ValueError as e:raise HTTPException(400,str(e)) from None
        except Exception as error:
            if not getattr(error, '_observed_recorded', False):
                failure('product.index', error)
            raise HTTPException(503,'商品向量索引不可用') from None
        finally:gate.release()
    @app.post('/v1/products/search',dependencies=[Depends(authorized)])
    def search_products(request: ProductSearchRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'向量检索繁忙')
        try:return products.search(request.query,request.limit)
        except Exception as error:
            if not getattr(error, '_observed_recorded', False):
                failure('product.search', error)
            raise HTTPException(503,'商品向量检索不可用') from None
        finally:gate.release()
    @app.post('/v1/products/delete',dependencies=[Depends(authorized)])
    def delete_products(request: ProductDeleteRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'向量索引繁忙')
        try:return products.delete(request.productIds)
        except ValueError as error:raise HTTPException(400,str(error)) from None
        except Exception as error:
            if not getattr(error, '_observed_recorded', False):
                failure('product.delete', error)
            raise HTTPException(503,'商品向量清理不可用') from None
        finally:gate.release()
    @app.get('/v1/diagnostics',dependencies=[Depends(authorized)])
    def dependency_diagnostics():return diagnostics()
    @app.get('/metrics',dependencies=[Depends(authorized)])
    def prometheus_metrics():
        return PlainTextResponse(
            render_prometheus_metrics(gate.snapshot()),
            media_type='text/plain; version=0.0.4; charset=utf-8',
        )
    @app.post('/v1/extract',dependencies=[Depends(authorized)])
    def extract(request: ExtractRequest):
        if not gate.acquire(blocking=False):raise HTTPException(429,'文件解析服务繁忙')
        try:
            try:data=base64.b64decode(request.base64,validate=True)
            except Exception:raise HTTPException(400,'文件编码错误') from None
            if not data or len(data)>2_000_000:raise HTTPException(400,'文件大小须为1至2000000字节')
            suffix=Path(request.filename).suffix.lower()
            if suffix in ('.txt','.md'):
                try:text=data.decode('utf-8-sig')
                except UnicodeError:raise HTTPException(400,'仅接受UTF-8文本') from None
            elif suffix=='.pdf':
                try:
                    process=subprocess.run([sys.executable,str(Path(__file__).with_name('pdf_extract.py'))],input=data,capture_output=True,timeout=8,check=False)
                    result=json.loads(process.stdout)
                    if process.returncode or 'text' not in result:raise ValueError()
                    text=result['text']
                except Exception:raise HTTPException(400,'PDF无法安全解析，扫描件不在本版范围') from None
            else:raise HTTPException(400,'仅支持TXT、MD和文本PDF')
            text=text.replace('\x00','').strip()
            if not text or len(text)>100000:raise HTTPException(400,'文字长度须为1至100000字符')
            return {'text':text}
        finally:gate.release()
    return app
