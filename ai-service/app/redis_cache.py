"""零外部依赖的 RESP2 Redis 缓存客户端，内置有界线程安全 LRU 内存降级。

安全约束：
1. 只做只读/缓存加速与显式 Lua 门控原语，缓存读写任何连接或协议故障必须 fail-open。
2. 强制命名空间隔离、有界 RESP2 协议解码、TTL 上限防溢出与损坏 JSON/UTF-8 自愈。
3. 绝不在日志、repr 或异常消息/上下文链中暴露 Redis 密码、URL 凭据或载荷内容。
"""
from __future__ import annotations

from collections import OrderedDict
import json
import math
import re
import socket
import ssl
import threading
import time
from typing import Any
from urllib.parse import unquote, urlsplit


_MAX_RESP_LINE_BYTES = 64 * 1024
_MAX_RESP_BULK_BYTES = 8 * 1024 * 1024
_MAX_RESP_ARRAY_LEN = 4096
_MAX_RESP_DEPTH = 8
_MAX_KEY_LENGTH = 512
_MAX_VALUE_BYTES = 2 * 1024 * 1024
_MAX_TTL_SECONDS = 31_536_000
_DEFAULT_LRU_FILL_TTL_SECONDS = 3600
_PIPELINE_BATCH_SIZE = 256
_MAX_ITEMS_LIMIT = 100_000
_MIN_TIMEOUT_SECONDS = 0.05
_MAX_TIMEOUT_SECONDS = 30.0
_MAX_NAMESPACE_LEN = 64
_MAX_SCRIPT_ARGS = 64
_MAX_SCRIPT_KEYS = 32

_CONTROL_OR_SURROGATE_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_NAMESPACE_STRIP_RE = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff\s]+")


class _RespError(Exception):
    """RESP2 服务端返回错误响应（已脱敏，不含服务端原始文案）。"""


def _reject_json_constant(token: str) -> Any:
    raise ValueError("non-finite json constant")


def _normalize_namespace(namespace: Any) -> str:
    raw = str(namespace) if isinstance(namespace, str) else ""
    cleaned = _NAMESPACE_STRIP_RE.sub("", raw)[:_MAX_NAMESPACE_LEN]
    return cleaned or "cs:dev"


def _normalize_timeout(timeout: Any) -> float:
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
        return 0.25
    val = float(timeout)
    if not math.isfinite(val):
        return 0.25
    return min(_MAX_TIMEOUT_SECONDS, max(_MIN_TIMEOUT_SECONDS, val))


def _normalize_max_items(max_items: Any) -> int:
    if isinstance(max_items, bool) or not isinstance(max_items, (int, float)):
        return 512
    val = float(max_items)
    if not math.isfinite(val):
        return 512
    return min(_MAX_ITEMS_LIMIT, max(1, int(val)))


def _normalize_ttl(ttl_seconds: Any) -> int | None:
    """将 TTL 规整为 [1, _MAX_TTL_SECONDS] 的安全正整数秒；非正数或无效值返回 None。"""
    if ttl_seconds is None or isinstance(ttl_seconds, bool):
        return None
    if not isinstance(ttl_seconds, (int, float)):
        return None
    val = float(ttl_seconds)
    if math.isnan(val) or val <= 0.0:
        return None
    if math.isinf(val) or val >= _MAX_TTL_SECONDS:
        return _MAX_TTL_SECONDS
    return max(1, int(val))


def _dumps_json_safe(val: Any) -> str | None:
    try:
        serialized = json.dumps(
            val,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        encoded = serialized.encode("utf-8")
    except Exception:
        return None
    if len(encoded) > _MAX_VALUE_BYTES:
        return None
    return serialized


def _loads_json_safe(raw: Any) -> tuple[bool, Any, str]:
    """安全解码 UTF-8 并解析严格 JSON（拒绝 NaN/Infinity 及非 UTF-8 字节）。"""
    try:
        if isinstance(raw, (bytes, bytearray)):
            if len(raw) > _MAX_VALUE_BYTES:
                return False, None, ""
            text = raw.decode("utf-8")
        elif isinstance(raw, str):
            text = raw
            if len(text.encode("utf-8")) > _MAX_VALUE_BYTES:
                return False, None, ""
        else:
            return False, None, ""
        value = json.loads(text, parse_constant=_reject_json_constant)
        return True, value, text
    except Exception:
        return False, None, ""


def _encode_command(*parts: str | bytes) -> bytes:
    chunks = [f"*{len(parts)}\r\n".encode("ascii")]
    for part in parts:
        if isinstance(part, bytes):
            raw = part
        else:
            try:
                raw = str(part).encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError("RESP2 invalid utf-8 argument") from None
        chunks.append(f"${len(raw)}\r\n".encode("ascii"))
        chunks.append(raw)
        chunks.append(b"\r\n")
    return b"".join(chunks)


def _read_line(reader) -> bytes:
    line = reader.readline(_MAX_RESP_LINE_BYTES + 1)
    if not line or len(line) > _MAX_RESP_LINE_BYTES or not line.endswith(b"\r\n"):
        raise ConnectionError("RESP2 protocol line error")
    return line[:-2]


def _read_exact(reader, size: int) -> bytes:
    if size < 0 or size > _MAX_RESP_BULK_BYTES:
        raise ConnectionError("RESP2 bulk size out of bounds")
    buf = bytearray()
    while len(buf) < size:
        piece = reader.read(size - len(buf))
        if not piece:
            raise ConnectionError("RESP2 unexpected EOF")
        buf.extend(piece)
    return bytes(buf)


def _parse_resp_int(raw_line: bytes) -> int:
    try:
        return int(raw_line)
    except ValueError:
        raise ConnectionError("RESP2 malformed integer") from None


def _read_reply(reader, *, depth: int = 0):
    if depth > _MAX_RESP_DEPTH:
        raise ConnectionError("RESP2 reply depth exceeded")
    prefix = reader.read(1)
    if not prefix:
        raise ConnectionError("RESP2 EOF")
    if prefix == b"+":
        return _read_line(reader).decode("utf-8", errors="replace")
    if prefix == b"-":
        # 丢弃服务端错误正文，避免在日志或异常中回显凭据或业务数据。
        _read_line(reader)
        raise _RespError("RESP2 server error")
    if prefix == b":":
        return _parse_resp_int(_read_line(reader))
    if prefix == b"$":
        length = _parse_resp_int(_read_line(reader))
        if length < 0:
            return None
        payload = _read_exact(reader, length)
        if _read_exact(reader, 2) != b"\r\n":
            raise ConnectionError("RESP2 malformed bulk string")
        return payload
    if prefix == b"*":
        count = _parse_resp_int(_read_line(reader))
        if count < 0:
            return None
        if count > _MAX_RESP_ARRAY_LEN:
            raise ConnectionError("RESP2 array size out of bounds")
        return [_read_reply(reader, depth=depth + 1) for _ in range(count)]
    raise ConnectionError("RESP2 unknown reply prefix")


class RedisCache:
    """最小 stdlib socket RESP2 客户端；连接异常时自动 fail-open 并回退至有界内存 LRU。"""

    def __init__(
        self,
        url: str = "",
        password: str = "",
        namespace: str = "cs:dev",
        *,
        timeout: float = 0.25,
        max_items: int = 512,
    ):
        self.namespace = _normalize_namespace(namespace)
        self._namespace_prefix = f"{self.namespace}:"
        self.timeout = _normalize_timeout(timeout)
        self.max_items = _normalize_max_items(max_items)
        self.enabled = False
        self.host = ""
        self.port = 6379
        self.username = ""
        self._password = ""
        self.db = 0
        self.use_tls = False

        self._io_lock = threading.Lock()
        self._sock: socket.socket | None = None
        self._reader = None
        self._down_until: float = 0.0
        self._failure_cooldown: float = 5.0

        self._lru_lock = threading.Lock()
        self._lru: OrderedDict[str, tuple[float | None, str]] = OrderedDict()

        self._configure(url, password)

    def __repr__(self) -> str:
        # 绝不输出 username / _password / 原始 URL，防止日志或调试泄露凭据。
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
        normalized = raw_url if "://" in raw_url else "redis://" + raw_url
        try:
            parsed = urlsplit(normalized)
            if parsed.scheme not in ("redis", "rediss") or not parsed.hostname:
                return
            if any(ch.isspace() for ch in parsed.hostname):
                return
            port = 6379 if parsed.port is None else parsed.port
            if not 1 <= port <= 65535:
                return
            db = 0
            path = parsed.path.lstrip("/")
            if path:
                if not path.isdigit():
                    return
                db = int(path)
                if db > 1024:
                    return
        except ValueError:
            return

        self.host = parsed.hostname
        self.port = port
        self.use_tls = parsed.scheme == "rediss"
        self.username = unquote(parsed.username) if parsed.username else ""
        url_password = unquote(parsed.password) if parsed.password else ""
        explicit_password = password if isinstance(password, str) else ""
        self._password = explicit_password if explicit_password else url_password
        self.db = db
        self.enabled = True

    def _scoped_key(self, key: Any) -> str | None:
        """强制校验键合法性并施加严格命名空间前缀，杜绝跨命名空间串读/串写。"""
        if not isinstance(key, str):
            return None
        if not key or not key.strip() or len(key) > _MAX_KEY_LENGTH:
            return None
        if _CONTROL_OR_SURROGATE_RE.search(key):
            return None
        if key.startswith(self._namespace_prefix):
            suffix = key[len(self._namespace_prefix):]
            return key if suffix and suffix.strip() else None
        scoped = self._namespace_prefix + key
        return scoped if len(scoped) <= _MAX_KEY_LENGTH + _MAX_NAMESPACE_LEN + 1 else None

    def _close_socket_unlocked(self) -> None:
        reader, sock = self._reader, self._sock
        self._reader = None
        self._sock = None
        if reader is not None:
            try:
                reader.close()
            except Exception:
                pass
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass

    def _connect_unlocked(self) -> None:
        self._close_socket_unlocked()
        sock: socket.socket | None = None
        try:
            sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
            sock.settimeout(self.timeout)
            if self.use_tls:
                ctx = ssl.create_default_context()
                sock = ctx.wrap_socket(sock, server_hostname=self.host)
                sock.settimeout(self.timeout)
            reader = sock.makefile("rb")
        except Exception:
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass
            raise ConnectionError("Redis connection failed") from None

        self._sock = sock
        self._reader = reader
        try:
            if self._password:
                if self.username:
                    sock.sendall(_encode_command("AUTH", self.username, self._password))
                else:
                    sock.sendall(_encode_command("AUTH", self._password))
                _read_reply(reader)
        except Exception:
            self._close_socket_unlocked()
            raise ConnectionError("Redis auth failed") from None

        try:
            if self.db > 0:
                sock.sendall(_encode_command("SELECT", str(self.db)))
                _read_reply(reader)
        except Exception:
            self._close_socket_unlocked()
            raise ConnectionError("Redis select failed") from None

    def _execute(self, *parts: str | bytes):
        if not self.enabled:
            raise ConnectionError("Redis cache disabled")
        wire = _encode_command(*parts)
        with self._io_lock:
            for attempt in range(2):
                reused = self._sock is not None and self._reader is not None
                try:
                    if not reused:
                        self._connect_unlocked()
                    assert self._sock is not None and self._reader is not None
                    self._sock.sendall(wire)
                    return _read_reply(self._reader)
                except _RespError:
                    raise ConnectionError("Redis command rejected") from None
                except ConnectionError as err:
                    self._close_socket_unlocked()
                    if reused and attempt == 0:
                        continue
                    msg = str(err) if (type(err) is ConnectionError and str(err).startswith(("Redis ", "RESP2 "))) else "Redis transport failed"
                    raise ConnectionError(msg) from None
                except Exception:
                    self._close_socket_unlocked()
                    if reused and attempt == 0:
                        continue
                    raise ConnectionError("Redis transport failed") from None

    def _execute_pipeline(self, commands: list[tuple[str | bytes, ...]]) -> list[Any]:
        if not self.enabled:
            raise ConnectionError("Redis cache disabled")
        if not commands:
            return []
        wire = b"".join(_encode_command(*cmd) for cmd in commands)
        with self._io_lock:
            for attempt in range(2):
                reused = self._sock is not None and self._reader is not None
                try:
                    if not reused:
                        self._connect_unlocked()
                    assert self._sock is not None and self._reader is not None
                    self._sock.sendall(wire)
                    return [_read_reply(self._reader) for _ in commands]
                except _RespError:
                    self._close_socket_unlocked()
                    raise ConnectionError("Redis pipeline command rejected") from None
                except ConnectionError as err:
                    self._close_socket_unlocked()
                    if reused and attempt == 0:
                        continue
                    msg = str(err) if (type(err) is ConnectionError and str(err).startswith(("Redis ", "RESP2 "))) else "Redis pipeline transport failed"
                    raise ConnectionError(msg) from None
                except Exception:
                    self._close_socket_unlocked()
                    if reused and attempt == 0:
                        continue
                    raise ConnectionError("Redis pipeline transport failed") from None

    def _lru_get(self, scoped_key: str) -> Any | None:
        now = time.monotonic()
        with self._lru_lock:
            entry = self._lru.get(scoped_key)
            if entry is None:
                return None
            expires_at, serialized = entry
            if expires_at is not None and now >= expires_at:
                self._lru.pop(scoped_key, None)
                return None
            self._lru.move_to_end(scoped_key)
        ok, value, _ = _loads_json_safe(serialized)
        if not ok:
            with self._lru_lock:
                self._lru.pop(scoped_key, None)
            return None
        return value

    def _lru_set(self, scoped_key: str, serialized: str, ttl_seconds: int | None) -> None:
        norm_ttl = _normalize_ttl(ttl_seconds)
        expires_at = (time.monotonic() + norm_ttl) if norm_ttl is not None else None
        with self._lru_lock:
            self._lru[scoped_key] = (expires_at, serialized)
            self._lru.move_to_end(scoped_key)
            while len(self._lru) > self.max_items:
                self._lru.popitem(last=False)

    def _lru_set_many(self, pairs: list[tuple[str, str]], ttl_seconds: int | None) -> None:
        if not pairs:
            return
        # 仅保留尾部至多 max_items 个唯一键，杜绝大批量写入造成本地 LRU 瞬时超界。
        dedup_tail: dict[str, str] = {}
        for scoped_key, serialized in pairs[-self.max_items:]:
            dedup_tail[scoped_key] = serialized
        norm_ttl = _normalize_ttl(ttl_seconds)
        expires_at = (time.monotonic() + norm_ttl) if norm_ttl is not None else None
        with self._lru_lock:
            for scoped_key, serialized in dedup_tail.items():
                self._lru[scoped_key] = (expires_at, serialized)
                self._lru.move_to_end(scoped_key)
                while len(self._lru) > self.max_items:
                    self._lru.popitem(last=False)

    def _evict_corrupt_keys(self, scoped_keys: list[str]) -> None:
        """自愈损坏缓存项：清除本地 LRU 并尽力删除远端脏键，不影响 Redis 健康状态。"""
        if not scoped_keys:
            return
        unique_scoped = list(dict.fromkeys(scoped_keys))
        with self._lru_lock:
            for sk in unique_scoped:
                self._lru.pop(sk, None)
        if not self.enabled or time.monotonic() < self._down_until:
            return
        for start in range(0, len(unique_scoped), _PIPELINE_BATCH_SIZE):
            chunk = unique_scoped[start:start + _PIPELINE_BATCH_SIZE]
            try:
                self._execute("DEL", *chunk)
            except Exception:
                # 某些最小测试替身可能未实现 DEL；自愈删除失败不得触发健康冷却或抛错。
                break

    def ping(self) -> bool:
        if not self.enabled:
            return False
        try:
            reply = self._execute("PING")
            ok = reply in ("PONG", b"PONG")
            self._down_until = 0.0 if ok else (time.monotonic() + self._failure_cooldown)
            return ok
        except Exception:
            self._down_until = time.monotonic() + self._failure_cooldown
            return False

    def get_json(self, key: str) -> Any | None:
        scoped_key = self._scoped_key(key)
        if scoped_key is None:
            return None
        cached = self._lru_get(scoped_key)
        if cached is not None:
            return cached
        if not self.enabled or time.monotonic() < self._down_until:
            return None
        try:
            raw = self._execute("GET", scoped_key)
            self._down_until = 0.0
        except Exception:
            self._down_until = time.monotonic() + self._failure_cooldown
            return None
        if raw is None:
            return None
        ok, value, text = _loads_json_safe(raw)
        if not ok:
            self._evict_corrupt_keys([scoped_key])
            return None
        self._lru_set(scoped_key, text, ttl_seconds=_DEFAULT_LRU_FILL_TTL_SECONDS)
        return value

    def get_json_many(self, keys: list[str]) -> dict[str, Any]:
        """批量读取：先单锁命中本地 LRU，剩余键分片走 RESP2 GET 管线并自愈损坏条目。"""
        if not keys:
            return {}
        key_pairs: list[tuple[str, str]] = []
        seen_caller: set[str] = set()
        for key in keys:
            if not isinstance(key, str) or key in seen_caller:
                continue
            scoped_key = self._scoped_key(key)
            if scoped_key is None:
                continue
            seen_caller.add(key)
            key_pairs.append((key, scoped_key))
        if not key_pairs:
            return {}

        now = time.monotonic()
        raw_hits: list[tuple[str, str, str]] = []
        misses: list[tuple[str, str]] = []
        with self._lru_lock:
            for caller_key, scoped_key in key_pairs:
                entry = self._lru.get(scoped_key)
                if entry is None:
                    misses.append((caller_key, scoped_key))
                    continue
                expires_at, serialized = entry
                if expires_at is not None and now >= expires_at:
                    self._lru.pop(scoped_key, None)
                    misses.append((caller_key, scoped_key))
                    continue
                self._lru.move_to_end(scoped_key)
                raw_hits.append((caller_key, scoped_key, serialized))

        results: dict[str, Any] = {}
        corrupt_local: list[str] = []
        for caller_key, scoped_key, serialized in raw_hits:
            ok, value, _ = _loads_json_safe(serialized)
            if ok:
                results[caller_key] = value
            else:
                corrupt_local.append(scoped_key)
                misses.append((caller_key, scoped_key))
        if corrupt_local:
            with self._lru_lock:
                for sk in corrupt_local:
                    self._lru.pop(sk, None)

        if not misses or not self.enabled or now < self._down_until:
            return results

        fetched_raw: list[tuple[str, str]] = []
        corrupt_remote: list[str] = []
        for start in range(0, len(misses), _PIPELINE_BATCH_SIZE):
            batch = misses[start:start + _PIPELINE_BATCH_SIZE]
            try:
                replies = self._execute_pipeline([("GET", sk) for _, sk in batch])
                self._down_until = 0.0
            except Exception:
                self._down_until = time.monotonic() + self._failure_cooldown
                break
            for (caller_key, scoped_key), raw in zip(batch, replies):
                if raw is None:
                    continue
                ok, value, text = _loads_json_safe(raw)
                if ok:
                    results[caller_key] = value
                    fetched_raw.append((scoped_key, text))
                else:
                    corrupt_remote.append(scoped_key)

        if corrupt_remote:
            self._evict_corrupt_keys(corrupt_remote)
        if fetched_raw:
            self._lru_set_many(fetched_raw, ttl_seconds=_DEFAULT_LRU_FILL_TTL_SECONDS)
        return results

    def set_json(self, key: str, val: Any, ttl_seconds: int = 86400) -> bool:
        scoped_key = self._scoped_key(key)
        if scoped_key is None:
            return False
        serialized = _dumps_json_safe(val)
        if serialized is None:
            return False
        norm_ttl = _normalize_ttl(ttl_seconds)
        self._lru_set(scoped_key, serialized, norm_ttl)
        if not self.enabled or time.monotonic() < self._down_until:
            return False
        try:
            if norm_ttl is not None:
                self._execute("SET", scoped_key, serialized, "EX", str(norm_ttl))
            else:
                self._execute("SET", scoped_key, serialized)
            self._down_until = 0.0
            return True
        except Exception:
            self._down_until = time.monotonic() + self._failure_cooldown
            return False

    def set_json_many(self, items: list[tuple[str, Any]], ttl_seconds: int = 86400) -> int:
        """批量写入本地有界 LRU 并分片走 RESP2 SET 管线写入远端 Redis。"""
        if not items:
            return 0
        encoded: list[tuple[str, str]] = []
        for entry in items:
            if not isinstance(entry, tuple) or len(entry) != 2:
                continue
            key, val = entry
            scoped_key = self._scoped_key(key)
            if scoped_key is None:
                continue
            serialized = _dumps_json_safe(val)
            if serialized is None:
                continue
            encoded.append((scoped_key, serialized))
        if not encoded:
            return 0
        norm_ttl = _normalize_ttl(ttl_seconds)
        self._lru_set_many(encoded, ttl_seconds=norm_ttl)
        if not self.enabled or time.monotonic() < self._down_until:
            return 0

        ttl_arg = str(norm_ttl) if norm_ttl is not None else None
        written = 0
        for start in range(0, len(encoded), _PIPELINE_BATCH_SIZE):
            batch = encoded[start:start + _PIPELINE_BATCH_SIZE]
            cmds = [
                ("SET", sk, serialized, "EX", ttl_arg) if ttl_arg is not None else ("SET", sk, serialized)
                for sk, serialized in batch
            ]
            try:
                self._execute_pipeline(cmds)
                self._down_until = 0.0
                written += len(batch)
            except Exception:
                self._down_until = time.monotonic() + self._failure_cooldown
                return 0 if written == 0 else written
        return written

    def eval_script(
        self,
        script: str,
        keys: list[str] | tuple[str, ...],
        args: list[str | int | float] | tuple[str | int | float, ...],
    ) -> Any:
        """执行原子 Redis Lua 脚本（供分布式并发门控等协调原语使用）；故障时抛出脱敏连接异常。"""
        if not isinstance(script, str) or not script.strip():
            raise ValueError("Redis script invalid")
        if not isinstance(keys, (list, tuple)) or not isinstance(args, (list, tuple)):
            raise ValueError("Redis script arguments invalid")
        if len(keys) > _MAX_SCRIPT_KEYS or len(args) > _MAX_SCRIPT_ARGS:
            raise ValueError("Redis script arguments out of bounds")
        scoped_keys: list[str] = []
        for k in keys:
            sk = self._scoped_key(k)
            if sk is None:
                raise ValueError("Redis script key invalid")
            scoped_keys.append(sk)
        safe_args: list[str] = []
        for arg in args:
            if isinstance(arg, bool):
                raise ValueError("Redis script arg invalid")
            if isinstance(arg, float) and not math.isfinite(arg):
                raise ValueError("Redis script arg non-finite")
            text = str(arg)
            try:
                text.encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError("Redis script arg invalid utf-8") from None
            safe_args.append(text)

        if not self.enabled or time.monotonic() < self._down_until:
            raise ConnectionError("Redis unavailable or in cooldown")
        try:
            reply = self._execute(
                "EVAL",
                script,
                str(len(scoped_keys)),
                *scoped_keys,
                *safe_args,
            )
            self._down_until = 0.0
            return reply
        except ConnectionError:
            self._down_until = time.monotonic() + self._failure_cooldown
            raise ConnectionError("Redis script failed") from None
        except Exception:
            self._down_until = time.monotonic() + self._failure_cooldown
            raise ConnectionError("Redis script failed") from None

    def close(self) -> None:
        with self._io_lock:
            self._close_socket_unlocked()
