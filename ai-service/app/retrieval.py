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
from .sqlite_migration import create_schema, DOC_COLUMNS, CHUNK_COLUMNS

# 未获服务端外发许可的文档只回传受控标识；原文与标题留在检索服务内。
INTERNAL_TITLE='内部资料'
INTERNAL_SNIPPET='内部资料来源，原文片段不公开展示'

_ASCII_TOKEN_RE = re.compile(r"[a-z0-9_]+")
_CJK_SEQ_RE = re.compile(r"[\u3400-\u9fff]+")


def tokens(text: str) -> list[str]:
    text=text.lower()
    words=_ASCII_TOKEN_RE.findall(text)
    for seq in _CJK_SEQ_RE.findall(text):
        words.extend(seq)
        words.extend(seq[i:i+2] for i in range(len(seq)-1))
    return words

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

from .provider import Provider

class KnowledgeStore:
    _CHUNK_CACHE_MAX = 4096

    def __init__(self,settings: Settings):
        self.settings=settings;self.provider=Provider(settings);self.lock=threading.RLock();self._delete_epoch: dict[str,int]={};self._deleting: dict[str,int]={}
        self._qdrant_lock=threading.Lock();self._qdrant_client: httpx.Client | None=None
        self._chunk_cache_lock=threading.Lock()
        self._chunk_cache: OrderedDict[tuple[str, int, str, str, str], tuple[Counter[str], int, str, list[float] | None, float]] = OrderedDict()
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
    def _chunk_features(self, row: dict[str, Any], *, need_vector: bool) -> tuple[Counter[str], int, str, list[float] | None, float]:
        """缓存分片分词频次、内容哈希与已解析向量（按分片 ID/版本/模型/原文精确命中，避免外部改写脏读）。"""
        key = (row['id'], row['document_version'], row['model'], row['title'], row['body'])
        with self._chunk_cache_lock:
            cached = self._chunk_cache.get(key)
            if cached is not None and (not need_vector or cached[3] is not None):
                self._chunk_cache.move_to_end(key)
                return cached
        if cached is not None:
            term_counts, term_len, content_hash, _, _ = cached
        else:
            term_counts = Counter(tokens(row['title'] + ' ' + row['body']))
            term_len = sum(term_counts.values())
            content_hash = hashlib.sha256(row['body'].encode('utf-8')).hexdigest()
        vec: list[float] | None = None
        vec_norm = 0.0
        if need_vector and row.get('embedding') is not None:
            vec = json.loads(row['embedding'])
            vec_norm = math.sqrt(sum(x * x for x in vec))
        entry = (term_counts, term_len, content_hash, vec, vec_norm)
        with self._chunk_cache_lock:
            self._chunk_cache[key] = entry
            self._chunk_cache.move_to_end(key)
            while len(self._chunk_cache) > self._CHUNK_CACHE_MAX:
                self._chunk_cache.popitem(last=False)
        return entry
    def close(self):
        with self._chunk_cache_lock:
            self._chunk_cache.clear()
        with self._qdrant_lock:
            if self._qdrant_client is not None and not self._qdrant_client.is_closed:
                try:self._qdrant_client.close()
                except Exception:pass
            self._qdrant_client=None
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
        try:
            if self.settings.qdrant_url:self._delete_qdrant_doc(doc_id)
            with self.lock:
                self.db.execute('BEGIN IMMEDIATE')
                try:
                    self.db.execute('DELETE FROM chunks WHERE doc_id=?',(doc_id,));self.db.execute('DELETE FROM docs WHERE id=?',(doc_id,));self.db.execute('COMMIT')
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
        use_qdrant = bool(self.settings.qdrant_url)
        select_cols = (
            "c.id,c.doc_id,c.title,c.body,c.ordinal,CASE WHEN c.model='local-char-ngram-v1' THEN c.embedding ELSE NULL END AS embedding,c.model,d.version AS document_version"
            if use_qdrant
            else "c.id,c.doc_id,c.title,c.body,c.ordinal,c.embedding,c.model,d.version AS document_version"
        )
        with self.lock:
            rows=[]
            for start in range(0,len(allowed),500):
                batch=allowed[start:start+500]
                rows.extend(dict(r) for r in self.db.execute('SELECT '+select_cols+' FROM chunks c JOIN docs d ON d.id=c.doc_id WHERE d.version_known=1 AND d.version IS NOT NULL AND c.doc_id IN ('+','.join('?' for _ in batch)+') ORDER BY c.doc_id,c.ordinal',batch))
            rows.sort(key=lambda r:(r['doc_id'],r['ordinal']))
        if not rows:return [],self.provider.vector_mode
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
        rankings=(sparse,) if _strategy=='sparse' else (dense,) if _strategy=='dense' else (sparse,dense)
        scores=reciprocal_rank_fusion(*rankings)
        selected=stable_top_k(scores,tie_breaker=lambda i: rows[i]['id'],limit=top_k)
        if _trace is not None:
            _trace.update(authorized=[r['id'] for r in rows], sparse=[rows[i]['id'] for i,_ in sparse],
                          dense=[rows[i]['id'] for i,_ in dense], selected=[rows[i]['id'] for i in selected],
                          selectionDepth=top_k, strategy=_strategy, scores={rows[i]['id']:v for i,v in scores.items()})
        return [{'documentId':rows[i]['doc_id'],'chunkId':rows[i]['id'],
                 'title':rows[i]['title'] if rows[i]['doc_id'] in egress else INTERNAL_TITLE,
                 'snippet':rows[i]['body'][:500] if rows[i]['doc_id'] in egress else INTERNAL_SNIPPET,
                 'score':scores[i], 'documentVersion':rows[i]['document_version'], 'ordinal':rows[i]['ordinal'],
                 'contentHash':features[i][2]} for i in selected],mode


class _SparseOnly(Exception):
    """只在私有评测分支跳过向量请求，不触发生产降级。"""
