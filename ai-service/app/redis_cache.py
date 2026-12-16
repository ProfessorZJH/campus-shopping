"""基于官方 redis-py 的缓存客户端，内置有界线程安全 LRU 内存降级。

安全约束：
1. 仅面向可驱逐缓存层（redis-cache，如 Embedding 缓存），任何连接或协议异常必须 fail-open，禁止承接锁或门控原语。
2. 强制命名空间隔离、有界载荷与 TTL 上限、严格 JSON 校验及损坏条目自愈。
3. 绝不在日志、repr 或异常消息中暴露 Redis 密码、用户名或原始凭据 URL。
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Sequence
import base64
import json
import logging
import math
import re
import struct
import threading
import time
from typing import Any
from urllib.parse import unquote, urlsplit

import redis

from .observability import format_structured_log, record_redis_cache_shed

_logger = logging.getLogger("uvicorn.error")

_MAX_KEY_LENGTH = 512
_MAX_VALUE_BYTES = 2 * 1024 * 1024
_MAX_EMBED_VALUE_BYTES = 64 * 1024
_DEFAULT_EMBED_TTL_SECONDS = 7200
_EMBED_F32_PREFIX = "f32:"
_WATERMARK_SAMPLE_SECONDS = 10.0
_WATERMARK_RATIO = 0.75
_SHED_WARN_INTERVAL_SECONDS = 30.0
_MAX_TTL_SECONDS = 31_536_000
_DEFAULT_LRU_FILL_TTL_SECONDS = 3600
_PIPELINE_BATCH_SIZE = 256
_MAX_ITEMS_LIMIT = 100_000
_MIN_TIMEOUT_SECONDS = 0.05
_MAX_TIMEOUT_SECONDS = 30.0
_MAX_NAMESPACE_LEN = 64

_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_NAMESPACE_STRIP_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff\s]+")


def _reject_json_constant(_token: str) -> Any:
    raise ValueError("non-finite json constant")


def _normalize_namespace(namespace: Any) -> str:
    raw = str(namespace) if isinstance(namespace, str) else ""
    return _NAMESPACE_STRIP_RE.sub("", raw)[:_MAX_NAMESPACE_LEN] or "cs:dev"


def _normalize_timeout(timeout: Any) -> float:
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(float(timeout)):
        return 0.25
    return min(_MAX_TIMEOUT_SECONDS, max(_MIN_TIMEOUT_SECONDS, float(timeout)))


def _normalize_max_items(max_items: Any) -> int:
    if isinstance(max_items, bool) or not isinstance(max_items, (int, float)) or not math.isfinite(float(max_items)):
        return 512
    return min(_MAX_ITEMS_LIMIT, max(1, int(float(max_items))))


def _normalize_ttl(ttl_seconds: Any) -> int | None:
    if ttl_seconds is None or isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, (int, float)):
        return None
    val = float(ttl_seconds)
    if math.isnan(val) or val <= 0.0:
        return None
    return _MAX_TTL_SECONDS if (math.isinf(val) or val >= _MAX_TTL_SECONDS) else max(1, int(val))


def _dumps_json_safe(val: Any) -> str | None:
    try:
        serialized = json.dumps(val, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        return serialized if len(serialized.encode("utf-8")) <= _MAX_VALUE_BYTES else None
    except Exception:
        return None


def _loads_json_safe(raw: Any) -> tuple[bool, Any, str]:
    try:
        if isinstance(raw, (bytes, bytearray)):
            if len(raw) > _MAX_VALUE_BYTES:
                return False, None, ""
            text = raw.decode("utf-8")
        elif isinstance(raw, str) and len(raw.encode("utf-8")) <= _MAX_VALUE_BYTES:
            text = raw
        else:
            return False, None, ""
        return True, json.loads(text, parse_constant=_reject_json_constant), text
    except Exception:
        return False, None, ""


def _encode_embedding_f32_safe(vec: Any) -> tuple[str | None, list[float] | None]:
    """将有限浮点向量序列化为 `f32:<base64>`，强制单条 <= 64 KB。"""
    if isinstance(vec, (str, bytes, bytearray)) or not isinstance(vec, Sequence) or not vec or len(vec) > 8192:
        return None, None
    vals: list[float] = []
    for item in vec:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            return None, None
        fval = float(item)
        if not math.isfinite(fval):
            return None, None
        vals.append(fval)
    try:
        packed = struct.pack(f"<{len(vals)}f", *vals)
        quantized = list(struct.unpack(f"<{len(vals)}f", packed))
        if not all(math.isfinite(x) for x in quantized):
            return None, None
        encoded = _EMBED_F32_PREFIX + base64.b64encode(packed).decode("ascii")
        if len(encoded.encode("ascii")) > _MAX_EMBED_VALUE_BYTES:
            return None, None
        return encoded, quantized
    except Exception:
        return None, None


def _decode_embedding_f32_safe(raw: Any) -> tuple[bool, list[float] | None, str]:
    """解码 `f32:<base64>`（兼容无前缀纯 base64 或过渡期 JSON 列表），单条上限 64 KB。"""
    try:
        if isinstance(raw, (bytes, bytearray)):
            if len(raw) > _MAX_EMBED_VALUE_BYTES:
                return False, None, ""
            text = raw.decode("utf-8").strip()
        elif isinstance(raw, str) and len(raw.encode("utf-8")) <= _MAX_EMBED_VALUE_BYTES:
            text = raw.strip()
        else:
            return False, None, ""
        if not text:
            return False, None, ""
        if text.startswith(_EMBED_F32_PREFIX):
            b64_part = text[len(_EMBED_F32_PREFIX) :]
            blob = base64.b64decode(b64_part, validate=True)
            if not blob or len(blob) % 4 != 0:
                return False, None, ""
            dim = len(blob) // 4
            if dim < 1 or dim > 8192:
                return False, None, ""
            vals = list(struct.unpack(f"<{dim}f", blob))
            if not all(math.isfinite(x) for x in vals):
                return False, None, ""
            return True, vals, text
        if text.startswith("["):
            parsed = json.loads(text, parse_constant=_reject_json_constant)
            encoded, quantized = _encode_embedding_f32_safe(parsed)
            if encoded is not None and quantized is not None:
                return True, quantized, encoded
            return False, None, ""
        blob = base64.b64decode(text, validate=True)
        if not blob or len(blob) % 4 != 0:
            return False, None, ""
        dim = len(blob) // 4
        if dim < 1 or dim > 8192:
            return False, None, ""
        vals = list(struct.unpack(f"<{dim}f", blob))
        if not all(math.isfinite(x) for x in vals):
            return False, None, ""
        return True, vals, _EMBED_F32_PREFIX + text
    except Exception:
        return False, None, ""


def _parse_redis_memory_info(info: Any) -> tuple[int, int]:
    """解析 `INFO memory` 返回的字典或原始字节/文本，返回 (used_memory, maxmemory)。"""
    if isinstance(info, dict):
        used = info.get("used_memory", 0)
        maxm = info.get("maxmemory", 0)
        u_int = int(used) if isinstance(used, (int, float)) and not isinstance(used, bool) and used >= 0 else 0
        m_int = int(maxm) if isinstance(maxm, (int, float)) and not isinstance(maxm, bool) and maxm >= 0 else 0
        return u_int, m_int
    if isinstance(info, (bytes, bytearray)):
        text = info.decode("utf-8", errors="ignore")
    elif isinstance(info, str):
        text = info
    else:
        return 0, 0
    used_val, max_val = 0, 0
    for line in text.splitlines():
        if line.startswith("used_memory:"):
            try:
                used_val = max(0, int(line.split(":", 1)[1].strip()))
            except ValueError:
                pass
        elif line.startswith("maxmemory:"):
            try:
                max_val = max(0, int(line.split(":", 1)[1].strip()))
            except ValueError:
                pass
    return used_val, max_val


class RedisCache:
    """官方 redis-py 薄适配客户端；连接异常时自动 fail-open 并回退至有界内存 LRU。"""

    def __init__(
        self,
        url: str = "",
        password: str = "",
        namespace: str = "cs:dev",
        *,
        username: str = "",
        timeout: float = 0.25,
        max_items: int = 512,
        watermark_ratio: float = _WATERMARK_RATIO,
        watermark_sample_seconds: float = _WATERMARK_SAMPLE_SECONDS,
        clock: Callable[[], float] | None = None,
    ):
        self.namespace = _normalize_namespace(namespace)
        self._namespace_prefix = f"{self.namespace}:"
        self.timeout = _normalize_timeout(timeout)
        self.max_items = _normalize_max_items(max_items)
        self._clock = clock or time.monotonic
        self._watermark_ratio = (
            _WATERMARK_RATIO
            if isinstance(watermark_ratio, bool) or not isinstance(watermark_ratio, (int, float)) or not (0.05 <= float(watermark_ratio) <= 1.0)
            else float(watermark_ratio)
        )
        self._watermark_sample_seconds = (
            _WATERMARK_SAMPLE_SECONDS
            if isinstance(watermark_sample_seconds, bool) or not isinstance(watermark_sample_seconds, (int, float)) or float(watermark_sample_seconds) < 0.0
            else float(watermark_sample_seconds)
        )
        self._probe_lock = threading.Lock()
        self._last_memory_probe_at: float | None = None
        self._shedding_active = False
        self._last_shed_warn_at = 0.0
        self.enabled, self.host, self.port, self.username, self._password, self.db, self.use_tls = False, "", 6379, "", "", 0, False
        self._client: redis.Redis | None = None
        self._down_until = 0.0
        self._failure_cooldown = 5.0
        self._lru_lock = threading.Lock()
        self._lru: OrderedDict[str, tuple[float | None, str]] = OrderedDict()
        self._configure(url, password, username=username)

    def __repr__(self) -> str:
        return (
            f"RedisCache(enabled={self.enabled}, host={self.host!r}, port={self.port}, "
            f"db={self.db}, tls={self.use_tls}, namespace={self.namespace!r}, max_items={self.max_items})"
        )

    __str__ = __repr__

    def _configure(self, url: str, password: str, *, username: str = "") -> None:
        if not isinstance(url, str):
            return
        raw_url = url.strip()
        if not raw_url or _CONTROL_OR_SURROGATE_RE.search(raw_url):
            return
        try:
            parsed = urlsplit(raw_url if "://" in raw_url else "redis://" + raw_url)
            if parsed.scheme not in ("redis", "rediss") or not parsed.hostname or any(ch.isspace() for ch in parsed.hostname):
                return
            port = 6379 if parsed.port is None else parsed.port
            if not 1 <= port <= 65535:
                return
            path = parsed.path.lstrip("/")
            if path and (not path.isdigit() or int(path) > 1024):
                return
            db = int(path) if path else 0
        except ValueError:
            return
        self.host, self.port, self.use_tls, self.db = parsed.hostname, port, parsed.scheme == "rediss", db
        url_user = unquote(parsed.username) if parsed.username else ""
        self.username = username.strip() if (isinstance(username, str) and username.strip()) else url_user
        url_pwd = unquote(parsed.password) if parsed.password else ""
        self._password = password if (isinstance(password, str) and password) else url_pwd
        self._client = redis.Redis(
            host=self.host, port=self.port, db=self.db,
            username=self.username or None, password=self._password or None,
            ssl=self.use_tls, socket_timeout=self.timeout, socket_connect_timeout=self.timeout,
            retry_on_timeout=False, decode_responses=False, protocol=2,
            lib_name=None, lib_version=None, max_connections=16,
        )
        self.enabled = True

    def _scoped_key(self, key: Any) -> str | None:
        if not isinstance(key, str) or not key.strip() or len(key) > _MAX_KEY_LENGTH or _CONTROL_OR_SURROGATE_RE.search(key):
            return None
        if key.startswith(self._namespace_prefix):
            return key if key[len(self._namespace_prefix):].strip() else None
        scoped = self._namespace_prefix + key
        return scoped if len(scoped) <= _MAX_KEY_LENGTH + _MAX_NAMESPACE_LEN + 1 else None

    def _remote_ready(self, now: float | None = None) -> bool:
        return bool(self.enabled and self._client is not None and (self._clock() if now is None else now) >= self._down_until)

    def _should_shed_remote_write(self, count: int = 1) -> bool:
        """每 10 秒最多采样一次 `INFO memory`；当 `maxmemory > 0 && used_memory / maxmemory >= 0.75` 时熔断非关键缓存写入。"""
        if not self._remote_ready() or self._client is None:
            return False
        now = self._clock()
        need_probe = False
        with self._probe_lock:
            if self._last_memory_probe_at is None or (now - self._last_memory_probe_at) >= self._watermark_sample_seconds:
                self._last_memory_probe_at = now
                need_probe = True
        if need_probe:
            shed = False
            try:
                raw_info = self._client.execute_command("INFO", "memory")
                used_mem, max_mem = _parse_redis_memory_info(raw_info)
                if max_mem > 0 and (used_mem / max_mem) >= self._watermark_ratio:
                    shed = True
            except Exception:
                shed = False
            with self._probe_lock:
                self._shedding_active = shed
        with self._probe_lock:
            active = self._shedding_active
            should_warn = active and (now - self._last_shed_warn_at >= _SHED_WARN_INTERVAL_SECONDS)
            if should_warn:
                self._last_shed_warn_at = now
        if active:
            record_redis_cache_shed(count)
            if should_warn:
                _logger.warning(
                    format_structured_log(
                        "redis_cache_watermark_shed",
                        namespace=self.namespace,
                        shed_keys=count,
                        watermark_ratio=self._watermark_ratio,
                    )
                )
        return active

    def _lru_set_many(self, pairs: list[tuple[str, str]], ttl_seconds: int | None) -> None:
        if not pairs:
            return
        dedup_tail = {sk: ser for sk, ser in pairs[-self.max_items:]}
        norm_ttl = _normalize_ttl(ttl_seconds)
        expires_at = (self._clock() + norm_ttl) if norm_ttl is not None else None
        with self._lru_lock:
            for sk, ser in dedup_tail.items():
                self._lru[sk] = (expires_at, ser)
                self._lru.move_to_end(sk)
                while len(self._lru) > self.max_items:
                    self._lru.popitem(last=False)

    def _evict_corrupt_keys(self, scoped_keys: list[str]) -> None:
        unique_scoped = list(dict.fromkeys(scoped_keys))
        with self._lru_lock:
            for sk in unique_scoped:
                self._lru.pop(sk, None)
        if not self._remote_ready() or self._client is None:
            return
        for start in range(0, len(unique_scoped), _PIPELINE_BATCH_SIZE):
            try:
                self._client.delete(*unique_scoped[start:start + _PIPELINE_BATCH_SIZE])
            except Exception:
                break

    def ping(self) -> bool:
        if not self.enabled or self._client is None:
            return False
        try:
            ok = bool(self._client.ping())
            self._down_until = 0.0 if ok else (self._clock() + self._failure_cooldown)
            return ok
        except Exception:
            self._down_until = self._clock() + self._failure_cooldown
            return False

    def get_json(self, key: str) -> Any | None:
        return self.get_json_many([key]).get(key)

    def get_json_many(self, keys: list[str]) -> dict[str, Any]:
        if not keys:
            return {}
        key_pairs: list[tuple[str, str]] = []
        seen: set[str] = set()
        for key in keys:
            if isinstance(key, str) and key not in seen and (sk := self._scoped_key(key)) is not None:
                seen.add(key)
                key_pairs.append((key, sk))
        if not key_pairs:
            return {}
        now, raw_hits, misses = self._clock(), [], []
        with self._lru_lock:
            for caller_key, sk in key_pairs:
                entry = self._lru.get(sk)
                if entry is None or (entry[0] is not None and now >= entry[0]):
                    if entry is not None:
                        self._lru.pop(sk, None)
                    misses.append((caller_key, sk))
                else:
                    self._lru.move_to_end(sk)
                    raw_hits.append((caller_key, sk, entry[1]))
        results: dict[str, Any] = {}
        corrupt_local: list[str] = []
        for caller_key, sk, serialized in raw_hits:
            ok, value, _ = _loads_json_safe(serialized)
            if ok:
                results[caller_key] = value
            else:
                corrupt_local.append(sk)
                misses.append((caller_key, sk))
        if corrupt_local:
            with self._lru_lock:
                for sk in corrupt_local:
                    self._lru.pop(sk, None)
        if not misses or not self._remote_ready(now) or self._client is None:
            return results
        fetched_raw, corrupt_remote = [], []
        for start in range(0, len(misses), _PIPELINE_BATCH_SIZE):
            batch = misses[start:start + _PIPELINE_BATCH_SIZE]
            try:
                pipe = self._client.pipeline(transaction=False)
                for _, sk in batch:
                    pipe.get(sk)
                replies = pipe.execute()
                self._down_until = 0.0
            except Exception:
                self._down_until = self._clock() + self._failure_cooldown
                break
            for (caller_key, sk), raw in zip(batch, replies):
                if raw is None:
                    continue
                ok, value, text = _loads_json_safe(raw)
                if ok:
                    results[caller_key] = value
                    fetched_raw.append((sk, text))
                else:
                    corrupt_remote.append(sk)
        if corrupt_remote:
            self._evict_corrupt_keys(corrupt_remote)
        if fetched_raw:
            self._lru_set_many(fetched_raw, ttl_seconds=_DEFAULT_LRU_FILL_TTL_SECONDS)
        return results

    def set_json(self, key: str, val: Any, ttl_seconds: int = 86400) -> bool:
        return self.set_json_many([(key, val)], ttl_seconds=ttl_seconds) > 0

    def set_json_many(self, items: list[tuple[str, Any]], ttl_seconds: int = 86400) -> int:
        encoded: list[tuple[str, str]] = []
        for entry in items or ():
            if isinstance(entry, tuple) and len(entry) == 2:
                sk = self._scoped_key(entry[0])
                ser = _dumps_json_safe(entry[1]) if sk is not None else None
                if sk is not None and ser is not None:
                    encoded.append((sk, ser))
        if not encoded:
            return 0
        norm_ttl = _normalize_ttl(ttl_seconds)
        self._lru_set_many(encoded, ttl_seconds=norm_ttl)
        if not self._remote_ready() or self._client is None:
            return 0
        if self._should_shed_remote_write(len(encoded)):
            return 0
        written = 0
        for start in range(0, len(encoded), _PIPELINE_BATCH_SIZE):
            batch = encoded[start:start + _PIPELINE_BATCH_SIZE]
            try:
                pipe = self._client.pipeline(transaction=False)
                for sk, serialized in batch:
                    pipe.set(sk, serialized, ex=norm_ttl)
                pipe.execute()
                self._down_until = 0.0
                written += len(batch)
            except Exception:
                self._down_until = self._clock() + self._failure_cooldown
                return written
        return written

    def get_embedding(self, key: str) -> list[float] | None:
        return self.get_embedding_many([key]).get(key)

    def get_embedding_many(self, keys: list[str]) -> dict[str, list[float]]:
        """批量读取 float32 base64 编码的 Embedding 缓存（单条 <= 64 KB，损坏条目自动清理）。"""
        if not keys:
            return {}
        key_pairs: list[tuple[str, str]] = []
        seen: set[str] = set()
        for key in keys:
            if isinstance(key, str) and key not in seen and (sk := self._scoped_key(key)) is not None:
                seen.add(key)
                key_pairs.append((key, sk))
        if not key_pairs:
            return {}
        now, raw_hits, misses = self._clock(), [], []
        with self._lru_lock:
            for caller_key, sk in key_pairs:
                entry = self._lru.get(sk)
                if entry is None or (entry[0] is not None and now >= entry[0]):
                    if entry is not None:
                        self._lru.pop(sk, None)
                    misses.append((caller_key, sk))
                else:
                    self._lru.move_to_end(sk)
                    raw_hits.append((caller_key, sk, entry[1]))
        results: dict[str, list[float]] = {}
        corrupt_local: list[str] = []
        for caller_key, sk, serialized in raw_hits:
            ok, vec, _ = _decode_embedding_f32_safe(serialized)
            if ok and vec is not None:
                results[caller_key] = vec
            else:
                corrupt_local.append(sk)
                misses.append((caller_key, sk))
        if corrupt_local:
            with self._lru_lock:
                for sk in corrupt_local:
                    self._lru.pop(sk, None)
        if not misses or not self._remote_ready(now) or self._client is None:
            return results
        fetched_raw: list[tuple[str, str]] = []
        corrupt_remote: list[str] = []
        for start in range(0, len(misses), _PIPELINE_BATCH_SIZE):
            batch = misses[start : start + _PIPELINE_BATCH_SIZE]
            try:
                pipe = self._client.pipeline(transaction=False)
                for _, sk in batch:
                    pipe.get(sk)
                replies = pipe.execute()
                self._down_until = 0.0
            except Exception:
                self._down_until = self._clock() + self._failure_cooldown
                break
            for (caller_key, sk), raw in zip(batch, replies):
                if raw is None:
                    continue
                ok, vec, normalized_text = _decode_embedding_f32_safe(raw)
                if ok and vec is not None:
                    results[caller_key] = vec
                    fetched_raw.append((sk, normalized_text))
                else:
                    corrupt_remote.append(sk)
        if corrupt_remote:
            self._evict_corrupt_keys(corrupt_remote)
        if fetched_raw:
            self._lru_set_many(fetched_raw, ttl_seconds=min(_DEFAULT_LRU_FILL_TTL_SECONDS, _DEFAULT_EMBED_TTL_SECONDS))
        return results

    def set_embedding(self, key: str, vector: Sequence[float], ttl_seconds: int = _DEFAULT_EMBED_TTL_SECONDS) -> bool:
        return self.set_embedding_many([(key, vector)], ttl_seconds=ttl_seconds) > 0

    def set_embedding_many(
        self,
        items: list[tuple[str, Sequence[float]]],
        ttl_seconds: int = _DEFAULT_EMBED_TTL_SECONDS,
    ) -> int:
        """批量写入 float32 base64 编码的 Embedding 缓存（默认 TTL 7200s=2h，单条 <= 64 KB，受 75% 内存水位写熔断保护）。"""
        encoded: list[tuple[str, str]] = []
        for entry in items or ():
            if isinstance(entry, tuple) and len(entry) == 2:
                sk = self._scoped_key(entry[0])
                ser, _ = _encode_embedding_f32_safe(entry[1]) if sk is not None else (None, None)
                if sk is not None and ser is not None:
                    encoded.append((sk, ser))
        if not encoded:
            return 0
        norm_ttl = _normalize_ttl(ttl_seconds) or _DEFAULT_EMBED_TTL_SECONDS
        self._lru_set_many(encoded, ttl_seconds=norm_ttl)
        if not self._remote_ready() or self._client is None:
            return 0
        if self._should_shed_remote_write(len(encoded)):
            return 0
        written = 0
        for start in range(0, len(encoded), _PIPELINE_BATCH_SIZE):
            batch = encoded[start : start + _PIPELINE_BATCH_SIZE]
            try:
                pipe = self._client.pipeline(transaction=False)
                for sk, serialized in batch:
                    pipe.set(sk, serialized, ex=norm_ttl)
                pipe.execute()
                self._down_until = 0.0
                written += len(batch)
            except Exception:
                self._down_until = self._clock() + self._failure_cooldown
                return written
        return written

    def close(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            try:
                client.close()
            except Exception:
                pass
            try:
                client.connection_pool.disconnect()
            except Exception:
                pass
