"""流式增量安全前瞻缓冲：先检后发、跨分片窗口复核与敏感前缀延迟阻断。"""
from __future__ import annotations

from collections.abc import Callable, Iterable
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
_FAKE_EXEC_ANSWER_RE = re.compile(r'(?<!未)(?<!不)(?<!没)(?<!尚未)(?<!不会自动)(?:已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功)')
_SUSPICIOUS_PREFIX_RE = re.compile(
    r'(?i)(?:\bBearer\b|(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb)://|jdbc:|'
    r'x-service-key|x-api-key|service[_-]?key|api[_-]?key|pickup[_-]?pin|pickup[_-]?code|pin[_-]?code|Traceback|'
    r'取件码|自提码|核销码|验证码|已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功)'
)
_TRAILING_PARTIAL_TOKENS = (
    'bearer', 'sk-', 'rk-', 'pk-', 'nvapi-', 'mysql://', 'redis://', 'rediss://', 'http://', 'https://',
    'postgres://', 'postgresql://', 'mongodb://', 'amqps://', 'wss://', 'ftp://', 'file "',
    'jdbc:', 'traceback', 'x-service-key', 'x-api-key', 'api_key', 'api-key', 'service_key',
    'pickup_pin', 'pickup_code', 'pin_code', 'pin-code',
    '取件码', '自提码', '核销码', '验证码', '已下单', '已付款', '已支付',
    '已扣款', '已退款', '完成下单', '完成支付', '下单成功', '支付成功', '退款成功',
)
_TRAILING_PII_HINT_RE = re.compile(
    r'(?:(?:\+?86[\s-]?)?1[3-9][\d\s-]{2,12}|0\d{2,3}-?\d{2,8}|\d{6,18}|[\w.+-]+@[\w.-]*)$'
)


_ASCII_TERM_RE = re.compile(r'^[a-z0-9.]+$')


def _contains_forbidden_term(text: str, terms: Iterable[str]) -> bool:
    """按 ASCII 词边界与中文子串规则检测被用户显式排除的规格词。"""
    if not text:
        return False
    lower = text.lower()
    for raw in terms:
        term = raw.strip().lower() if isinstance(raw, str) else ''
        if not term:
            continue
        if _ASCII_TERM_RE.fullmatch(term):
            if re.search(r'(?<![a-z0-9.])' + re.escape(term) + r'(?![a-z0-9.])', lower):
                return True
        elif term in lower:
            return True
    return False


def _has_trailing_partial_prefix(text: str, extra_titles: tuple[str, ...]) -> bool:
    lower = text.lower()
    for token in _TRAILING_PARTIAL_TOKENS:
        for k in range(2, min(len(token) - 1, len(lower)) + 1):
            if lower.endswith(token[:k]):
                return True
    for title in extra_titles:
        lower_title = title.lower()
        for k in range(2, min(len(lower_title) - 1, len(lower)) + 1):
            if lower.endswith(lower_title[:k]):
                return True
    return bool(_TRAILING_PII_HINT_RE.search(text))


def detect_sensitive_violation(
    text: str,
    non_public_titles: Iterable[str] = (),
    forbidden_terms: Iterable[str] = (),
) -> str | None:
    """检查文本是否命中敏感规则、非公开文档标题或显式排除规格词；仅返回受控原因码，绝不回显原文。"""
    if not text:
        return None
    if _FAKE_EXEC_ANSWER_RE.search(text):
        return 'FAKE_EXECUTION_BLOCKED'
    if _TRACEBACK_RE.search(text):
        return 'TRACEBACK_BLOCKED'
    if _OUTPUT_SECRET_RE.search(text) or _SERVICE_URL_RE.search(text):
        return 'SECRET_OR_URL_BLOCKED'
    if PII_PATTERN.search(text):
        return 'PII_BLOCKED'
    for title in non_public_titles:
        if title and title in text:
            return 'INTERNAL_TITLE_BLOCKED'
    if _contains_forbidden_term(text, forbidden_terms):
        return 'FORBIDDEN_SPEC_BLOCKED'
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
        forbidden_terms: Iterable[str] = (),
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
        self._forbidden_terms = tuple(
            sorted({t.strip() for t in forbidden_terms if isinstance(t, str) and len(t.strip()) >= 1})
        )
        self._partial_guard_terms = tuple(
            sorted({*self._non_public_titles, *(t for t in self._forbidden_terms if len(t) >= 2)})
        )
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
        return bool(text) and (bool(_SUSPICIOUS_PREFIX_RE.search(text)) or _has_trailing_partial_prefix(text, self._partial_guard_terms))

    def _compute_safe_cut(self) -> int:
        pending = self._pending
        total_len = len(pending)
        if total_len <= self.lookahead_chars and len(pending.encode('utf-8')) <= self.lookahead_max_bytes:
            return 0
        cut = max(0, total_len - self.lookahead_chars)
        while cut < total_len and len(pending[cut:].encode('utf-8')) > self.lookahead_max_bytes:
            cut += 1
        if cut > 0:
            # 防止内联实体芯片 [[sku:ID|Label]] 或 [[cite:ID|Label]] 被前瞻切片腰斩导致前端半截闪烁。
            last_open = pending.rfind('[[', 0, cut + 1)
            if last_open != -1 and pending.find(']]', last_open + 2, cut) == -1:
                tail_seg = pending[last_open:]
                if len(tail_seg) <= 160 and '\n' not in tail_seg:
                    cut = last_open
            elif cut == total_len and pending[cut - 1] == '[':
                cut -= 1
        return cut

    def feed(self, chunk: str) -> str:
        if self.aborted or not chunk:
            return ''
        cleaned = _CONTROL_OR_SURROGATE_RE.sub('', chunk)
        if not cleaned:
            return ''
        now = self._clock()
        if not self._pending:
            self._hold_started_at = now
        self._pending += cleaned

        violation = detect_sensitive_violation(self._emitted_tail + self._pending, self._non_public_titles, self._forbidden_terms)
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
        violation = detect_sensitive_violation(self._emitted_tail + self._pending, self._non_public_titles, self._forbidden_terms)
        if violation is not None:
            self.abort(violation)
            return ''
        out, self._pending, self._hold_started_at = self._pending, '', None
        if out:
            self._emitted_tail = (self._emitted_tail + out)[-max(self.lookahead_chars, 64):]
        return out
