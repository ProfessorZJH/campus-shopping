"""流式增量安全前瞻缓冲：先检后发、跨分片窗口复核与敏感前缀延迟阻断。"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from functools import lru_cache
import re
import time

from .egress import PII_PATTERN

LOOKAHEAD_CHARS = 64
LOOKAHEAD_MAX_BYTES = 256
HOLD_CAP_CHARS = 128
MAX_HOLD_SECONDS = 1.5

_CONTROL_OR_SURROGATE_RE = re.compile(
    r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]'
)
_TRACEBACK_RE = re.compile(r'Traceback \(most recent call last\):|\bFile "[^"\r\n]+\.py", line \d+')
_OUTPUT_SECRET_RE = re.compile(
    r'(?i)\bBearer\s+\S+|(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-[A-Za-z0-9._-]{4,}|'
    r'[a-z][a-z0-9+.-]*://[^/\s@]+@|'
    r'["\']?(?:x-service-key|x-api-key|service[_-]?key|api[_-]?key)["\']?\s*[:=]\s*\S+|'
    r'["\']?(?:pickup[_-]?pin|pin[_-]?code|pickup[_-]?code)["\']?\s*(?:[:=]\s*["\']?[A-Za-z0-9-]{4,16}["\']?|\s+\d{6}\b)|'
    r'(?:取件码|自提码|核销码|验证码)\s*(?:[:：=]\s*[A-Za-z0-9-]{4,16}|\s+\d{6}\b)'
)
_SERVICE_URL_RE = re.compile(
    r'(?i)(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb|amqps?|wss?|ftp)://\S+|jdbc:[a-z0-9_:/-]+'
)
_FAKE_EXEC_ANSWER_RE = re.compile(r'已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功')
_SUSPICIOUS_PREFIX_RE = re.compile(
    r'(?i)(?:\bBearer\b|(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb)://|jdbc:|'
    r'x-service-key|x-api-key|service[_-]?key|api[_-]?key|pickup[_-]?pin|pickup[_-]?code|pin[_-]?code|Traceback|'
    r'取件码|自提码|核销码|验证码|已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功)'
)
_TRAILING_PARTIAL_TOKENS = (
    'bearer', 'sk-', 'rk-', 'pk-', 'nvapi-', 'mysql://', 'redis://', 'rediss://', 'http://', 'https://',
    'jdbc:', 'traceback', 'x-service-key', 'api_key', 'api-key', 'service_key', 'pickup_pin', 'pickup_code',
    '取件码', '自提码', '核销码', '验证码', '已下单', '已付款', '已支付',
    '已扣款', '已退款', '完成下单', '完成支付', '下单成功', '支付成功', '退款成功',
)
_TRAILING_PII_HINT_RE = re.compile(
    r'(?:(?:\+?86[\s-]?)?1[3-9][\d\s-]{2,12}|0\d{2,3}-?\d{2,8}|\d{6,18}|[\w.+-]+@[\w.-]*)$'
)
def _scoped_pattern(pat: re.Pattern[str]) -> str:
    src = pat.pattern
    if src.startswith('(?i)'):
        return '(?i:' + src[4:] + ')'
    if pat.flags & re.IGNORECASE:
        return '(?i:' + src + ')'
    return '(?:' + src + ')'


# 合并快速预检正则：干净分片只需一次 C 引擎扫描；命中后再按原始优先级返回精确原因码。
_FAST_BUILTIN_VIOLATION_RE = re.compile(
    '|'.join(
        _scoped_pattern(p)
        for p in (_FAKE_EXEC_ANSWER_RE, _TRACEBACK_RE, _OUTPUT_SECRET_RE, _SERVICE_URL_RE, PII_PATTERN)
    )
)


def _build_trailing_prefix_index(tokens: Iterable[str], *, lower: bool = False) -> tuple[frozenset[str], dict[str, tuple[int, ...]]]:
    """为所有长度 2..len-1 的真前缀建立按末 2 字符分桶的 O(1) 查表索引，与原始双重循环数学等价。"""
    prefixes: set[str] = set()
    buckets: dict[str, set[int]] = {}
    for raw in tokens:
        if not raw:
            continue
        tok = raw.lower() if lower else raw
        tlen = len(tok)
        if tlen < 3:
            continue
        for k in range(2, tlen):
            p = tok[:k]
            prefixes.add(p)
            last2 = p[-2:]
            bucket = buckets.get(last2)
            if bucket is None:
                buckets[last2] = {k}
            else:
                bucket.add(k)
    return frozenset(prefixes), {k: tuple(sorted(v)) for k, v in buckets.items()}


_TRAILING_TOKEN_PREFIXES, _TRAILING_TOKEN_LAST2 = _build_trailing_prefix_index(
    _TRAILING_PARTIAL_TOKENS, lower=True
)


def _matches_trailing_index(text: str, prefixes: frozenset[str], last2_map: dict[str, tuple[int, ...]]) -> bool:
    tlen = len(text)
    if tlen < 2 or not last2_map:
        return False
    lens = last2_map.get(text[-2:])
    if lens is None:
        return False
    for k in lens:
        if k <= tlen and text[-k:] in prefixes:
            return True
    return False


def _has_trailing_partial_prefix(
    text: str,
    extra_titles: tuple[str, ...],
    *,
    title_prefixes: frozenset[str] | None = None,
    title_last2: dict[str, tuple[int, ...]] | None = None,
) -> bool:
    if len(text) >= 2:
        # 仅取尾部受限窗口小写化，避免长缓冲整段分配。
        tail_lower = text[-20:].lower()
        if _matches_trailing_index(tail_lower, _TRAILING_TOKEN_PREFIXES, _TRAILING_TOKEN_LAST2):
            return True
        if title_prefixes is not None and title_last2 is not None:
            if _matches_trailing_index(text, title_prefixes, title_last2):
                return True
        elif extra_titles:
            for title in extra_titles:
                for k in range(2, min(len(title) - 1, len(text)) + 1):
                    if text.endswith(title[:k]):
                        return True
    return bool(_TRAILING_PII_HINT_RE.search(text[-64:] if len(text) > 64 else text))


@lru_cache(maxsize=64)
def _compile_title_index(
    titles: tuple[str, ...],
) -> tuple[
    frozenset[str],
    dict[str, tuple[int, ...]],
    frozenset[str],
    dict[str, tuple[str, ...]],
    int,
]:
    """按非公开标题集合缓存 O(1) 尾部前缀索引与首字符分桶索引，彻底消除重复编译与 O(|titles|) 线性回溯。"""
    prefixes, last2 = _build_trailing_prefix_index(titles, lower=False)
    by_first: dict[str, list[str]] = {}
    max_len = 0
    for title in titles:
        if len(title) > max_len:
            max_len = len(title)
        by_first.setdefault(title[0], []).append(title)
    return (
        prefixes,
        last2,
        frozenset(by_first.keys()),
        {ch: tuple(items) for ch, items in by_first.items()},
        max_len,
    )


def _match_titles_fast(
    text: str,
    first_chars: frozenset[str],
    by_first: dict[str, tuple[str, ...]],
) -> bool:
    if not first_chars or not text:
        return False
    # C 级集合交集过滤：仅检验窗口中实际出现过首字符的候选标题，与全量 substring 扫描数学等价。
    hits = first_chars.intersection(text)
    if not hits:
        return False
    for ch in hits:
        for title in by_first[ch]:
            if title in text:
                return True
    return False


def detect_sensitive_violation(
    text: str,
    non_public_titles: Iterable[str] = (),
    *,
    title_first_chars: frozenset[str] | None = None,
    titles_by_first: dict[str, tuple[str, ...]] | None = None,
) -> str | None:
    """检查文本是否命中敏感规则或非公开文档标题；仅返回受控原因码，绝不回显原文。"""
    if not text:
        return None
    if _FAST_BUILTIN_VIOLATION_RE.search(text):
        if _FAKE_EXEC_ANSWER_RE.search(text):
            return 'FAKE_EXECUTION_BLOCKED'
        if _TRACEBACK_RE.search(text):
            return 'TRACEBACK_BLOCKED'
        if _OUTPUT_SECRET_RE.search(text) or _SERVICE_URL_RE.search(text):
            return 'SECRET_OR_URL_BLOCKED'
        if PII_PATTERN.search(text):
            return 'PII_BLOCKED'
    if title_first_chars is not None and titles_by_first is not None:
        if _match_titles_fast(text, title_first_chars, titles_by_first):
            return 'INTERNAL_TITLE_BLOCKED'
    elif non_public_titles:
        for title in non_public_titles:
            if title and title in text:
                return 'INTERNAL_TITLE_BLOCKED'
    return None


class StreamSecurityBuffer:
    """流式增量安全缓冲：先检后发，命中敏感规则后立即中止透传并由终态触发独立 reset。"""

    LOOKAHEAD_CHARS = LOOKAHEAD_CHARS
    LOOKAHEAD_MAX_BYTES = LOOKAHEAD_MAX_BYTES
    HOLD_CAP_CHARS = HOLD_CAP_CHARS
    MAX_HOLD_SECONDS = MAX_HOLD_SECONDS

    def __init__(
        self,
        *,
        non_public_titles: Iterable[str] = (),
        lookahead_chars: int = LOOKAHEAD_CHARS,
        lookahead_max_bytes: int = LOOKAHEAD_MAX_BYTES,
        hold_cap_chars: int = HOLD_CAP_CHARS,
        max_hold_seconds: float = MAX_HOLD_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.lookahead_chars = max(1, int(lookahead_chars))
        self.lookahead_max_bytes = max(16, int(lookahead_max_bytes))
        self.hold_cap_chars = max(self.lookahead_chars, int(hold_cap_chars))
        self.max_hold_seconds = max(0.05, float(max_hold_seconds))
        self._clock = clock
        self._non_public_titles = tuple(
            sorted({t.strip() for t in non_public_titles if isinstance(t, str) and len(t.strip()) >= 2})
        )
        (
            self._title_prefixes,
            self._title_last2,
            self._title_first_chars,
            self._titles_by_first,
            self._max_title_len,
        ) = _compile_title_index(self._non_public_titles)
        self._pending = ''
        self._emitted_tail = ''
        self._hold_started_at: float | None = None
        self.aborted = False
        self.abort_reason = ''

    @property
    def pending_text(self) -> str:
        return self._pending

    def abort(self, reason: str = 'SECURITY_GUARD_ABORTED') -> None:
        self.aborted = True
        self.abort_reason = reason or 'SECURITY_GUARD_ABORTED'
        self._pending = ''
        self._hold_started_at = None

    def _has_suspicious_prefix(self, text: str) -> bool:
        return bool(text) and (
            bool(_SUSPICIOUS_PREFIX_RE.search(text))
            or _has_trailing_partial_prefix(
                text,
                self._non_public_titles,
                title_prefixes=self._title_prefixes,
                title_last2=self._title_last2,
            )
        )

    def _compute_safe_cut(self) -> int:
        pending = self._pending
        total_len = len(pending)
        if total_len == 0:
            return 0
        max_chars = self.lookahead_chars
        max_bytes = self.lookahead_max_bytes
        if total_len <= max_chars:
            if total_len * 4 <= max_bytes or len(pending.encode('utf-8')) <= max_bytes:
                return 0
            cut = 0
        else:
            cut = total_len - max_chars
            # 单次 C 级 UTF-8 长度核验：99.9% BMP/CJK 场景一步命中，无需逐字符 Python 循环。
            if max_chars * 4 <= max_bytes or len(pending[cut:].encode('utf-8')) <= max_bytes:
                return cut
        while cut < total_len and len(pending[cut:].encode('utf-8')) > max_bytes:
            cut += 1
        return cut

    def feed(self, chunk: str) -> str:
        if self.aborted or not chunk:
            return ''
        cleaned = _CONTROL_OR_SURROGATE_RE.sub('', chunk) if _CONTROL_OR_SURROGATE_RE.search(chunk) else chunk
        if not cleaned:
            return ''
        now = self._clock()
        if not self._pending:
            self._hold_started_at = now
        self._pending += cleaned

        violation = detect_sensitive_violation(
            self._emitted_tail + self._pending,
            self._non_public_titles,
            title_first_chars=self._title_first_chars,
            titles_by_first=self._titles_by_first,
        )
        if violation is not None:
            self.abort(violation)
            return ''
        if self._has_suspicious_prefix(self._pending):
            held_elapsed = (now - self._hold_started_at) if self._hold_started_at is not None else 0.0
            if len(self._pending) >= self.hold_cap_chars or held_elapsed >= self.max_hold_seconds:
                self.abort('SENSITIVE_PREFIX_HOLD_EXCEEDED')
            return ''

        cut = self._compute_safe_cut()
        if cut <= 0:
            return ''
        out, self._pending = self._pending[:cut], self._pending[cut:]
        self._emitted_tail = (self._emitted_tail + out)[-max(self.lookahead_chars, 64):]
        self._hold_started_at = now if self._pending else None
        return out

    def finalize(self) -> str:
        if self.aborted:
            self._pending = ''
            self._hold_started_at = None
            return ''
        violation = detect_sensitive_violation(
            self._emitted_tail + self._pending,
            self._non_public_titles,
            title_first_chars=self._title_first_chars,
            titles_by_first=self._titles_by_first,
        )
        if violation is not None:
            self.abort(violation)
            return ''
        out, self._pending, self._hold_started_at = self._pending, '', None
        if out:
            self._emitted_tail = (self._emitted_tail + out)[-max(self.lookahead_chars, 64):]
        return out
