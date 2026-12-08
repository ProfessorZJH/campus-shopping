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
_LEADING_CJK_RE = re.compile(r"[\u3400-\u9fff]+")
_CLAUSE_SPLIT_RE = re.compile(r"[，,。；;！？!?\n]+")
_TURN_SPLIT_RE = re.compile(r"(?<=[？?。！!])\s+")
_PASSAGE_SENT_SPLIT_RE = re.compile(r"[。；;！？!?\n]+")
_DOC_HEADER_ECHO_RE = re.compile(
    r"^(?:\s*【[^】]{1,40}】\s*)*(?:\s*《[^》]{1,80}》\s*)?"
)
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


_SHOPPING_CLAUSE_HINT_RE = re.compile(
    r"预算|元以内|块钱|想买|要买|帮我买|帮我挑|帮我选|帮我配|搭配买|想入|"
    r"买\s*(?:\d+|[一二两三四五六七八九十]+)\s*[个件份瓶盒包本支杯袋斤条双把台张根套箱桶罐卷只副对枚盏筒]|"
    r"来[一二两三四五六七八九十\d]|对比|比一下|比比|求推荐|帮我推荐|推荐[一几]|"
    r"有没有.{1,25}(?:东西|穿戴|用品|款式)|\d+\s*[元块](?:以内|以下|之内|左右|整)?"
)


def _is_shopping_clause(clause: str) -> bool:
    if _PURE_KNOWLEDGE_CLAUSE_RE.search(clause):
        return False
    return bool(_SHOPPING_CLAUSE_HINT_RE.search(clause))


def _extract_service_focus_query(query: str) -> str:
    """在“购物+规则”混合提问中提取规则/服务聚焦子句；纯知识问答返回空串以保持全句语义完整。"""
    clauses = [part.strip() for part in _CLAUSE_SPLIT_RE.split(query) if part.strip()]
    if len(clauses) < 2 or not any(_is_shopping_clause(c) for c in clauses):
        return ""
    focus_clauses = [
        c for c in clauses
        if _SERVICE_FOCUS_RE.search(c) and not _is_shopping_clause(c)
    ]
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
            weights = {
                term: (3.0 if term in focus_terms else 0.30)
                for term in base_counts
            }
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
            weights = {
                term: (2.05 if term in latest_terms else 0.60)
                for term in base_counts
            }
            for term in latest_terms:
                weights.setdefault(term, 2.05)
            return weights

    return {term: 1.0 for term in base_counts}


def _discover_doc_subjects(rows: list[dict[str, Any]]) -> tuple[dict[str, str], tuple[str, ...]]:
    """从已授权文档标题中自动聚类出独立实体/门店主体名称，用于消解跨主体引用干扰（严格限于已授权集合）。"""
    doc_titles: dict[str, str] = {}
    for r in rows:
        did = r['doc_id']
        if did not in doc_titles:
            doc_titles[did] = (r.get('title') or '').strip()
    n_docs = len(doc_titles)
    if n_docs < 4:
        return {}, ()
    # 剥离标题开头可能存在的【内部】/【公告】等前缀标签后再聚类主体名称。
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
        p for p, dids in prefix_docs.items()
        if len(dids) > max_entity_docs or _GENERIC_SUBJECT_PREFIX_RE.match(p)
    }
    candidates = {
        p: dids for p, dids in prefix_docs.items()
        if 2 <= len(dids) <= max_entity_docs and not any(p.startswith(gp) for gp in global_prefixes)
    }
    if not candidates:
        return {}, ()
    maximal: dict[str, set[str]] = {}
    # 先移除覆盖文档集完全相同的短前缀（保留最完整实体名，如“博雅文具书屋”替代“博雅文具”）。
    for p, dids in sorted(candidates.items(), key=lambda kv: (-len(kv[0]), kv[0])):
        if any(long_p.startswith(p) and long_dids == dids for long_p, long_dids in maximal.items()):
            continue
        maximal[p] = dids
    # 再合并子前缀分簇：若某更长前缀（如“<门店名>内部…”）仅为合法父实体前缀的真子集，则归并至父实体，避免把同店内部文档误判为外来实体。
    merged: dict[str, set[str]] = {}
    for p, dids in sorted(maximal.items(), key=lambda kv: (len(kv[0]), kv[0])):
        if any(p.startswith(parent_p) and dids < parent_dids for parent_p, parent_dids in merged.items()):
            continue
        merged[p] = dids
    subjects = tuple(sorted(merged.keys(), key=lambda s: (-len(s), s)))
    # 按标题包含主体名称归属文档（覆盖“【内部】<门店名>…”等带前缀标题，避免误判为无关主体）。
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
from .milvus_rest import MilvusRestError
from .reranker import CrossEncoderReranker

_MILVUS_KNOWLEDGE_BATCH_SIZE = 32
_MILVUS_FILTER_ID_BATCH = 64
_MILVUS_DOC_ID_FORBIDDEN_RE = re.compile(r'[\x00-\x1f\x7f\ud800-\udfff\s"\'\\;]|--|/\*|\*/')


def _validate_milvus_doc_id(doc_id: str) -> str:
    if not isinstance(doc_id, str) or not 1 <= len(doc_id) <= 64 or _MILVUS_DOC_ID_FORBIDDEN_RE.search(doc_id):
        raise ValueError('知识文档 ID 包含非法字符')
    return doc_id


class KnowledgeStore:
    _CHUNK_CACHE_MAX = 4096

    def __init__(self, settings: Settings, *, milvus_client: Any = None):
        self.settings=settings;self.provider=Provider(settings);self.reranker=CrossEncoderReranker(settings);self.lock=threading.RLock();self._delete_epoch: dict[str,int]={};self._deleting: dict[str,int]={}
        self._qdrant_lock=threading.Lock();self._qdrant_client: httpx.Client | None=None
        self._milvus_lock=threading.Lock();self._milvus_client=milvus_client;self._milvus_verified_dims: dict[tuple[int, str], int]={}
        self._chunk_cache_lock=threading.Lock()
        self._retrieval_cache=RetrievalCache()
        self._subject_cache: OrderedDict[tuple[int, tuple[str, ...]], tuple[dict[str, str], tuple[str, ...]]] = OrderedDict()
        self._chunk_cache: OrderedDict[
            tuple[str, int, str, str, str],
            tuple[
                Counter[str], int, str, list[float] | None, float,
                Counter[str], int, Counter[str], int, Counter[str], int, tuple[frozenset[str], ...],
            ],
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
            self._subject_cache.clear()
    def _chunk_features(
        self,
        row: dict[str, Any],
        *,
        need_vector: bool,
    ) -> tuple[
        Counter[str], int, str, list[float] | None, float,
        Counter[str], int, Counter[str], int, Counter[str], int, tuple[frozenset[str], ...],
    ]:
        """缓存分片分词频次、内容哈希、已解析向量及标题/章节小标题/正文/句级短语特征（精确键命中，避免脏读）。"""
        key = (row['id'], row['document_version'], row['model'], row['title'], row['body'])
        with self._chunk_cache_lock:
            cached = self._chunk_cache.get(key)
            if cached is not None and (not need_vector or cached[3] is not None):
                self._chunk_cache.move_to_end(key)
                return cached
        if cached is not None:
            (
                term_counts, term_len, content_hash, _, _,
                body_phrases, body_phrase_len, title_phrases, title_phrase_len,
                heading_phrases, heading_phrase_len, sentence_phrases,
            ) = cached
        else:
            body_text = row['body']
            stripped_body = _strip_doc_header_echo(body_text)
            term_counts = Counter(tokens(row['title'] + ' ' + body_text))
            term_len = sum(term_counts.values())
            content_hash = hashlib.sha256(body_text.encode('utf-8')).hexdigest()
            body_phrases = _phrase_tokens(stripped_body)
            body_phrase_len = sum(body_phrases.values())
            title_phrases = _phrase_tokens(row['title'])
            title_phrase_len = sum(title_phrases.values())
            heading_phrases = _phrase_tokens(_extract_section_headings(body_text))
            heading_phrase_len = sum(heading_phrases.values())
            sentence_phrases = tuple(
                frozenset(_phrase_tokens(sent))
                for sent in _PASSAGE_SENT_SPLIT_RE.split(stripped_body)
                if sent.strip()
            )
        vec: list[float] | None = None
        vec_norm = 0.0
        if need_vector and row.get('embedding') is not None:
            vec = json.loads(row['embedding'])
            vec_norm = math.sqrt(sum(x * x for x in vec))
        entry = (
            term_counts, term_len, content_hash, vec, vec_norm,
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
        """BM25F 分片级精排：融合正文、章节小标题、文档标题与局部窗口覆盖度，同时归一化长实体名二元组权重。"""
        if not candidate_indices:
            return []
        q_weights = _query_phrase_weights(query)
        if not q_weights:
            return []
        # 长实体名称（如 6 字门店名）会拆出 5 个重叠二元组；温和归一化其单二元组权重，避免旁注提及门店名的无关文档淹没核心主题词。
        if entity_terms:
            q_weights = {
                term: (w * 0.48 if term in entity_terms else w)
                for term, w in q_weights.items()
            }
        doc_count = len(rows)
        avg_body_len = (sum(f[6] for f in features) / doc_count) or 1.0
        avg_title_len = (sum(f[8] for f in features) / doc_count) or 1.0
        heading_lens = [f[10] for f in features if f[10] > 0]
        avg_heading_len = (sum(heading_lens) / len(heading_lens)) if heading_lens else 12.0
        idfs: dict[str, float] = {}
        for term in q_weights:
            df = sum(1 for f in features if term in f[5] or term in f[7])
            if df > 0:
                idfs[term] = math.log(1.0 + (doc_count - df + 0.5) / (df + 0.5))
        if not idfs:
            return []
        weighted_idfs = {term: q_weights[term] * idf for term, idf in idfs.items()}
        prelim: list[tuple[int, float, set[str]]] = []
        for i in candidate_indices:
            body_bag = features[i][5]
            body_len = features[i][6]
            title_bag = features[i][7]
            title_len = features[i][8]
            heading_bag = features[i][9]
            heading_len = features[i][10]

            denom_body = 1.2 * (0.25 + 0.75 * body_len / avg_body_len)
            denom_title = 1.2 * (0.35 + 0.65 * title_len / avg_title_len)
            denom_heading = 1.2 * (0.35 + 0.65 * heading_len / avg_heading_len) if heading_len > 0 else 1.2

            body_score = 0.0
            title_score = 0.0
            heading_score = 0.0
            unique_body_idf = 0.0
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

            base_total = (
                body_score
                + 0.34 * heading_score
                + 1.05 * title_score
                + 0.30 * unique_body_idf
            )
            if base_total > 0.0:
                prelim.append((i, base_total, matched_body_terms))

        if not prelim:
            return []
        prelim.sort(key=lambda item: (-item[1], rows[item[0]]['id']))
        # 仅对初排前 32 个高潜分片计算两句滑动窗口集中度，既精准凸显条款密集分片又保持毫秒级延迟。
        scored: list[tuple[int, float]] = []
        for idx_p, (i, base_total, matched_body_terms) in enumerate(prelim):
            best_window_idf = 0.0
            if idx_p < 32 and len(matched_body_terms) >= 2:
                sent_sets = features[i][11]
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
        scored.sort(key=lambda item: (-item[1], rows[item[0]]['id']))
        return scored[:30]
    @property
    def vector_backend(self) -> str:
        return self.settings.resolved_knowledge_backend

    @property
    def knowledge_collection(self) -> str:
        return self.settings.resolved_knowledge_collection

    def close(self):
        self._retrieval_cache.clear()
        with self._chunk_cache_lock:
            self._chunk_cache.clear()
            self._subject_cache.clear()
        with self._qdrant_lock:
            if self._qdrant_client is not None and not self._qdrant_client.is_closed:
                try:self._qdrant_client.close()
                except Exception:pass
            self._qdrant_client=None
        with self._milvus_lock:
            if self._milvus_client is not None:
                close_fn = getattr(self._milvus_client, 'close', None)
                if callable(close_fn):
                    try:close_fn()
                    except Exception:pass
            self._milvus_client=None
            self._milvus_verified_dims.clear()
        if hasattr(self,'reranker') and self.reranker is not None:self.reranker.close()
        if hasattr(self.provider,'close'):self.provider.close()
        self.db.close()

    def _milvus_connect(self):
        if self._milvus_client is None:
            with self._milvus_lock:
                if self._milvus_client is None:
                    transport = getattr(self.settings, 'milvus_transport', 'auto')
                    use_rest = transport == 'rest' or (transport == 'auto' and self.settings.milvus_uri.startswith('https://'))
                    if use_rest:
                        from .milvus_rest import MilvusRestClient
                        self._milvus_client = MilvusRestClient(uri=self.settings.milvus_uri, token=self.settings.milvus_token, timeout=10)
                    else:
                        from pymilvus import MilvusClient
                        self._milvus_client = MilvusClient(uri=self.settings.milvus_uri, token=self.settings.milvus_token, timeout=10)
        return self._milvus_client

    def _ensure_milvus_collection(self, size: int) -> None:
        if isinstance(size, bool) or not isinstance(size, int) or size < 1:
            raise ValueError('知识集合向量维度无效')
        client = self._milvus_connect()
        col = self.knowledge_collection
        key = (id(client), col)
        with self._milvus_lock:
            if self._milvus_verified_dims.get(key) == size:
                return
        if not client.has_collection(collection_name=col):
            client.create_collection(
                collection_name=col,
                dimension=size,
                id_type='string',
                max_length=64,
                metric_type='COSINE',
                auto_id=False,
            )
            with self._milvus_lock:
                self._milvus_verified_dims[key] = size
            return
        desc = client.describe_collection(collection_name=col)
        fields = desc.get('fields', []) if isinstance(desc, dict) else []
        vector_field = next((f for f in fields if isinstance(f, dict) and f.get('name') == 'vector'), None)
        params = (vector_field or {}).get('params') or {}
        declared = params.get('dim') or params.get('dimension')
        if declared and int(declared) != size:
            raise ValueError('知识集合维度与当前 embedding 模型不一致，请新建版本化集合')
        with self._milvus_lock:
            self._milvus_verified_dims[key] = size

    @observed('milvus.knowledge')
    def _upsert_milvus_doc(self, doc_id: str, version: int, model: str, rows: list[tuple], vectors: list[list[float]]) -> None:
        safe_id = _validate_milvus_doc_id(doc_id)
        self._ensure_milvus_collection(len(vectors[0]))
        client = self._milvus_connect()
        col = self.knowledge_collection
        records = [
            {
                'id': row[0],
                'vector': vectors[i],
                'document_id': safe_id,
                'ordinal': i,
                'model': model,
                'document_version': version,
            }
            for i, row in enumerate(rows)
        ]
        for start in range(0, len(records), _MILVUS_KNOWLEDGE_BATCH_SIZE):
            client.upsert(collection_name=col, data=records[start:start + _MILVUS_KNOWLEDGE_BATCH_SIZE])

    @observed('milvus.knowledge')
    def _delete_milvus_doc(self, doc_id: str) -> None:
        safe_id = _validate_milvus_doc_id(doc_id)
        client = self._milvus_connect()
        col = self.knowledge_collection
        if not client.has_collection(collection_name=col):
            return
        client.delete(collection_name=col, filter='document_id == ' + json.dumps(safe_id, ensure_ascii=False))

    @observed('milvus.knowledge')
    def _search_milvus(self, vector: list[float], remote_ids: list[str], model_tag: str, by_id: dict[str, int], rows: list[dict]) -> list[tuple[int, float]]:
        client = self._milvus_connect()
        col = self.knowledge_collection
        if not client.has_collection(collection_name=col):
            return []
        safe_ids = []
        for doc_id in remote_ids:
            try:
                safe_ids.append(_validate_milvus_doc_id(doc_id))
            except ValueError:
                continue
        if not safe_ids:
            return []
        best_by_idx: dict[int, float] = {}
        model_expr = json.dumps(model_tag, ensure_ascii=False)
        for start in range(0, len(safe_ids), _MILVUS_FILTER_ID_BATCH):
            batch = safe_ids[start:start + _MILVUS_FILTER_ID_BATCH]
            expr = f'document_id in {json.dumps(batch, ensure_ascii=False)} and model == {model_expr}'
            raw = client.search(
                collection_name=col,
                data=[vector],
                filter=expr,
                limit=30,
                output_fields=['document_id', 'model'],
                metric_type='COSINE',
            )
            hits = raw[0] if raw and isinstance(raw, list) and isinstance(raw[0], list) else (raw if isinstance(raw, list) else [])
            for hit in hits:
                if not isinstance(hit, dict):
                    continue
                cid = str(hit.get('id', ''))
                if cid not in by_id:
                    continue
                idx = by_id[cid]
                entity = hit.get('entity') if isinstance(hit.get('entity'), dict) else hit
                hit_doc_id = entity.get('document_id')
                if hit_doc_id is not None and hit_doc_id != rows[idx]['doc_id']:
                    continue
                raw_score = hit.get('distance', hit.get('score'))
                if isinstance(raw_score, bool) or not isinstance(raw_score, (int, float)) or not math.isfinite(raw_score):
                    continue
                score = float(raw_score)
                if score > 0.05 and score > best_by_idx.get(idx, 0.0):
                    best_by_idx[idx] = score
        return sorted(best_by_idx.items(), key=lambda x: -x[1])[:30]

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
        backend=self.vector_backend
        # 远端写入成功后才标记本地就绪；内部文档（external_allowed=False）物理零外发，绝不写入远端向量库。
        if backend=='milvus' and external_allowed:
            self._upsert_milvus_doc(doc_id,version,model,rows,vectors)
        elif backend=='milvus' and not external_allowed and prior_model and prior_model!='local-char-ngram-v1':
            self._delete_milvus_doc(doc_id)
        elif backend=='qdrant' and external_allowed:
            self._ensure_collection(len(vectors[0]))
            points=[{'id':row[0],'vector':vectors[i],'payload':{'document_id':doc_id,'ordinal':i,'model':model}} for i,row in enumerate(rows)]
            self._qdrant('PUT','/collections/'+self.settings.collection+'/points?wait=true',{'points':points})
        elif backend=='qdrant' and not external_allowed and prior_model and prior_model!='local-char-ngram-v1':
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
                    self.db.execute('INSERT INTO docs VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,model=excluded.model,updated=excluded.updated,version=excluded.version,version_known=1',(doc_id,fingerprint,model,time.time(),version,1))
                    self.db.execute('COMMIT')
                    self._retrieval_cache.invalidate(doc_id)
                except Exception:self.db.execute('ROLLBACK');raise
        self._evict_doc_cache(doc_id)
        if deleted_during_index:
            if external_allowed and backend=='milvus':
                try:self._delete_milvus_doc(doc_id)
                except Exception as error:failure('knowledge.delete_race_cleanup',error)
            elif external_allowed and backend=='qdrant':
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
            backend=self.vector_backend
            if backend=='milvus':self._delete_milvus_doc(doc_id)
            elif backend=='qdrant':self._delete_qdrant_doc(doc_id)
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
        backend = self.vector_backend
        use_remote_vector = backend in ('milvus', 'qdrant')
        select_cols = (
            "c.id,c.doc_id,c.title,c.body,c.ordinal,CASE WHEN c.model='local-char-ngram-v1' THEN c.embedding ELSE NULL END AS embedding,c.model,d.version AS document_version"
            if use_remote_vector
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
                need_vector=need_local_vecs and (r['model'] == 'local-char-ngram-v1' or (not use_remote_vector and r['doc_id'] in egress and r['model'] == self.provider.model_tag)),
            )
            for r in rows
        ]
        prepared_bm25=[(f[0],f[1]) for f in features]
        sparse=bm25(query,[],_prepared=prepared_bm25)[:30]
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
            if backend=='milvus':
                dense.extend(self._search_milvus(vector,remote_ids,self.provider.model_tag,by_id,rows))
                dense=sorted(dense,key=lambda x:-x[1])[:30]
            elif backend=='qdrant':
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
        except (httpx.HTTPError,MilvusRestError,ValueError,KeyError,TypeError) as error:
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
            # 仅本地字符特征向量模式（含内部不可外发文档）：以 BM25F 分片章节精排与聚焦规则子句为主，
            # 对低精度 char-ngram 向量采用平滑微弱连续加权（消除 top-30 截断断崖导致的随机哈希翻排），
            # 并结合已授权语料自动聚类的实体主体对齐，兼顾深层分片（ordinal>=1）与跨文档证据召回。
            candidate_pool=list(range(len(rows))) if len(rows)<=256 else list(dict.fromkeys([i for i,_ in sparse]+[i for i,_ in dense]))
            focus_query=_extract_service_focus_query(query)
            subj_key=(snapshot_epoch,tuple(sorted(allowed)))
            with self._chunk_cache_lock:
                cached_subj=self._subject_cache.get(subj_key)
                if cached_subj is not None:
                    self._subject_cache.move_to_end(subj_key)
            if cached_subj is None:
                cached_subj=_discover_doc_subjects(rows)
                with self._chunk_cache_lock:
                    self._subject_cache[subj_key]=cached_subj
                    self._subject_cache.move_to_end(subj_key)
                    while len(self._subject_cache)>256:
                        self._subject_cache.popitem(last=False)
            doc_to_subject,all_subjects=cached_subj
            queried_subjects=_match_queried_subjects(focus_query,all_subjects) if focus_query else set()
            if not queried_subjects and all_subjects:
                queried_subjects=_match_queried_subjects(query,all_subjects)
            entity_terms: set[str]=set()
            for subj in queried_subjects:
                entity_terms.update(_phrase_tokens(subj).keys())
            focus_sparse=bm25(focus_query,[],_prepared=prepared_bm25)[:30] if focus_query else []
            phrase_rank=self._phrase_specificity_ranking(
                query,rows,features,candidate_pool,entity_terms=entity_terms or None,
            )
            if focus_sparse and phrase_rank:
                scores=reciprocal_rank_fusion(sparse,focus_sparse,phrase_rank,weights=(0.40,1.15,1.40))
            elif phrase_rank:
                scores=reciprocal_rank_fusion(sparse,phrase_rank,weights=(1.0,1.30))
            elif focus_sparse:
                scores=reciprocal_rank_fusion(sparse,focus_sparse,weights=(0.50,1.15))
            else:
                scores=reciprocal_rank_fusion(sparse,dense,weights=(1.0,0.08))
            # 多子问/多方面知识检索融合：当纯知识提问包含 2..4 个独立子问句时，为每个子问的头部匹配分片叠加温和的方面覆盖分；
            # 若为多轮改写查询，对最新追问子句赋予更高近因权重。
            if not focus_query:
                turns=[t.strip() for t in _TURN_SPLIT_RE.split(query.strip()) if t.strip()]
                is_multiturn=len(turns)>=2 and len(turns[-1])>=6
                latest_turn=turns[-1] if is_multiturn else ''
                sub_clauses=[
                    c.strip() for c in _CLAUSE_SPLIT_RE.split(query)
                    if len(c.strip())>=6 and not _is_shopping_clause(c.strip())
                ]
                if 2<=len(sub_clauses)<=4:
                    n_sub=len(sub_clauses)
                    for clause in sub_clauses:
                        recency_mult=(1.55 if clause in latest_turn else 0.45) if is_multiturn else 1.0
                        aspect_w=(0.55/n_sub)*recency_mult
                        c_rank=bm25(clause,[],_prepared=prepared_bm25)[:4]
                        if not c_rank:
                            continue
                        c_max=c_rank[0][1] or 1.0
                        for rank_pos,(idx_c,c_val) in enumerate(c_rank,1):
                            scores[idx_c]=scores.get(idx_c,0.0)+aspect_w*(1.0/(60+rank_pos))+(0.004*recency_mult)*(c_val/c_max)/n_sub
            if dense:
                for i,d_val in dense:
                    if d_val>0:
                        scores[i]=scores.get(i,0.0)+0.002*min(1.0,float(d_val))
            if sparse:
                max_sparse=sparse[0][1]
                if max_sparse>0:
                    s_scale=0.004 if focus_sparse else 0.010
                    for i,s_val in sparse:
                        scores[i]=scores.get(i,0.0)+s_scale*(s_val/max_sparse)
            if focus_sparse:
                max_focus=focus_sparse[0][1]
                if max_focus>0:
                    for i,fs_val in focus_sparse:
                        scores[i]=scores.get(i,0.0)+0.010*(fs_val/max_focus)
            if phrase_rank:
                max_phrase=phrase_rank[0][1]
                if max_phrase>0:
                    p_scale=0.018 if focus_sparse else 0.015
                    for i,p_val in phrase_rank:
                        scores[i]=scores.get(i,0.0)+p_scale*(p_val/max_phrase)
            if queried_subjects:
                for i in list(scores):
                    subj=doc_to_subject.get(rows[i]['doc_id'])
                    if subj in queried_subjects:
                        scores[i]*=1.08
                    elif subj is not None and not any(subj.startswith(qs) or qs.startswith(subj) for qs in queried_subjects):
                        scores[i]*=0.58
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
