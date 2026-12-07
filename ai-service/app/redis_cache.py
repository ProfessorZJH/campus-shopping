"""基于官方 redis-py 的缓存客户端，内置有界线程安全 LRU 内存降级。

安全约束：
1. 仅面向可驱逐缓存层（redis-cache，如 Embedding 缓存），任何连接或协议异常必须 fail-open，禁止承接锁或门控原语。
2. 强制命名空间隔离、有界载荷与 TTL 上限、严格 JSON 校验及损坏条目自愈。
3. 绝不在日志、repr 或异常消息中暴露 Redis 密码、用户名或原始凭据 URL。
"""
from __future__ import annotations

from collections import OrderedDict
import json
import math
import re
import threading
import time
from typing import Any
from urllib.parse import unquote, urlsplit

import redis

_MAX_KEY_LENGTH = 512
_MAX_VALUE_BYTES = 2 * 1024 * 1024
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


class RedisCache:
    """官方 redis-py 薄适配客户端；连接异常时自动 fail-open 并回退至有界内存 LRU。"""

    def __init__(self, url: str = "", password: str = "", namespace: str = "cs:dev", *, timeout: float = 0.25, max_items: int = 512):
        self.namespace = _normalize_namespace(namespace)
        self._namespace_prefix = f"{self.namespace}:"
        self.timeout = _normalize_timeout(timeout)
        self.max_items = _normalize_max_items(max_items)
        self.enabled, self.host, self.port, self.username, self._password, self.db, self.use_tls = False, "", 6379, "", "", 0, False
        self._client: redis.Redis | None = None
        self._down_until = 0.0
        self._failure_cooldown = 5.0
        self._lru_lock = threading.Lock()
        self._lru: OrderedDict[str, tuple[float | None, str]] = OrderedDict()
        self._configure(url, password)

    def __repr__(self) -> str:
        return (
            f"RedisCache(enabled={self.enabled}, host={self.host!r}, port={self.port}, "
            f"db={self.db}, tls={self.use_tls}, namespace={self.namespace!r}, max_items={self.max_items})"
        )

    __str__ = __repr__

    def _configure(self, url: str, password: str) -> None:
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
        self.username = unquote(parsed.username) if parsed.username else ""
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
        return bool(self.enabled and self._client is not None and (time.monotonic() if now is None else now) >= self._down_until)

    def _lru_set_many(self, pairs: list[tuple[str, str]], ttl_seconds: int | None) -> None:
        if not pairs:
            return
        dedup_tail = {sk: ser for sk, ser in pairs[-self.max_items:]}
        norm_ttl = _normalize_ttl(ttl_seconds)
        expires_at = (time.monotonic() + norm_ttl) if norm_ttl is not None else None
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
            self._down_until = 0.0 if ok else (time.monotonic() + self._failure_cooldown)
            return ok
        except Exception:
            self._down_until = time.monotonic() + self._failure_cooldown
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
        now, raw_hits, misses = time.monotonic(), [], []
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
                self._down_until = time.monotonic() + self._failure_cooldown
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
                self._down_until = time.monotonic() + self._failure_cooldown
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
