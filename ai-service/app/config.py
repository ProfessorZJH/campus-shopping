"""配置只从服务端环境读取，不接受前端指定模型服务地址、向量后端或数据库密钥。"""
from __future__ import annotations

from dataclasses import dataclass, fields
from ipaddress import ip_address
import logging
import math
import os
import re
from typing import Any
from urllib.parse import urlsplit

_logger = logging.getLogger("uvicorn.error")
_COLLECTION_PREFIX_RE = re.compile(r"^[a-zA-Z0-9_-]{1,48}$")
_ALLOWED_SSL_MODES = frozenset({"DISABLED", "PREFERRED", "REQUIRED", "VERIFY_CA", "VERIFY_IDENTITY"})
_ALLOWED_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high"})
_REASONING_FRONTIER_O_RE = re.compile(r"(?:^|[/:\-_])(?:o1|o3|o4)(?:$|[\-._])")
_REASONING_FRONTIER_SUBSTRS = ("gpt-5", "gemini-2.5", "gemini-3", "gemini-4")


def resolve_reasoning_effort(model_name: str, configured_effort: str = "") -> str | None:
    """解析思考力度：显式配置优先（'none' 关闭），否则为前沿推理模型默认 'low' 避免首帧长静默思考。"""
    eff = (configured_effort or "").strip().lower()
    if eff:
        if eff == "none":
            return None
        if eff in _ALLOWED_REASONING_EFFORTS:
            return eff
    low_model = (model_name or "").strip().lower()
    if low_model and (
        any(tag in low_model for tag in _REASONING_FRONTIER_SUBSTRS)
        or bool(_REASONING_FRONTIER_O_RE.search(low_model))
    ):
        return "low"
    return None


def validate_service_url(url: str, label: str, trusted_http_hosts: tuple[str, ...], *, root_only: bool = False):
    """只信任明确配置的内网 HTTP 对端；不解析 DNS 来猜测传输是否安全。"""
    if not url:
        return
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        _ = parsed.port
    except ValueError:
        raise ValueError(label + " 连接地址无效") from None
    if (
        parsed.scheme not in ("https", "http")
        or not host
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or "\\" in url
        or any(c.isspace() or ord(c) < 32 for c in url)
        or (root_only and parsed.path not in ("", "/"))
    ):
        raise ValueError(label + " 连接地址无效，不允许内嵌凭据、查询或片段")
    if parsed.scheme == "http":
        try:
            loopback = ip_address(host).is_loopback
        except ValueError:
            loopback = host == "localhost"
        if not loopback and host not in trusted_http_hosts:
            raise ValueError("公网 " + label + " 必须使用 TLS；内网 HTTP 须加入 AI_TRUSTED_HTTP_HOSTS")


def _parse_bool_env(raw: str | None, *, default: bool = True) -> bool:
    if raw is None or not raw.strip():
        return default
    norm = raw.strip().lower()
    if norm in ("1", "true", "yes", "on"):
        return True
    if norm in ("0", "false", "no", "off"):
        return False
    return default


def _map_legacy_knowledge_backend(raw_legacy: str, *, milvus_uri: str, embedding_key: str) -> str:
    norm = (raw_legacy or "").strip().lower()
    if norm == "milvus":
        return "milvus"
    if norm == "local":
        return "exact"
    if norm in ("", "auto"):
        return "milvus" if (milvus_uri and embedding_key) else "exact"
    return norm


@dataclass(frozen=True, init=False)
class Settings:
    api_key: str = ""
    vector_backend: str = "exact"
    vector_milvus_failure_policy: str = "fail_fast"
    exact_max_memory_mb: int = 512
    exact_delta_poll_seconds: int = 3
    milvus_index_type: str = "HNSW"
    knowledge_collection: str = "campus_knowledge"
    product_collection: str = "campus_products"
    embedding_url: str = ""
    embedding_key: str = ""
    embedding_model: str = ""
    embedding_fallback_model: str = ""
    embedding_dimensions: int = 0
    embedding_proxy: str = ""
    llm_url: str = ""
    llm_key: str = ""
    llm_model: str = ""
    llm_proxy: str = ""
    llm_reasoning_effort: str = ""
    iui_llm_provider: str = ""
    iui_llm_url: str = ""
    iui_llm_key: str = ""
    iui_llm_model: str = ""
    milvus_uri: str = ""
    milvus_token: str = ""
    milvus_transport: str = "auto"
    max_concurrent_requests: int = 4
    llm_timeout_seconds: int = 60
    trusted_http_hosts: tuple[str, ...] = ("milvus",)
    redis_enabled: bool = True
    redis_url: str = ""
    redis_username: str = ""
    redis_password: str = ""
    redis_namespace: str = "cs:dev"
    mysql_ro_host: str = ""
    mysql_ro_port: int = 3306
    mysql_ro_db: str = ""
    mysql_ro_user: str = ""
    mysql_ro_password: str = ""
    mysql_ro_ssl_mode: str = "DISABLED"
    reranker_url: str = ""
    reranker_key: str = ""
    reranker_model: str = ""
    vision_url: str = ""
    vision_key: str = ""
    vision_model: str = ""
    vision_timeout_seconds: float = 25.0
    agent_semantic_recall_budget_ms: int = 650
    agent_catalog_prefetch_enabled: bool = True
    agent_single_pass_fast_lock_enabled: bool = True

    def __init__(self, api_key: str = "", _legacy_storage_arg: str | None = None, **kwargs: Any):
        del _legacy_storage_arg
        # 兼容评测套件旧参数签名（不落盘也不读取任何本地文件）。
        kwargs.pop("db_path", None)
        legacy_kb = kwargs.pop("knowledge_vector_backend", None)

        declared = {f.name: f.default for f in fields(self)}
        if "api_key" in kwargs:
            api_key = kwargs.pop("api_key")

        explicit_vb = "vector_backend" in kwargs
        unknown = set(kwargs) - set(declared)
        if unknown:
            bad = sorted(unknown)[0]
            raise TypeError(f"Settings.__init__() got an unexpected keyword argument {bad!r}")

        merged = dict(declared)
        merged.update(kwargs)
        merged["api_key"] = api_key

        if not explicit_vb and legacy_kb is not None:
            merged["vector_backend"] = _map_legacy_knowledge_backend(
                str(legacy_kb),
                milvus_uri=str(merged.get("milvus_uri") or ""),
                embedding_key=str(merged.get("embedding_key") or ""),
            )

        merged["vector_backend"] = str(merged["vector_backend"] or "exact").strip().lower() or "exact"
        merged["vector_milvus_failure_policy"] = (
            str(merged["vector_milvus_failure_policy"] or "fail_fast").strip().lower() or "fail_fast"
        )
        merged["milvus_index_type"] = str(merged["milvus_index_type"] or "HNSW").strip().upper() or "HNSW"
        merged["mysql_ro_ssl_mode"] = str(merged["mysql_ro_ssl_mode"] or "DISABLED").strip().upper() or "DISABLED"
        merged["llm_reasoning_effort"] = str(merged.get("llm_reasoning_effort") or "").strip().lower()

        for name, val in merged.items():
            object.__setattr__(self, name, val)

    @property
    def mysql_ro_configured(self) -> bool:
        return bool(self.mysql_ro_host and self.mysql_ro_db and self.mysql_ro_user)

    @property
    def resolved_vision_config(self) -> tuple[str, str, str]:
        if self.vision_url and self.vision_key and self.vision_model:
            return (self.vision_url, self.vision_key, self.vision_model)
        if self.embedding_url and self.embedding_key and "generativelanguage.googleapis.com" in self.embedding_url.lower():
            return (self.embedding_url, self.embedding_key, "gemini-flash-lite-latest")
        low_llm = self.llm_model.lower()
        if self.llm_url and self.llm_key and any(
            tag in low_llm for tag in ("gemini", "gpt-4o", "gpt-4.1", "claude-3", "qwen-vl", "qwen2.5-vl", "vision", "-vl")
        ):
            return (self.llm_url, self.llm_key, self.llm_model)
        return ("", "", "")

    @property
    def resolved_knowledge_collection(self) -> str:
        return self.knowledge_collection or "campus_knowledge"

    @property
    def resolved_product_collection(self) -> str:
        return self.product_collection or "campus_products"

    def resolve_knowledge_backend(self, *, embedding_configured: bool | None = None) -> str:
        del embedding_configured
        return self.vector_backend

    @property
    def resolved_knowledge_backend(self) -> str:
        return self.vector_backend

    @classmethod
    def from_env(cls) -> Settings:
        embedding_url = os.getenv("EMBEDDING_BASE_URL", "").rstrip("/")
        embedding_key = os.getenv("EMBEDDING_API_KEY", "")
        embedding_model = os.getenv("EMBEDDING_MODEL", "")
        milvus_uri = os.getenv("MILVUS_URI", "").rstrip("/")
        milvus_token = os.getenv("MILVUS_TOKEN", "")

        raw_vb = os.getenv("VECTOR_BACKEND", "").strip().lower()
        if not raw_vb:
            legacy_kb = os.getenv("KNOWLEDGE_VECTOR_BACKEND", "").strip()
            if legacy_kb:
                _logger.warning("config_deprecated env=KNOWLEDGE_VECTOR_BACKEND replacement=VECTOR_BACKEND")
                raw_vb = _map_legacy_knowledge_backend(
                    legacy_kb, milvus_uri=milvus_uri, embedding_key=embedding_key
                )
            else:
                raw_vb = "exact"

        redis_enabled = _parse_bool_env(os.getenv("REDIS_ENABLED"), default=True)
        redis_addr = (os.getenv("REDIS_ADDRESS") or "").strip()
        if not redis_addr:
            for legacy_env in ("AI_REDIS_URL", "REDIS_CACHE_ADDRESS", "REDIS_SECURITY_ADDRESS"):
                legacy_val = (os.getenv(legacy_env) or "").strip()
                if legacy_val:
                    _logger.warning("config_deprecated env=%s replacement=REDIS_ADDRESS", legacy_env)
                    redis_addr = legacy_val
                    break
        if not redis_enabled:
            redis_addr = ""
        redis_pwd = (
            os.getenv("REDIS_PASSWORD")
            or os.getenv("AI_REDIS_PASSWORD")
            or os.getenv("REDIS_CACHE_PASSWORD")
            or os.getenv("REDIS_SECURITY_PASSWORD")
            or ""
        ).strip()

        llm_url = os.getenv("LLM_BASE_URL", "").rstrip("/")
        llm_key = os.getenv("LLM_API_KEY", "")
        llm_model = os.getenv("LLM_MODEL", "")

        iui_llm_provider = os.getenv("IUI_LLM_PROVIDER", "").strip().lower()
        iui_llm_url = ""
        iui_llm_key = ""
        iui_llm_model = ""
        if iui_llm_provider:
            if iui_llm_provider == "openai":
                iui_llm_url = (
                    os.getenv("IUI_LLM_BASE_URL", "").strip()
                    or os.getenv("OPENAI_BASE_URL", "").strip()
                    or "https://api.openai.com/v1"
                ).rstrip("/")
                iui_llm_key = os.getenv("IUI_LLM_API_KEY", "").strip() or os.getenv("OPENAI_API_KEY", "").strip()
                iui_llm_model = os.getenv("IUI_LLM_MODEL", "").strip() or os.getenv("OPENAI_MODEL", "").strip() or "gpt-4.1"
            else:
                iui_llm_url = os.getenv("IUI_LLM_BASE_URL", "").strip().rstrip("/")
                iui_llm_key = os.getenv("IUI_LLM_API_KEY", "").strip()
                iui_llm_model = os.getenv("IUI_LLM_MODEL", "").strip()

        raw_reasoning_effort = os.getenv("LLM_REASONING_EFFORT", "").strip().lower()
        llm_reasoning_effort = raw_reasoning_effort if raw_reasoning_effort in _ALLOWED_REASONING_EFFORTS else ""

        return cls(
            api_key=os.getenv("AI_SERVICE_KEY", ""),
            vector_backend=raw_vb,
            vector_milvus_failure_policy=(os.getenv("VECTOR_MILVUS_FAILURE_POLICY", "fail_fast").strip().lower() or "fail_fast"),
            exact_max_memory_mb=int(os.getenv("EXACT_MAX_MEMORY_MB", "512") or "512"),
            exact_delta_poll_seconds=int(os.getenv("EXACT_DELTA_POLL_SECONDS", "3") or "3"),
            milvus_index_type=(os.getenv("MILVUS_INDEX_TYPE", "HNSW").strip().upper() or "HNSW"),
            embedding_url=embedding_url,
            embedding_key=embedding_key,
            embedding_model=embedding_model,
            embedding_fallback_model=os.getenv("EMBEDDING_FALLBACK_MODEL", "").strip(),
            embedding_dimensions=int(os.getenv("EMBEDDING_DIMENSIONS", "0") or "0"),
            embedding_proxy=os.getenv("EMBEDDING_PROXY", "").strip(),
            llm_url=llm_url,
            llm_key=llm_key,
            llm_model=llm_model,
            llm_proxy=os.getenv("LLM_PROXY", "").strip(),
            llm_reasoning_effort=llm_reasoning_effort,
            iui_llm_provider=iui_llm_provider,
            iui_llm_url=iui_llm_url,
            iui_llm_key=iui_llm_key,
            iui_llm_model=iui_llm_model,
            milvus_uri=milvus_uri,
            milvus_token=milvus_token,
            milvus_transport=os.getenv("MILVUS_TRANSPORT", "auto").strip().lower() or "auto",
            product_collection=(os.getenv("MILVUS_PRODUCT_COLLECTION", "").strip() or "campus_products"),
            knowledge_collection=(os.getenv("MILVUS_KNOWLEDGE_COLLECTION", "").strip() or "campus_knowledge"),
            max_concurrent_requests=int(os.getenv("AI_MAX_CONCURRENT_REQUESTS", "4")),
            llm_timeout_seconds=int(os.getenv("LLM_TIMEOUT_SECONDS", "60")),
            trusted_http_hosts=tuple(
                x.strip().lower() for x in os.getenv("AI_TRUSTED_HTTP_HOSTS", "milvus").split(",") if x.strip()
            ),
            redis_enabled=redis_enabled,
            redis_url=redis_addr,
            redis_username=(os.getenv("REDIS_USERNAME") or "").strip(),
            redis_password=redis_pwd,
            redis_namespace=(os.getenv("REDIS_NAMESPACE") or "cs:dev").strip() or "cs:dev",
            mysql_ro_host=os.getenv("AI_MYSQL_RO_HOST", "").strip(),
            mysql_ro_port=int(os.getenv("AI_MYSQL_RO_PORT", "3306") or "3306"),
            mysql_ro_db=os.getenv("AI_MYSQL_RO_DB", "").strip(),
            mysql_ro_user=os.getenv("AI_MYSQL_RO_USER", "").strip(),
            mysql_ro_password=os.getenv("AI_MYSQL_RO_PASSWORD", ""),
            mysql_ro_ssl_mode=(os.getenv("AI_MYSQL_RO_SSL_MODE", "DISABLED").strip().upper() or "DISABLED"),
            reranker_url=(
                os.getenv("RERANK_BASE_URL") or os.getenv("RERANKER_BASE_URL") or os.getenv("AI_RERANKER_URL") or ""
            ).rstrip("/"),
            reranker_key=(
                os.getenv("RERANK_API_KEY") or os.getenv("RERANKER_API_KEY") or os.getenv("AI_RERANKER_KEY") or ""
            ),
            reranker_model=(
                os.getenv("RERANK_MODEL") or os.getenv("RERANKER_MODEL") or os.getenv("AI_RERANKER_MODEL") or ""
            ),
            vision_url=os.getenv("VISION_BASE_URL", "").rstrip("/"),
            vision_key=os.getenv("VISION_API_KEY", ""),
            vision_model=os.getenv("VISION_MODEL", ""),
            vision_timeout_seconds=float(os.getenv("VISION_TIMEOUT_SECONDS", "25.0") or "25.0"),
            agent_semantic_recall_budget_ms=int(os.getenv("AGENT_SEMANTIC_RECALL_BUDGET_MS", "650") or "650"),
            agent_catalog_prefetch_enabled=_parse_bool_env(os.getenv("AGENT_CATALOG_PREFETCH_ENABLED"), default=True),
            agent_single_pass_fast_lock_enabled=_parse_bool_env(os.getenv("AGENT_SINGLE_PASS_FAST_LOCK"), default=True),
        )

    def validate(self) -> None:
        if isinstance(self.max_concurrent_requests, bool) or not 1 <= self.max_concurrent_requests <= 32:
            raise ValueError("AI_MAX_CONCURRENT_REQUESTS 必须为1至32")
        if len(self.api_key) < 24:
            raise ValueError("必须设置至少24位 AI_SERVICE_KEY，且与 Java 端一致")
        if isinstance(self.llm_timeout_seconds, bool) or not 5 <= self.llm_timeout_seconds <= 60:
            raise ValueError("LLM_TIMEOUT_SECONDS 必须为5至60秒，保留 Java 网关的检索超时余量")
        if (
            isinstance(self.vision_timeout_seconds, bool)
            or not math.isfinite(float(self.vision_timeout_seconds))
            or not 5.0 <= float(self.vision_timeout_seconds) <= 60.0
        ):
            raise ValueError("VISION_TIMEOUT_SECONDS 必须为5至60秒")
        if (
            isinstance(self.agent_semantic_recall_budget_ms, bool)
            or not isinstance(self.agent_semantic_recall_budget_ms, int)
            or not 0 <= self.agent_semantic_recall_budget_ms <= 30000
        ):
            raise ValueError("AGENT_SEMANTIC_RECALL_BUDGET_MS 必须为0至30000毫秒")
        if self.vector_backend not in ("exact", "milvus"):
            raise ValueError("VECTOR_BACKEND 必须是 exact 或 milvus")
        if self.llm_reasoning_effort and self.llm_reasoning_effort not in _ALLOWED_REASONING_EFFORTS:
            raise ValueError("LLM_REASONING_EFFORT 必须是 none、minimal、low、medium 或 high")
        if self.vector_milvus_failure_policy not in ("fail_fast", "fallback_to_exact"):
            raise ValueError("VECTOR_MILVUS_FAILURE_POLICY 必须是 fail_fast 或 fallback_to_exact")
        if isinstance(self.exact_max_memory_mb, bool) or not 32 <= self.exact_max_memory_mb <= 8192:
            raise ValueError("EXACT_MAX_MEMORY_MB 必须为32至8192")
        if isinstance(self.exact_delta_poll_seconds, bool) or not 1 <= self.exact_delta_poll_seconds <= 60:
            raise ValueError("EXACT_DELTA_POLL_SECONDS 必须为1至60秒")
        if self.milvus_index_type not in ("HNSW", "IVF_FLAT"):
            raise ValueError("MILVUS_INDEX_TYPE 必须是 HNSW 或 IVF_FLAT")
        if not _COLLECTION_PREFIX_RE.fullmatch(self.resolved_knowledge_collection):
            raise ValueError("非法 Milvus 知识集合名前缀")
        if not _COLLECTION_PREFIX_RE.fullmatch(self.resolved_product_collection):
            raise ValueError("非法 Milvus 商品集合名前缀")
        if self.resolved_knowledge_collection == self.resolved_product_collection:
            raise ValueError("知识库与商品必须使用独立的 Milvus Collection")
        if self.embedding_dimensions != 0 and not (64 <= self.embedding_dimensions <= 4096):
            raise ValueError("EMBEDDING_DIMENSIONS 必须为 0（使用模型默认维度）或 64 至 4096")
        if self.embedding_fallback_model:
            if not self.embedding_model:
                raise ValueError("配置 EMBEDDING_FALLBACK_MODEL 前必须先配置主 EMBEDDING_MODEL")
            if len(self.embedding_fallback_model) > 128 or any(ord(ch) < 32 for ch in self.embedding_fallback_model):
                raise ValueError("EMBEDDING_FALLBACK_MODEL 格式非法")
        for proxy_val, proxy_env in ((self.embedding_proxy, "EMBEDDING_PROXY"), (self.llm_proxy, "LLM_PROXY")):
            if proxy_val:
                parsed_proxy = urlsplit(proxy_val)
                if parsed_proxy.scheme not in ("http", "https") or not parsed_proxy.hostname:
                    raise ValueError(f"{proxy_env} 必须为合法 http/https 代理地址")
                if parsed_proxy.username or parsed_proxy.password:
                    raise ValueError(f"{proxy_env} 不允许内嵌凭据")
                if parsed_proxy.scheme == "http" and parsed_proxy.hostname.lower() not in ("127.0.0.1", "localhost", "::1"):
                    raise ValueError(f"明文 HTTP {proxy_env} 仅允许本机回环地址")
        for prefix in ("embedding", "llm", "reranker", "vision", "iui_llm"):
            values = [getattr(self, prefix + "_" + x) for x in ("url", "key", "model")]
            if any(values) and not all(values):
                raise ValueError(prefix + " 的地址、密钥、模型名称必须同时配置")
        if self.milvus_transport not in ("auto", "grpc", "rest"):
            raise ValueError("MILVUS_TRANSPORT 必须是 auto、grpc 或 rest")
        if bool(self.milvus_uri) != bool(self.milvus_token):
            raise ValueError("Milvus 的地址与凭据必须一起配置")
        if self.vector_backend == "milvus" and not self.milvus_uri:
            raise ValueError("VECTOR_BACKEND=milvus 必须配置 MILVUS_URI 与 MILVUS_TOKEN")
        if any((self.mysql_ro_host, self.mysql_ro_db, self.mysql_ro_user, self.mysql_ro_password)):
            if not (self.mysql_ro_host and self.mysql_ro_db and self.mysql_ro_user):
                raise ValueError("AI_MYSQL_RO_HOST、AI_MYSQL_RO_DB 与 AI_MYSQL_RO_USER 必须同时配置")
            if any(ch.isspace() or ord(ch) < 32 for ch in self.mysql_ro_host):
                raise ValueError("AI_MYSQL_RO_HOST 格式非法")
            if isinstance(self.mysql_ro_port, bool) or not 1 <= self.mysql_ro_port <= 65535:
                raise ValueError("AI_MYSQL_RO_PORT 必须为 1 至 65535")
            if self.mysql_ro_ssl_mode not in _ALLOWED_SSL_MODES:
                raise ValueError("AI_MYSQL_RO_SSL_MODE 配置无效")
        for url, label, root_only in (
            (self.llm_url, "LLM", False),
            (self.iui_llm_url, "IUI LLM", False),
            (self.embedding_url, "Embedding", False),
            (self.reranker_url, "Reranker", False),
            (self.vision_url, "Vision", False),
            (self.milvus_uri, "Milvus", True),
        ):
            validate_service_url(url, label, self.trusted_http_hosts, root_only=root_only)
