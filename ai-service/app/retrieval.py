"""BM25、向量检索和 RRF。无真实向量模型时明确标记字符特征演示模式。"""
from __future__ import annotations
import hashlib,json,math,re,sqlite3,threading,time,uuid
from collections import Counter, OrderedDict
from dataclasses import asdict
from pathlib import Path
from typing import Any
import httpx
from .config import Settings
from .http_limits import bounded_json
from .egress import minimized, audit
from .observability import counts, failure, lock, observed
from .ranking import reciprocal_rank_fusion, stable_top_k
from .retrieval_cache import RetrievalCache
from .sqlite_migration import create_schema, DOC_COLUMNS, CHUNK_COLUMNS

# 未获服务端外发许可的文档只回传受控标识；原文与标题留在检索服务内。
INTERNAL_TITLE='内部资料'
INTERNAL_SNIPPET='内部资料来源，原文片段不公开展示'

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9_]+")
_CJK_SEQ_RE = re.compile(r"[\u3400-\u9fff]+")
_CLAUSE_SPLIT_RE = re.compile(r"[，,。；;！？!?\n]+")
_SERVICE_FOCUS_RE = re.compile(
    r"规则|规定|政策|须知|说明|流程|办法|细则|规范|指南|标准|质保|保修|换新|调换|退换|退款|退货|售后|"
    r"自提|取货|分单|拆单|营业|配送|支付|付款|发票|条件|要求|限制|时限|时间|费用|"
    r"顺便|另外|请问|怎么|如何|怎样|多久|几点|多少|在哪|哪里|位置|地址|能否|是否|能不能|可以吗|吗$|呢$"
)
_KNOWLEDGE_NOISE_PHRASES = (
    "请问", "一下", "帮我", "给我", "顺便", "另外", "同时", "问下", "查下", "确认下", "看看",
    "怎么", "如何", "怎样", "什么", "哪些", "有没有", "能不能", "可以", "是否", "能否",
    "如果", "的话", "就是", "这个", "那个", "这些", "那些", "以及", "或者", "还有", "但是", "不过",
)


def tokens(text: str) -> list[str]:
    text=text.lower()
    words=_ASCII_TOKEN_RE.findall(text)
    for seq in _CJK_SEQ_RE.findall(text):
        words.extend(seq)
        words.extend(seq[i:i+2] for i in range(len(seq)-1))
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
            bag[seq[i:i + 2]] += 1
    return bag


_SHOPPING_CLAUSE_HINT_RE = re.compile(
    r"预算|元以内|块钱|想买|要买|帮我买|帮我挑|帮我选|帮我配|搭配买|推荐|对比|比一下|比比|想入|来一|来两|来三|\d+\s*[元块]"
)


def _query_phrase_weights(query: str) -> dict[str, float]:
    """为知识检索生成多字词项权重；仅在“购物+规则”混合提问时聚焦规则/服务子句、弱化纯商品描述词。"""
    cleaned = query.lower()
    for noise in _KNOWLEDGE_NOISE_PHRASES:
        cleaned = cleaned.replace(noise, " ")
    base_counts = _phrase_tokens(cleaned)
    if not base_counts:
        return {}

    weights: dict[str, float] = {term: 1.0 for term in base_counts}
    clauses = [part.strip() for part in _CLAUSE_SPLIT_RE.split(query) if part.strip()]
    if len(clauses) >= 2 and any(_SHOPPING_CLAUSE_HINT_RE.search(c) for c in clauses):
        focus_clauses = [
            c for c in clauses
            if _SERVICE_FOCUS_RE.search(c) and not _SHOPPING_CLAUSE_HINT_RE.search(c)
        ]
        if focus_clauses and len(focus_clauses) < len(clauses):
            focus_text = " ".join(focus_clauses).lower()
            for noise in _KNOWLEDGE_NOISE_PHRASES:
                focus_text = focus_text.replace(noise, " ")
            focus_terms = set(_phrase_tokens(focus_text))
            if focus_terms:
                weights = {
                    term: (2.8 if term in focus_terms else 0.45)
                    for term in base_counts
                }
                for term in focus_terms:
                    weights.setdefault(term, 2.8)
    return weights

def local_vector(text: str, size: int=256) -> list[float]:
    values=[0.0]*size
    for token,count in Counter(tokens(text)).items():
        digest=hashlib.sha256(token.encode()).digest()
        values[int.from_bytes(digest[:4],'big')%size]+=(1 if digest[4]&1 else -1)*(1+math.log(count))
    norm=math.sqrt(sum(x*x for x in values)) or 1.0
    return [v/norm for v in values]

def bm25(query: str, texts: list[str], *, _prepared: list[tuple[Counter[str], int]] | None = None) -> list[tuple[int,float]]:
    if _prepared is not None:
        if not _prepared:return []
        documents=[item[0] for item in _prepared]
        lengths=[item[1] for item in _prepared]
    else:
        if not texts:return []
        documents=[Counter(tokens(t)) for t in texts];lengths=[sum(d.values()) for d in documents]
    doc_count=len(documents)
    avg=sum(lengths)/doc_count or 1;terms=set(tokens(query));scores=[]
    if not terms:return []
    # 每个查询词只计算一次 IDF，避免在文档内层循环重复调用 math.log。
    idfs={t:math.log(1+(doc_count-df+.5)/(df+.5)) for t in terms for df in (sum(t in d for d in documents),)}
    for i,d in enumerate(documents):
        score=0.0
        denom_base=1.2*(.25+.75*lengths[i]/avg)
        for term,idf in idfs.items():
            count=d.get(term,0)
            if count:
                score+=idf*count*2.2/(count+denom_base)
        if score>0:scores.append((i,score))
    return sorted(scores,key=lambda s:(-s[1],s[0]))

def chunks(text: str, length: int=700, overlap: int=80) -> list[str]:
    normalized=text.replace('\x00','').strip()
    if not normalized or len(normalized)>100000:raise ValueError('文档文字须为1至100000字符')
    return [normalized[i:i+length] for i in range(0,len(normalized),length-overlap)]


def _apply_doc_diversity_damping(
    scores: dict[int, float],
    rows: list[dict[str, Any]],
    *,
    full_score_chunks_per_doc: int = 2,
    third_chunk_factor: float = 0.95,
    extra_chunk_step: float = 0.84,
) -> dict[int, float]:
    """混合检索多文档覆盖阻尼：适配 RRF (k=60) 紧凑分数区间，同文档前 2 片保留全额得分，第 3 片温和阻尼、第 4+ 片渐进衰减，兼顾深层分片召回与跨文档覆盖。"""
    if not scores:
        return scores
    ordered = stable_top_k(scores, tie_breaker=lambda i: rows[i]['id'])
    seen_per_doc: dict[str, int] = {}
    damped: dict[int, float] = {}
    for idx in ordered:
        doc_id = rows[idx]['doc_id']
        seen = seen_per_doc.get(doc_id, 0)
        seen_per_doc[doc_id] = seen + 1
        if seen < full_score_chunks_per_doc:
            damped[idx] = scores[idx]
        else:
            extra = seen - full_score_chunks_per_doc
            factor = third_chunk_factor * (extra_chunk_step ** extra)
            damped[idx] = scores[idx] * factor
    return damped

from .provider import Provider
from .reranker import CrossEncoderReranker

class KnowledgeStore:
    _CHUNK_CACHE_MAX = 4096

    def __init__(self,settings: Settings):
        self.settings=settings;self.provider=Provider(settings);self.reranker=CrossEncoderReranker(settings);self.lock=threading.RLock();self._delete_epoch: dict[str,int]={};self._deleting: dict[str,int]={}
        self._qdrant_lock=threading.Lock();self._qdrant_client: httpx.Client | None=None
        self._chunk_cache_lock=threading.Lock()
        self._retrieval_cache=RetrievalCache()
        self._chunk_cache: OrderedDict[
            tuple[str, int, str, str, str],
            tuple[Counter[str], int, str, list[float] | None, float, Counter[str], int, Counter[str]],
        ] = OrderedDict()
        db_path = Path(settings.db_path)
        fresh = not db_path.exists()
        self.db=sqlite3.connect(settings.db_path,check_same_thread=False,isolation_level=None)
        self.db.row_factory=sqlite3.Row
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA synchronous=NORMAL')
        self.db.execute('PRAGMA temp_store=MEMORY')
        self.db.execute('PRAGMA cache_size=-16000')
        self.db.execute('PRAGMA busy_timeout=5000')
        if fresh:
            create_schema(self.db)
        else:
            tables={row['name'] for row in self.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            docs={row['name'] for row in self.db.execute('PRAGMA table_info(docs)')} if 'docs' in tables else set()
            chunks={row['name'] for row in self.db.execute('PRAGMA table_info(chunks)')} if 'chunks' in tables else set()
            if DOC_COLUMNS - docs or CHUNK_COLUMNS - chunks:
                raise RuntimeError('SQLite 索引结构需要先执行显式迁移')
    def _evict_doc_cache(self, doc_id: str) -> None:
        prefix = doc_id + ':'
        with self._chunk_cache_lock:
            stale = [k for k in self._chunk_cache if k[0].startswith(prefix) or k[0] == doc_id]
            for k in stale:
                self._chunk_cache.pop(k, None)
    def _chunk_features(
        self,
        row: dict[str, Any],
        *,
        need_vector: bool,
    ) -> tuple[Counter[str], int, str, list[float] | None, float, Counter[str], int, Counter[str]]:
        """缓存分片分词频次、内容哈希、已解析向量与标题/正文短语频次（按分片 ID/版本/模型/原文精确命中，避免外部改写脏读）。"""
        key = (row['id'], row['document_version'], row['model'], row['title'], row['body'])
        with self._chunk_cache_lock:
            cached = self._chunk_cache.get(key)
            if cached is not None and (not need_vector or cached[3] is not None):
                self._chunk_cache.move_to_end(key)
                return cached
        if cached is not None:
            term_counts, term_len, content_hash, _, _, body_phrases, body_phrase_len, title_phrases = cached
        else:
            term_counts = Counter(tokens(row['title'] + ' ' + row['body']))
            term_len = sum(term_counts.values())
            content_hash = hashlib.sha256(row['body'].encode('utf-8')).hexdigest()
            body_phrases = _phrase_tokens(row['body'])
            body_phrase_len = sum(body_phrases.values())
            title_phrases = _phrase_tokens(row['title'])
        vec: list[float] | None = None
        vec_norm = 0.0
        if need_vector and row.get('embedding') is not None:
            vec = json.loads(row['embedding'])
            vec_norm = math.sqrt(sum(x * x for x in vec))
        entry = (term_counts, term_len, content_hash, vec, vec_norm, body_phrases, body_phrase_len, title_phrases)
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
        features: list[tuple[Counter[str], int, str, list[float] | None, float, Counter[str], int, Counter[str]]],
        candidate_indices: list[int],
    ) -> list[tuple[int, float]]:
        """基于多字词项（2/3-gram 与 ASCII 词）的 length-normalized BM25 精排，过滤单字噪声并区分同文档多分片正文。"""
        if not candidate_indices:
            return []
        q_weights = _query_phrase_weights(query)
        if not q_weights:
            return []
        doc_count = len(rows)
        # 统计所有授权分片的综合长度与正文长度，避免偏向多片长文档。
        combined_lens = [f[6] + sum(f[7].values()) for f in features]
        avg_len = (sum(combined_lens) / doc_count) or 1.0
        avg_body_len = (sum(f[6] for f in features) / doc_count) or 1.0
        idfs: dict[str, float] = {}
        for term in q_weights:
            df = sum(1 for f in features if term in f[5] or term in f[7])
            if df > 0:
                idfs[term] = math.log(1.0 + (doc_count - df + 0.5) / (df + 0.5))
        if not idfs:
            return []
        scored: list[tuple[int, float]] = []
        for i in candidate_indices:
            body_bag = features[i][5]
            body_len = features[i][6]
            title_bag = features[i][7]
            denom_all = 1.2 * (0.25 + 0.75 * combined_lens[i] / avg_len)
            denom_body = 1.2 * (0.25 + 0.75 * body_len / avg_body_len)
            combined_score = 0.0
            body_only_score = 0.0
            for term, idf in idfs.items():
                w = q_weights[term]
                b_tf = body_bag.get(term, 0)
                t_tf = title_bag.get(term, 0)
                c_tf = b_tf + t_tf
                if c_tf:
                    combined_score += w * idf * (c_tf * 2.2) / (c_tf + denom_all)
                if b_tf:
                    body_only_score += w * idf * (b_tf * 2.2) / (b_tf + denom_body)
            total = combined_score + 0.25 * body_only_score
            if total > 0.0:
                scored.append((i, total))
        scored.sort(key=lambda item: (-item[1], rows[item[0]]['id']))
        return scored[:30]
    def close(self):
        self._retrieval_cache.clear()
        with self._chunk_cache_lock:
            self._chunk_cache.clear()
        with self._qdrant_lock:
            if self._qdrant_client is not None and not self._qdrant_client.is_closed:
                try:self._qdrant_client.close()
                except Exception:pass
            self._qdrant_client=None
        if hasattr(self,'reranker') and self.reranker is not None:self.reranker.close()
        if hasattr(self.provider,'close'):self.provider.close()
        self.db.close()
    @observed('qdrant')
    def _qdrant(self,method: str,path: str,body: dict|None=None):
        s=self.settings
        headers={'api-key':s.qdrant_key} if s.qdrant_key else {}
        if getattr(httpx.Client,'__module__','').startswith('httpx'):
            with self._qdrant_lock:
                if self._qdrant_client is None or self._qdrant_client.is_closed:
                    self._qdrant_client=httpx.Client(timeout=30.0,follow_redirects=False,trust_env=False,limits=httpx.Limits(max_connections=16,max_keepalive_connections=8))
                client=self._qdrant_client
            return bounded_json(client,method,s.qdrant_url+path,limit=4_194_304,headers=headers,json=body).get('result')
        with httpx.Client(timeout=30.0,follow_redirects=False,trust_env=False) as client:
            return bounded_json(client,method,s.qdrant_url+path,limit=4_194_304,headers=headers,json=body).get('result')
    def _ensure_collection(self,size: int):
        s=self.settings
        try:
            result=self._qdrant('GET','/collections/'+s.collection)
            actual=result['config']['params']['vectors']['size']
            if actual!=size:raise ValueError('集合维度不同，需要新集合或重建索引')
        except httpx.HTTPStatusError as e:
            if e.response.status_code!=404:raise
            self._qdrant('PUT','/collections/'+s.collection,{'vectors':{'size':size,'distance':'Cosine'}})
            self._qdrant('PUT','/collections/'+s.collection+'/index',{'field_name':'document_id','field_schema':'keyword'})
    def _delete_qdrant_doc(self,doc_id: str):
        try:
            self._qdrant('POST','/collections/'+self.settings.collection+'/points/delete?wait=true',{'filter':{'must':[{'key':'document_id','match':{'value':doc_id}}]}})
        except httpx.HTTPStatusError as e:
            if e.response.status_code!=404:raise
    @observed('knowledge.index')
    def index(self,doc_id: str,title: str,text: str,version: int=1,external_allowed: bool=False) -> int:
        if version < 1: raise ValueError('文档版本无效')
        pieces=chunks(text);fingerprint=hashlib.sha256((title+'\0'+text).encode()).hexdigest()
        with self.lock:
            if self._deleting.get(doc_id,0)>0:raise ValueError('文档正在删除，无法重新索引')
            epoch=self._delete_epoch.get(doc_id,0)
            prior=self.db.execute('SELECT fingerprint,model FROM docs WHERE id=?',(doc_id,)).fetchone()
            if prior and prior['fingerprint']!=fingerprint:raise ValueError('文档版本内容不可变；请使用新版本ID')
            prior_model=prior['model'] if prior else None
        model=self.provider.model_tag if external_allowed else 'local-char-ngram-v1'
        vectors=self.provider.embed(pieces) if external_allowed else [local_vector(t) for t in pieces]
        rows=[(str(uuid.uuid5(uuid.NAMESPACE_URL,doc_id+':'+str(i))),doc_id,title,body,i,json.dumps(vectors[i]),model) for i,body in enumerate(pieces)]
        # 远端写入成功后才标记本地就绪；重试使用稳定点ID，不生成重复分片。
        if self.settings.qdrant_url and external_allowed:
            self._ensure_collection(len(vectors[0]))
            points=[{'id':row[0],'vector':vectors[i],'payload':{'document_id':doc_id,'ordinal':i,'model':model}} for i,row in enumerate(rows)]
            self._qdrant('PUT','/collections/'+self.settings.collection+'/points?wait=true',{'points':points})
        elif self.settings.qdrant_url and not external_allowed and prior_model and prior_model!='local-char-ngram-v1':
            self._delete_qdrant_doc(doc_id)
        deleted_during_index=False
        with self.lock:
            if self._deleting.get(doc_id,0)>0 or self._delete_epoch.get(doc_id,0)!=epoch:
                deleted_during_index=True
            else:
                self.db.execute('BEGIN IMMEDIATE')
                try:
                    self.db.execute('DELETE FROM chunks WHERE doc_id=?',(doc_id,))
                    self.db.executemany('INSERT INTO chunks VALUES(?,?,?,?,?,?,?)',rows)
                    self.db.execute('INSERT INTO docs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET model=excluded.model,updated=excluded.updated,version=excluded.version,version_known=1',(doc_id,fingerprint,model,time.time(),version,1))
                    self.db.execute('COMMIT')
                    self._retrieval_cache.invalidate(doc_id)
                except Exception:self.db.execute('ROLLBACK');raise
        self._evict_doc_cache(doc_id)
        if deleted_during_index:
            if self.settings.qdrant_url and external_allowed:
                try:self._delete_qdrant_doc(doc_id)
                except Exception as error:failure('knowledge.delete_race_cleanup',error)
            raise ValueError('文档在索引期间已被删除')
        return len(rows)
    def delete(self,doc_id: str):
        with self.lock:
            self._deleting[doc_id]=self._deleting.get(doc_id,0)+1
            self._delete_epoch[doc_id]=self._delete_epoch.get(doc_id,0)+1
            self._retrieval_cache.invalidate(doc_id)
        try:
            if self.settings.qdrant_url:self._delete_qdrant_doc(doc_id)
            with self.lock:
                self.db.execute('BEGIN IMMEDIATE')
                try:
                    self.db.execute('DELETE FROM chunks WHERE doc_id=?',(doc_id,));self.db.execute('DELETE FROM docs WHERE id=?',(doc_id,));self.db.execute('COMMIT')
                    self._retrieval_cache.invalidate(doc_id)
                except Exception:self.db.execute('ROLLBACK');raise
            self._evict_doc_cache(doc_id)
        finally:
            with self.lock:
                self._delete_epoch[doc_id]=self._delete_epoch.get(doc_id,0)+1
                remaining=self._deleting.get(doc_id,1)-1
                if remaining<=0:self._deleting.pop(doc_id,None)
                else:self._deleting[doc_id]=remaining
    @observed('knowledge.search')
    def search(self,query: str,allowed: list[str],top_k: int=6,*,_strategy: str='hybrid',_trace: dict|None=None,external_document_ids: list[str]|None=None) -> tuple[list[dict],str]:
        # 私有评测接缝；生产HTTP不接受策略或trace参数，默认排序保持不变。
        if _strategy not in ('hybrid','sparse','dense'):raise ValueError('unknown retrieval strategy')
        if not allowed:return [],self.provider.vector_mode
        allowed=list(dict.fromkeys(allowed))
        if len(allowed)>1000:raise ValueError('allowed document scope exceeds 1000')
        egress=set(external_document_ids or [])
        vector_mode=self.provider.vector_mode
        model_tag=self.provider.model_tag
        if _trace is None:
            lookup_key=self._retrieval_cache.make_key(
                mutation_epoch=self._retrieval_cache.mutation_epoch,
                query=query,
                allowed_doc_ids=allowed,
                egress_doc_ids=egress,
                top_k=top_k,
                strategy=_strategy,
                vector_mode=vector_mode,
                model_tag=model_tag,
            )
            cached=self._retrieval_cache.get(lookup_key)
            if cached is not None:
                return cached
        use_qdrant = bool(self.settings.qdrant_url)
        select_cols = (
            "c.id,c.doc_id,c.title,c.body,c.ordinal,CASE WHEN c.model='local-char-ngram-v1' THEN c.embedding ELSE NULL END AS embedding,c.model,d.version AS document_version"
            if use_qdrant
            else "c.id,c.doc_id,c.title,c.body,c.ordinal,c.embedding,c.model,d.version AS document_version"
        )
        with self.lock:
            snapshot_epoch=self._retrieval_cache.mutation_epoch
            rows=[]
            for start in range(0,len(allowed),500):
                batch=allowed[start:start+500]
                rows.extend(dict(r) for r in self.db.execute('SELECT '+select_cols+' FROM chunks c JOIN docs d ON d.id=c.doc_id WHERE d.version_known=1 AND d.version IS NOT NULL AND c.doc_id IN ('+','.join('?' for _ in batch)+') ORDER BY c.doc_id,c.ordinal',batch))
            rows.sort(key=lambda r:(r['doc_id'],r['ordinal']))
        if not rows:
            if _trace is None:
                empty_key=self._retrieval_cache.make_key(
                    mutation_epoch=snapshot_epoch,
                    query=query,
                    allowed_doc_ids=allowed,
                    egress_doc_ids=egress,
                    top_k=top_k,
                    strategy=_strategy,
                    vector_mode=vector_mode,
                    model_tag=model_tag,
                )
                self._retrieval_cache.put(empty_key,[],vector_mode)
            return [],vector_mode
        need_local_vecs = _strategy != 'sparse'
        features = [
            self._chunk_features(
                r,
                need_vector=need_local_vecs and (r['model'] == 'local-char-ngram-v1' or (not use_qdrant and r['doc_id'] in egress and r['model'] == self.provider.model_tag)),
            )
            for r in rows
        ]
        sparse=bm25(query,[],_prepared=[(f[0],f[1]) for f in features])[:30]
        by_id={r['id']:i for i,r in enumerate(rows)};dense=[];mode=self.provider.vector_mode
        try:
            if _strategy=='sparse':raise _SparseOnly()
            local_indices=[i for i,r in enumerate(rows) if r['model']=='local-char-ngram-v1']
            if local_indices:
                local=local_vector(query)
                for i in local_indices:
                    v=features[i][3]
                    if v is None:
                        v=json.loads(rows[i]['embedding'])
                    score=sum(a*b for a,b in zip(v,local))
                    if score>0.05:dense.append((i,score))
            remote_ids=list(dict.fromkeys(r['doc_id'] for r in rows if r['model']==self.provider.model_tag and r['model']!='local-char-ngram-v1' and r['doc_id'] in egress))
            if not remote_ids:
                mode='LOCAL_CHAR_NGRAM_DEMO'
                dense=sorted(dense,key=lambda x:-x[1])[:30]
                raise _SparseOnly()
            vector=self.provider.embed([query],input_type="query")[0]
            if use_qdrant:
                result=self._qdrant('POST','/collections/'+self.settings.collection+'/points/query',{'query':vector,'filter':{'must':[{'key':'document_id','match':{'any':remote_ids}},{'key':'model','match':{'value':self.provider.model_tag}}]},'limit':30,'with_payload':False})
                dense.extend((by_id[str(p['id'])],p['score']) for p in result['points'] if str(p['id']) in by_id and p['score']>0.05)
                dense=sorted(dense,key=lambda x:-x[1])[:30]
            else:
                remote_id_set=set(remote_ids)
                q_norm=math.sqrt(sum(x*x for x in vector))
                vec_len=len(vector)
                for i,row in enumerate(rows):
                    if row['doc_id'] not in remote_id_set:continue
                    v,v_norm=features[i][3],features[i][4]
                    if v is None:
                        v=json.loads(row['embedding'])
                        v_norm=math.sqrt(sum(x*x for x in v))
                    if len(v)==vec_len:
                        score=sum(a*b for a,b in zip(v,vector))/((v_norm*q_norm) or 1)
                        if score>0.05:dense.append((i,score))
                dense=sorted(dense,key=lambda x:-x[1])[:30]
        except _SparseOnly:
            pass
        except (httpx.HTTPError,ValueError,KeyError,TypeError) as error:
            failure('knowledge.vector_fallback', error)
            mode='BM25_DEGRADED'
        scores:dict[int,float]={}
        if _strategy=='sparse':
            scores=reciprocal_rank_fusion(sparse)
        elif _strategy=='dense':
            scores=reciprocal_rank_fusion(dense)
        elif mode=='REMOTE_EMBEDDING':
            # 存在真实远端语义向量时保持 BM25 与向量检索均衡融合。
            scores=reciprocal_rank_fusion(sparse,dense,weights=(1.0,1.0))
        else:
            # 仅本地字符特征向量模式（含内部不可外发文档）：降权低精度 char-ngram 避免稀释 BM25，
            # 融合多字词项 BM25 精排并保留归一化置信度间隔，防止随机哈希碰撞翻转高置信首条，
            # 同时在混合提问与多分片文档中凸显深层高相关分片（ordinal>=1）。
            candidate_pool=list(range(len(rows))) if len(rows)<=256 else list(dict.fromkeys([i for i,_ in sparse]+[i for i,_ in dense]))
            phrase_rank=self._phrase_specificity_ranking(query,rows,features,candidate_pool)
            if phrase_rank:
                scores=reciprocal_rank_fusion(sparse,dense,phrase_rank,weights=(1.0,0.15,1.0))
            else:
                scores=reciprocal_rank_fusion(sparse,dense,weights=(1.0,0.15))
            if sparse:
                max_sparse=sparse[0][1]
                if max_sparse>0:
                    for i,s_val in sparse:
                        scores[i]=scores.get(i,0.0)+0.008*(s_val/max_sparse)
            if phrase_rank:
                max_phrase=phrase_rank[0][1]
                if max_phrase>0:
                    for i,p_val in phrase_rank:
                        scores[i]=scores.get(i,0.0)+0.012*(p_val/max_phrase)
        if _strategy=='hybrid':
            scores=_apply_doc_diversity_damping(scores,rows)
        selected=stable_top_k(scores,tie_breaker=lambda i: rows[i]['id'],limit=top_k)
        if _trace is not None:
            _trace.update(authorized=[r['id'] for r in rows], sparse=[rows[i]['id'] for i,_ in sparse],
                          dense=[rows[i]['id'] for i,_ in dense], selected=[rows[i]['id'] for i in selected],
                          selectionDepth=top_k, strategy=_strategy, scores={rows[i]['id']:v for i,v in scores.items()})
        results=[{'documentId':rows[i]['doc_id'],'chunkId':rows[i]['id'],
                 'title':rows[i]['title'] if rows[i]['doc_id'] in egress else INTERNAL_TITLE,
                 'snippet':rows[i]['body'][:500] if rows[i]['doc_id'] in egress else INTERNAL_SNIPPET,
                 'score':scores[i], 'documentVersion':rows[i]['document_version'], 'ordinal':rows[i]['ordinal'],
                 'contentHash':features[i][2]} for i in selected]
        if _trace is None and mode!='BM25_DEGRADED':
            store_key=self._retrieval_cache.make_key(
                mutation_epoch=snapshot_epoch,
                query=query,
                allowed_doc_ids=allowed,
                egress_doc_ids=egress,
                top_k=top_k,
                strategy=_strategy,
                vector_mode=vector_mode,
                model_tag=model_tag,
            )
            self._retrieval_cache.put(store_key,results,mode)
        return results,mode


class _SparseOnly(Exception):
    """只在私有评测分支跳过向量请求，不触发生产降级。"""
