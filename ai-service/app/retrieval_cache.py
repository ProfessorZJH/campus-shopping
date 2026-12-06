"""授权安全且带代际失效机制的检索结果缓存（LRU + TTL）。

安全不变量：
- 缓存键严格包含 (mutation_epoch, normalized_query, sha256(sorted_allowed_doc_ids),
  sha256(sorted_egress_doc_ids), top_k, strategy, vector_mode, model_tag)，
  绝不跨租户白名单、跨外发许可集合或跨文档变更代际复用缓存。
- 每次 KnowledgeStore.index() / delete() 均会递增 mutation_epoch 并立即清空旧代际缓存；
  在并发写期间完成旧快照计算的搜索结果因 epoch 不匹配会被拒绝写入缓存。
- 所有读写均返回深拷贝，避免调用方就地修改污染缓存引用字典。
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable, Iterable
import copy
import hashlib
import json
import threading
import time
from typing import Any

from .observability import record_retrieval_cache

RetrievalCacheKey = tuple[int, str, str, str, int, str, str, str]


def normalize_query(query: str) -> str:
    """规整检索词首尾与连续空白，不改动大小写与有效字符语义。"""
    return " ".join(query.strip().split())


def hash_doc_ids(doc_ids: Iterable[str] | None) -> str:
    """对排序去重后的文档编号集合生成无碰撞 SHA-256 摘要。"""
    canonical = json.dumps(
        sorted(set(doc_ids or ())),
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class RetrievalCache:
    """线程安全的有界 LRU + TTL 检索结果缓存，支持代际失效与指标上报。"""

    def __init__(
        self,
        *,
        max_entries: int = 512,
        ttl_seconds: float = 60.0,
        clock: Callable[[], float] | None = None,
    ) -> None:
        if max_entries < 1:
            raise ValueError("max_entries 必须大于等于 1")
        if ttl_seconds <= 0:
            raise ValueError("ttl_seconds 必须大于 0")
        self._max_entries = int(max_entries)
        self._ttl_seconds = float(ttl_seconds)
        self._clock = clock or time.monotonic
        self._lock = threading.Lock()
        self._mutation_epoch = 0
        self._entries: OrderedDict[
            RetrievalCacheKey, tuple[float, list[dict[str, Any]], str]
        ] = OrderedDict()
        self._hits = 0
        self._misses = 0

    @property
    def mutation_epoch(self) -> int:
        with self._lock:
            return self._mutation_epoch

    @property
    def max_entries(self) -> int:
        return self._max_entries

    @property
    def ttl_seconds(self) -> float:
        return self._ttl_seconds

    @staticmethod
    def make_key(
        *,
        mutation_epoch: int,
        query: str,
        allowed_doc_ids: Iterable[str],
        egress_doc_ids: Iterable[str] | None,
        top_k: int,
        strategy: str,
        vector_mode: str,
        model_tag: str,
    ) -> RetrievalCacheKey:
        return (
            int(mutation_epoch),
            normalize_query(query),
            hash_doc_ids(allowed_doc_ids),
            hash_doc_ids(egress_doc_ids),
            int(top_k),
            str(strategy),
            str(vector_mode),
            str(model_tag),
        )

    def get(self, key: RetrievalCacheKey) -> tuple[list[dict[str, Any]], str] | None:
        """按严格复合键读取缓存；命中返回深拷贝 (citations, mode)，未命中或过期返回 None。"""
        now = self._clock()
        found: tuple[list[dict[str, Any]], str] | None = None
        with self._lock:
            if key[0] == self._mutation_epoch:
                entry = self._entries.get(key)
                if entry is not None:
                    expires_at, citations, mode = entry
                    if now < expires_at:
                        self._entries.move_to_end(key)
                        self._hits += 1
                        found = (citations, mode)
                    else:
                        self._entries.pop(key, None)
                        self._misses += 1
                else:
                    self._misses += 1
            else:
                self._misses += 1

        if found is not None:
            record_retrieval_cache(hits=1)
            return copy.deepcopy(found[0]), found[1]
        record_retrieval_cache(misses=1)
        return None

    def put(
        self,
        key: RetrievalCacheKey,
        citations: list[dict[str, Any]],
        mode: str,
    ) -> bool:
        """写入深拷贝后的检索结果；若期间已发生文档变更导致 epoch 过期则拒绝写入。"""
        stored_citations = copy.deepcopy(citations)
        expires_at = self._clock() + self._ttl_seconds
        with self._lock:
            if key[0] != self._mutation_epoch:
                return False
            self._entries[key] = (expires_at, stored_citations, mode)
            self._entries.move_to_end(key)
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)
            return True

    def invalidate(self, doc_id: str | None = None) -> int:
        """递增变更代际并立即清空受影响的缓存条目，防止读取已更新/已删除文档的旧快照。"""
        del doc_id  # 变更代际位于复合键首位，清空全部旧代际条目并立即回收内存。
        with self._lock:
            self._mutation_epoch += 1
            self._entries.clear()
            return self._mutation_epoch

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {
                "size": len(self._entries),
                "maxEntries": self._max_entries,
                "mutationEpoch": self._mutation_epoch,
                "hits": self._hits,
                "misses": self._misses,
            }
