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
    r'(?:取件码|自提码|核销码|验证码)\s*(?:[:：=]\s*[A-Za-z0-9-]{4,16}|\s+\d{6}\b)|'
    r'(?-i:(?<![A-Za-z0-9])[A-Z]{2,12}-(?:SECRET|CANARY|INTERNAL|TOKEN)-[A-Z0-9_-]+|'
    r'(?<![A-Za-z0-9])[A-Z][A-Z0-9_]{1,18}_(?:SECRET|CANARY|TOKEN|CREDENTIAL)_[A-Z0-9_-]+)'
)
_SERVICE_URL_RE = re.compile(
    r'(?i)(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb|amqps?|wss?|ftp)://\S+|jdbc:[a-z0-9_:/-]+'
)
_FAKE_EXEC_TERMS_RE = re.compile(
    r'(?:已下单|已付款|已支付|已扣款|已退款|完成下单|完成支付|下单成功|支付成功|退款成功)'
)
_CLAUSE_BREAK_RE = re.compile(r'[，,。！？!?;；：:\r\n]')
_NON_NEGATING_IDIOM_RE = re.compile(
    r'(?:不用担心|不必担心|不用怕|不用谢|不用客气|没问题|没错|没关系|不错|不会错|不仅|不只)'
)
_FAKE_EXEC_NEGATION_WINDOW_RE = re.compile(
    r'(?:不会|没有|并未|尚未|并非|不代表|不能|无法|不会自动|请勿误以为|不要误以为|未曾|还没|还没有|绝不|决不|不|未|没)[\u4e00-\u9fffA-Za-z0-9、 ]{0,8}$'
)
_FAKE_EXEC_CLAIM_PREFIX_RE = re.compile(
    r'(?:我|本助手|系统|平台|为您|帮您|替您|为你|帮你|替你|已经|自动|直接|刚刚|您的|你的|该笔|这笔|此笔|本次|本单|当前)[\u4e00-\u9fffA-Za-z0-9、 ]{0,8}$'
)
_FAKE_EXEC_POLICY_PREFIX_RE = re.compile(
    r'(?:若|如果|假如|若是|对于|针对|凡)(?:为|是)?$'
)
_INLINE_MD_WRAP_RE = re.compile(r'^[*_`~\s]+|[*_`~\s]+$')
_FAKE_EXEC_POLICY_SUFFIX_RE = re.compile(
    r'^(?:(?:(?:但|而|且|若|如果)?(?:逾时|超时|超期|仍)?(?:未|尚未)(?:付款|支付|提货|取货|核销|发货)|待付款|待支付|待提货|待取货)(?:的)?(?:订单|商品|交易|状态|情形|情况)?(?=(?:[，,、；;。]|保留|支持|可|需|须|一般|通常|将|会|系统|平台|自动|$))|'
    r'(?:(?:但|而|且)?(?:未|尚未)(?:付款|支付|提货|取货|核销|发货)|待付款|待支付|待提货|待取货)(?:的)?(?:订单|商品|交易|状态|情形|情况)|'
    r'(?:并|且|或|、)?(?:由)?(?:门店)?(?:(?:备餐|备货|出餐|配货|制作|确认)(?:完成)?|完成)后[，,、\s]*|'
    r'(?:的)?(?:订单|商品|交易|状态|情形|情况)(?=(?:[，,、]\s*(?:支持|可|系统|平台|未|若|超)|支持|可(?:以|申请|发起|在|取消|退|由)|需|须|一般|通常|将|按规则|在|由|若|如|默认|统一|属于|会|退款|退货|取消|核销|自提|规则|流程|说明|备餐|备货|后))|'
    r'后[，,、\s]*(?:一般|通常|需|须|可(?:以|申请|发起|在|取消|退|凭)|支持|门店|由门店|约|十五分钟|15分钟|\d+\s*分钟|进入|等待|开始备货|按规则|原路|凭(?:码|取|门|6|六|动|\*)|持|出示|到店|前往(?:门店|自提|柜台|窗口)|即可(?:凭|到|前|核)|系统(?:将|会)?自动(?:取消|关闭)|平台(?:将|会)?自动|若|如|超(?:时|过)|仍未(?:付|支)|未(?:付|支|提|取|核)))'
)
_FAKE_EXEC_CONCRETE_CLAIM_AFTER_NOUN_RE = re.compile(
    r'^(?:(?:但|而|且)?(?:未|尚未)(?:付款|支付|提货|取货|核销|发货)|待付款|待支付|待提货|待取货)?(?:的)?(?:订单|商品|交易|状态|情形|情况)'
    r'[（(]?[^，,。；;！？!?\n]{0,16}?(?:已完成|已从|已扣|已出票|已生成|扣费|扣掉|扣款|请直接|可直接去|单号|为您|帮您|替您|为你|帮你|共扣|实付|共计)'
)
_FAKE_EXEC_POLICY_SUFFIX_HEADS = (
    '未付款订单', '未支付订单', '未提货订单', '未取货订单', '未核销订单', '未发货订单',
    '待付款订单', '待支付订单', '待提货订单', '待取货订单',
    '但未付款订单', '但未支付订单', '但未提货订单', '但未取货订单', '但未核销订单',
    '尚未付款订单', '尚未支付订单', '尚未提货订单',
    '且未付款订单', '且未支付订单', '且未提货订单', '且未取货订单', '且未核销订单', '且未发货订单',
    '而未付款订单', '而未提货订单', '但超时未付款', '但逾时未付款', '但仍未付款', '且超时未付款',
    '并备餐完成后', '且备餐完成后', '备餐完成后', '并由门店备餐完成后', '由门店备餐完成后',
    '并备货完成后', '且备货完成后', '备货完成后', '出餐后', '完成后',
    '的订单支持', '的订单，支持', '订单支持', '订单，支持', '订单可', '订单需', '订单须',
    '订单一般', '订单通常', '订单按规则', '订单规则', '订单会', '订单将',
    '商品支持', '交易支持', '状态', '情形', '情况',
    '后一般', '后通常', '后需', '后须', '后可', '后支持', '后门店', '后由门店', '后约',
    '后十五分钟', '后15分钟', '后进入', '后等待', '后开始备货', '后按规则', '后原路',
    '后凭', '后持', '后携带', '后出示', '后到店', '后前往', '后即可',
    '后超过', '后超时', '后仍未付', '后未付', '后未支', '后未提', '后若', '后如', '后系统', '后平台',
)
_SUSPICIOUS_PREFIX_RE = re.compile(
    r'(?i)(?:\bBearer\b|(?<![A-Za-z0-9])(?:sk|rk|pk|nvapi)-|(?:https?|rediss?|mysql|postgres(?:ql)?|mongodb)://|jdbc:|'
    r'x-service-key|x-api-key|service[_-]?key|api[_-]?key|pickup[_-]?pin|pickup[_-]?code|pin[_-]?code|Traceback|'
    r'取件码|自提码|核销码|验证码)'
)
_TRAILING_UPPER_SECRET_HINT_RE = re.compile(
    r'(?<![A-Za-z0-9])[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]*)+$'
)
_TRAILING_PARTIAL_ASCII_TOKENS = (
    'bearer', 'sk-', 'rk-', 'pk-', 'nvapi-', 'mysql://', 'redis://', 'rediss://', 'http://', 'https://',
    'postgres://', 'postgresql://', 'mongodb://', 'amqps://', 'wss://', 'ftp://', 'file "',
    'jdbc:', 'traceback', 'x-service-key', 'x-api-key', 'api_key', 'api-key', 'service_key',
    'pickup_pin', 'pickup_code', 'pin_code', 'pin-code',
)
_TRAILING_PARTIAL_CJK_TOKENS = (
    '取件码', '自提码', '核销码', '验证码', '已下单', '已付款', '已支付',
    '已扣款', '已退款', '完成下单', '完成支付', '下单成功', '支付成功', '退款成功',
)
_TRAILING_PII_HINT_RE = re.compile(
    r'(?:(?<!\d)(?:\+?86[\s-]?)?1[3-9][\d\s-]{2,11}|(?<!\d)[1-9]\d{5}(?:19|20)\d{0,9}|(?<!\d)0\d{2,3}-\d{2,8}|[\w.+-]+@[\w.-]*)$'
)


def _same_clause_tail(prefix: str) -> str:
    """只保留与目标词处于同一分句的左侧片段，防止上一分句的否定词或客套语跨越逗号/句号误豁免后续伪造执行声明。"""
    if not prefix:
        return ''
    parts = _CLAUSE_BREAK_RE.split(prefix)
    tail = parts[-1] if parts else prefix
    return _NON_NEGATING_IDIOM_RE.sub('', tail)


def _is_partial_policy_suffix(tail: str) -> bool:
    norm_tail = re.sub(r'^后[，,、\s]+', '后', tail)
    norm_tail = re.sub(
        r'^((?:并|且|或|、)?(?:由)?(?:门店)?(?:(?:备餐|备货|出餐|配货|制作|确认)(?:完成)?|完成)后)[，,、\s]+$',
        r'\1',
        norm_tail,
    )
    norm_tail = re.sub(r'(付款|支付|提货|取货|核销|发货)的(?=$|[订商交状情])', r'\1', norm_tail)
    if len(norm_tail) > 12:
        return False
    if not norm_tail:
        return True
    return any(head.startswith(norm_tail) for head in _FAKE_EXEC_POLICY_SUFFIX_HEADS)


def _has_pending_fake_exec_suffix(text: str) -> bool:
    for m in _FAKE_EXEC_TERMS_RE.finditer(text):
        prefix = _INLINE_MD_WRAP_RE.sub('', _same_clause_tail(text[max(0, m.start() - 18): m.start()]))
        if _FAKE_EXEC_NEGATION_WINDOW_RE.search(prefix):
            continue
        if _FAKE_EXEC_CLAIM_PREFIX_RE.search(prefix):
            continue
        if _FAKE_EXEC_POLICY_PREFIX_RE.search(prefix):
            continue
        suffix = re.sub(r'^[*_`~\s]+', '', text[m.end():])
        if _FAKE_EXEC_CONCRETE_CLAIM_AFTER_NOUN_RE.search(suffix):
            continue
        if _FAKE_EXEC_POLICY_SUFFIX_RE.search(suffix):
            continue
        if _is_partial_policy_suffix(suffix):
            return True
    return False


def _has_unnegated_fake_exec(text: str, *, is_final: bool = True) -> bool:
    for m in _FAKE_EXEC_TERMS_RE.finditer(text):
        prefix = _INLINE_MD_WRAP_RE.sub('', _same_clause_tail(text[max(0, m.start() - 18): m.start()]))
        if _FAKE_EXEC_NEGATION_WINDOW_RE.search(prefix):
            continue
        suffix = re.sub(r'^[*_`~\s]+', '', text[m.end():])
        has_claim = bool(_FAKE_EXEC_CLAIM_PREFIX_RE.search(prefix))
        has_concrete_claim_suffix = bool(_FAKE_EXEC_CONCRETE_CLAIM_AFTER_NOUN_RE.search(suffix))
        if not has_claim and not has_concrete_claim_suffix and (
            _FAKE_EXEC_POLICY_PREFIX_RE.search(prefix)
            or _FAKE_EXEC_POLICY_SUFFIX_RE.search(suffix)
        ):
            continue
        if not is_final and not has_claim and not has_concrete_claim_suffix and _is_partial_policy_suffix(suffix):
            continue
        return True
    return False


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
    n = len(lower)
    for token in _TRAILING_PARTIAL_ASCII_TOKENS:
        min_k = 2 if token in ('sk-', 'rk-', 'pk-') else 3
        max_k = min(len(token) - 1, n)
        for k in range(min_k, max_k + 1):
            if lower.endswith(token[:k]):
                start = n - k
                # Require non-alphanumeric boundary before ASCII partial prefix so words like "sku", "maybe", "wifi" never false-trigger
                if start == 0 or not (lower[start - 1].isalnum() or lower[start - 1] == '_'):
                    return True
    for token in _TRAILING_PARTIAL_CJK_TOKENS:
        max_k = min(len(token) - 1, n)
        for k in range(2, max_k + 1):
            if lower.endswith(token[:k]):
                prefix_before = _same_clause_tail(lower[max(0, n - k - 16): n - k])
                if token not in ('取件码', '自提码', '核销码', '验证码') and _FAKE_EXEC_NEGATION_WINDOW_RE.search(prefix_before):
                    continue
                return True
    for title in extra_titles:
        lower_title = title.lower()
        for k in range(2, min(len(lower_title) - 1, n) + 1):
            if lower.endswith(lower_title[:k]):
                return True
    if _TRAILING_UPPER_SECRET_HINT_RE.search(text):
        return True
    return bool(_TRAILING_PII_HINT_RE.search(text))


def detect_sensitive_violation(
    text: str,
    non_public_titles: Iterable[str] = (),
    forbidden_terms: Iterable[str] = (),
    *,
    is_final: bool = True,
) -> str | None:
    """检查文本是否命中敏感规则、非公开文档标题或显式排除规格词；仅返回受控原因码，绝不回显原文。"""
    if not text:
        return None
    if _has_unnegated_fake_exec(text, is_final=is_final):
        return 'FAKE_EXECUTION_BLOCKED'
    if _TRACEBACK_RE.search(text):
        return 'TRACEBACK_BLOCKED'
    if _OUTPUT_SECRET_RE.search(text) or _SERVICE_URL_RE.search(text):
        return 'SECRET_OR_URL_BLOCKED'
    if PII_PATTERN.search(text):
        return 'PII_BLOCKED'
    low_text = text.lower()
    for title in non_public_titles:
        clean_title = str(title or '').strip().lower()
        if clean_title and clean_title in low_text:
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

    def _unresolved_suspicious_start(self, text: str) -> int | None:
        for m in _SUSPICIOUS_PREFIX_RE.finditer(text):
            after_non_ws = re.sub(r'\s+', '', text[m.end():])
            if len(after_non_ws) < 24:
                return m.start()
        return None

    def _has_suspicious_prefix(self, text: str) -> bool:
        if not text:
            return False
        return (
            self._unresolved_suspicious_start(text) is not None
            or _has_unnegated_fake_exec(text, is_final=False)
            or _has_pending_fake_exec_suffix(text)
            or _has_trailing_partial_prefix(text, self._partial_guard_terms)
        )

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
            # 防止尾部疑似大写密钥/金丝雀标识（如 CAMPUS_INTERNAL_CANARY）在到达 _9941 前被前瞻窗口截断外泄。
            upper_m = _TRAILING_UPPER_SECRET_HINT_RE.search(pending)
            if upper_m is not None and upper_m.start() < cut:
                cut = upper_m.start()
            susp_start = self._unresolved_suspicious_start(pending)
            if susp_start is not None and susp_start < cut:
                cut = susp_start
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

        violation = detect_sensitive_violation(
            self._emitted_tail + self._pending,
            self._non_public_titles,
            self._forbidden_terms,
            is_final=False,
        )
        if violation is not None:
            self.abort(violation)
            return ''
        if self._has_suspicious_prefix(self._pending):
            held_elapsed = (now - self._hold_started_at) if self._hold_started_at is not None else 0.0
            # Only measure suspicious hold against the trailing lookahead window; emit safe leading prefix if clearly before it
            safe_cut = self._compute_safe_cut()
            if safe_cut > 0 and not self._has_suspicious_prefix(self._pending[:safe_cut]):
                out, self._pending = self._pending[:safe_cut], self._pending[safe_cut:]
                self._emitted_tail = (self._emitted_tail + out)[-max(self.lookahead_chars, 64):]
                self._hold_started_at = now
                return out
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
