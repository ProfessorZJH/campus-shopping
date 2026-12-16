"""配置只从服务端环境读取，不接受前端指定模型服务地址或密钥。"""
from dataclasses import dataclass
import os
from pathlib import Path
from ipaddress import ip_address
from urllib.parse import urlsplit


def validate_service_url(url: str, label: str, trusted_http_hosts: tuple[str, ...], *, root_only: bool = False):
    """只信任明确配置的内网 HTTP 对端；不解析 DNS 来猜测传输是否安全。"""
    if not url:
        return
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        raise ValueError(label + ' 连接地址无效') from None
    if (parsed.scheme not in ('https', 'http') or not host or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment or '\\' in url
            or any(c.isspace() or ord(c) < 32 for c in url)
            or (root_only and parsed.path not in ('', '/'))):
        raise ValueError(label + ' 连接地址无效，不允许内嵌凭据、查询或片段')
    if parsed.scheme == 'http':
        try:
            loopback = ip_address(host).is_loopback
        except ValueError:
            loopback = host == 'localhost'
        if not loopback and host not in trusted_http_hosts:
            raise ValueError('公网 ' + label + ' 必须使用 TLS；内网 HTTP 须加入 AI_TRUSTED_HTTP_HOSTS')

@dataclass(frozen=True)
class Settings:
    api_key: str
    db_path: str
    knowledge_collection: str = "campus_knowledge_v1"
    embedding_url: str = ""
    embedding_key: str = ""
    embedding_model: str = ""
    embedding_fallback_model: str = ""
    embedding_dimensions: int = 0
    embedding_proxy: str = ""
    llm_url: str = ""
    llm_key: str = ""
    llm_model: str = ""
    milvus_uri: str = ""
    milvus_token: str = ""
    product_collection: str = "campus_products_v1"
    knowledge_vector_backend: str = "auto"
    max_concurrent_requests: int = 4
    llm_timeout_seconds: int = 60
    trusted_http_hosts: tuple[str, ...] = ('milvus',)
    milvus_transport: str = "auto"
    redis_url: str = ""
    redis_password: str = ""
    redis_namespace: str = "cs:dev"
    reranker_url: str = ""
    reranker_key: str = ""
    reranker_model: str = ""
    vision_url: str = ""
    vision_key: str = ""
    vision_model: str = ""

    @property
    def resolved_vision_config(self) -> tuple[str, str, str]:
        if self.vision_url and self.vision_key and self.vision_model:
            return (self.vision_url, self.vision_key, self.vision_model)
        if self.embedding_url and self.embedding_key and "generativelanguage.googleapis.com" in self.embedding_url.lower():
            return (self.embedding_url, self.embedding_key, "gemini-flash-lite-latest")
        low_llm = self.llm_model.lower()
        if self.llm_url and self.llm_key and any(tag in low_llm for tag in ("gemini", "gpt-4o", "gpt-4.1", "claude-3", "qwen-vl", "qwen2.5-vl", "vision", "-vl")):
            return (self.llm_url, self.llm_key, self.llm_model)
        return ("", "", "")

    @property
    def resolved_knowledge_collection(self) -> str:
        return self.knowledge_collection or "campus_knowledge_v1"

    def resolve_knowledge_backend(self, *, embedding_configured: bool | None = None) -> str:
        if self.knowledge_vector_backend != "auto":
            return self.knowledge_vector_backend
        has_emb = bool(self.embedding_key) if embedding_configured is None else bool(embedding_configured)
        if self.milvus_uri and has_emb:
            return "milvus"
        return "local"

    @property
    def resolved_knowledge_backend(self) -> str:
        return self.resolve_knowledge_backend()

    @classmethod
    def from_env(cls):
        return cls(api_key=os.getenv("AI_SERVICE_KEY", ""),db_path=os.getenv("AI_DB_PATH", "./var/knowledge.sqlite3"),
            embedding_url=os.getenv("EMBEDDING_BASE_URL", "").rstrip("/"),embedding_key=os.getenv("EMBEDDING_API_KEY", ""),embedding_model=os.getenv("EMBEDDING_MODEL", ""),embedding_fallback_model=os.getenv("EMBEDDING_FALLBACK_MODEL", "").strip(),embedding_dimensions=int(os.getenv("EMBEDDING_DIMENSIONS", "0") or "0"),embedding_proxy=os.getenv("EMBEDDING_PROXY", "").strip(),
            llm_url=os.getenv("LLM_BASE_URL", "").rstrip("/"),llm_key=os.getenv("LLM_API_KEY", ""),llm_model=os.getenv("LLM_MODEL", ""),
            milvus_uri=os.getenv("MILVUS_URI", "").rstrip("/"),milvus_token=os.getenv("MILVUS_TOKEN", ""),
            milvus_transport=os.getenv("MILVUS_TRANSPORT", "auto").strip().lower() or "auto",
            product_collection=os.getenv("MILVUS_PRODUCT_COLLECTION", "campus_products_v1"),
            knowledge_collection=(os.getenv("MILVUS_KNOWLEDGE_COLLECTION", "").strip() or "campus_knowledge_v1"),
            knowledge_vector_backend=(os.getenv("KNOWLEDGE_VECTOR_BACKEND", "auto").strip().lower() or "auto"),
            max_concurrent_requests=int(os.getenv("AI_MAX_CONCURRENT_REQUESTS", "4")),
            llm_timeout_seconds=int(os.getenv("LLM_TIMEOUT_SECONDS", "60")),
            trusted_http_hosts=tuple(x.strip().lower() for x in os.getenv('AI_TRUSTED_HTTP_HOSTS', 'milvus').split(',') if x.strip()),
            redis_url=(os.getenv("AI_REDIS_URL") or os.getenv("REDIS_CACHE_ADDRESS") or "").strip(),
            redis_password=(os.getenv("AI_REDIS_PASSWORD") or os.getenv("REDIS_CACHE_PASSWORD") or "").strip(),
            redis_namespace=(os.getenv("REDIS_NAMESPACE") or "cs:dev").strip() or "cs:dev",
            reranker_url=(os.getenv("RERANK_BASE_URL") or os.getenv("RERANKER_BASE_URL") or os.getenv("AI_RERANKER_URL") or "").rstrip("/"),
            reranker_key=os.getenv("RERANK_API_KEY") or os.getenv("RERANKER_API_KEY") or os.getenv("AI_RERANKER_KEY") or "",
            reranker_model=os.getenv("RERANK_MODEL") or os.getenv("RERANKER_MODEL") or os.getenv("AI_RERANKER_MODEL") or "",
            vision_url=os.getenv("VISION_BASE_URL", "").rstrip("/"),
            vision_key=os.getenv("VISION_API_KEY", ""),
            vision_model=os.getenv("VISION_MODEL", ""))
    def validate(self):
        if not 1<=self.max_concurrent_requests<=32:raise ValueError("AI_MAX_CONCURRENT_REQUESTS 必须为1至32")
        if len(self.api_key)<24:
            raise ValueError("必须设置至少24位 AI_SERVICE_KEY，且与 Java 端一致")
        if not 5<=self.llm_timeout_seconds<=60:
            raise ValueError("LLM_TIMEOUT_SECONDS 必须为5至60秒，保留 Java 网关的检索超时余量")
        import re
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", self.resolved_knowledge_collection):
            raise ValueError("非法 Milvus 知识集合名")
        if self.knowledge_vector_backend not in ("auto", "milvus", "local"):
            raise ValueError("KNOWLEDGE_VECTOR_BACKEND 必须是 auto、milvus 或 local")
        if self.embedding_dimensions != 0 and not (64 <= self.embedding_dimensions <= 4096):
            raise ValueError("EMBEDDING_DIMENSIONS 必须为 0（使用模型默认维度）或 64 至 4096")
        if self.embedding_fallback_model:
            if not self.embedding_model:
                raise ValueError("配置 EMBEDDING_FALLBACK_MODEL 前必须先配置主 EMBEDDING_MODEL")
            if len(self.embedding_fallback_model) > 128 or any(ord(ch) < 32 for ch in self.embedding_fallback_model):
                raise ValueError("EMBEDDING_FALLBACK_MODEL 格式非法")
        if self.embedding_proxy:
            parsed_proxy = urlsplit(self.embedding_proxy)
            if parsed_proxy.scheme not in ("http", "https") or not parsed_proxy.hostname:
                raise ValueError("EMBEDDING_PROXY 必须为合法 http/https 代理地址")
            if parsed_proxy.username or parsed_proxy.password:
                raise ValueError("EMBEDDING_PROXY 不允许内嵌凭据")
            if parsed_proxy.scheme == "http" and parsed_proxy.hostname.lower() not in ("127.0.0.1", "localhost", "::1"):
                raise ValueError("明文 HTTP EMBEDDING_PROXY 仅允许本机回环地址")
        for prefix in ("embedding", "llm", "reranker", "vision"):
            values=[getattr(self,prefix+"_"+x) for x in ("url","key","model")]
            if any(values) and not all(values):
                raise ValueError(prefix+" 的地址、密钥、模型名称必须同时配置")
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", self.product_collection):
            raise ValueError("非法 Milvus 商品集合名")
        if self.milvus_transport not in ("auto", "grpc", "rest"):
            raise ValueError("MILVUS_TRANSPORT 必须是 auto、grpc 或 rest")
        if bool(self.milvus_uri)!=bool(self.milvus_token):
            raise ValueError("Milvus 的地址与凭据必须一起配置")
        if self.knowledge_vector_backend == "milvus" and not self.milvus_uri:
            raise ValueError("KNOWLEDGE_VECTOR_BACKEND=milvus 必须配置 MILVUS_URI 与 MILVUS_TOKEN")
        if self.milvus_uri and self.knowledge_vector_backend != "local" and self.resolved_knowledge_collection == self.product_collection:
            raise ValueError("知识库与商品必须使用独立的 Milvus Collection")
        for url, label, root_only in ((self.llm_url, 'LLM', False), (self.embedding_url, 'Embedding', False),
                                      (self.reranker_url, 'Reranker', False), (self.vision_url, 'Vision', False),
                                      (self.milvus_uri, 'Milvus', True)):
            validate_service_url(url, label, self.trusted_http_hosts, root_only=root_only)
        Path(self.db_path).parent.mkdir(parents=True,exist_ok=True)
