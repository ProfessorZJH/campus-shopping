"""Single-pass fast-lock runner, pre-lock lead shield, and streaming NFKC prose gate."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
import contextvars
from dataclasses import dataclass, field
import json
import logging
import re
import threading
import time
from typing import Any, Callable

from . import intelligent_ui as _iui_mod
from .iui_authority_guard import (
    _NFKC_TOKEN_RE,
    _PROSE_CLAUSE_BOUNDARY_RE,
    _nfkc_with_index_map,
    collect_auth_derived_vars,
    sanitize_prose_with_authority,
)
from .provider_stream import AgentStreamChunk
from .stream_security import StreamSecurityBuffer

logger = logging.getLogger(__name__)

CURRENT_TRACE_ID: contextvars.ContextVar[str] = contextvars.ContextVar(
    "campus_trace_id",
    default="-",
)


def sanitize_log_token(raw: Any, fallback: str = "-") -> str:
    """Strip control/non-ASCII chars and bound length before structured warning logs."""
    if raw is None:
        return fallback
    text = str(raw).strip()
    if not text or any(ord(ch) < 32 or ord(ch) >= 127 or ch.isspace() for ch in text):
        return fallback
    return text[:64]


def current_trace_id() -> str:
    return sanitize_log_token(CURRENT_TRACE_ID.get(), fallback="-")


class AgentTurnCancelled(Exception):
    """客户端断开或主动取消轮次。"""


_PREFETCH_GREETING_RE = re.compile(
    r"^(?:你好|您好|哈喽|嗨|hi|hello|在吗|谢谢|感谢|再见|拜拜|你是谁|你能做什么)[!！。？?\s]*$",
    re.IGNORECASE,
)
_PREFETCH_BUY_HINTS = (
    "买", "推荐", "选购", "预算", "凑单", "对比", "比价", "横评", "挑选", "找",
    "滑块", "滑杆", "工作台", "象限", "柱状图", "折线图", "环形图", "清单", "搭配",
    "平替", "性价比", "来一", "要一", "要两", "几款", "哪些", "有什么",
)
_PREFETCH_CATEGORY_GROUPS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "饮料",
        (
            "饮料", "饮品", "无糖茶", "气泡水", "苏打水", "茶饮", "乌龙茶",
            "绿茶", "红茶", "矿泉水", "功能饮料", "果汁", "奶茶", "可乐", "雪碧",
        ),
    ),
    (
        "零食",
        (
            "零食", "薯片", "坚果", "饼干", "糖果", "巧克力",
            "辣条", "卤味", "肉干", "锅巴", "小食", "点心",
        ),
    ),
    ("咖啡", ("咖啡", "美式", "拿铁", "冷萃", "速溶")),
    ("乳制品", ("牛奶", "酸奶", "纯奶", "燕麦奶", "豆奶")),
    (
        "速食",
        ("泡面", "方便面", "自热", "面包", "吐司", "火腿肠", "八宝粥", "燕麦", "代餐", "夜宵"),
    ),
    ("日用品", ("纸巾", "抽纸", "湿巾", "洗衣液", "洗发水", "牙膏", "毛巾", "垃圾袋", "日用")),
    ("文具", ("笔记本", "中性笔", "钢笔", "草稿纸", "荧光笔", "文件夹", "文具", "计算器")),
    ("数码", ("充电宝", "数据线", "耳机", "鼠标", "键盘", "U盘", "插线板", "台灯", "数码")),
)
_PREFETCH_BUDGET_RE = re.compile(
    r"(?:预算|不超过|以内|最多|<=|控制在)\s*(\d+(?:\.\d+)?)\s*(?:元|块)"
    r"|(\d+(?:\.\d+)?)\s*(?:元|块)(?:以内|以下|左右|预算|内)?"
)
_FAST_LOCK_ORDER_HINTS = (
    "订单", "取件码", "取餐码", "自提码", "退款", "售后", "退货",
    "核销", "备货", "取件进度", "取货进度", "历史订单", "我买过",
)
_FAST_LOCK_POLICY_HINTS = (
    "几点关门", "几点开门", "几点打烊", "营业时间", "退换规则", "退货规则",
    "退款规则", "怎么退", "门店规则", "规则", "政策", "保修", "发票", "投诉", "客服",
)
_FAST_LOCK_EXTRA_BUY_HINTS = (
    "选", "配", "夜宵", "熬夜", "宿舍", "人均", "AA", "无糖", "低糖", "提神", "划算",
)

# Single source of truth: reuse _NFKC_TOKEN_RE & _PROSE_CLAUSE_BOUNDARY_RE directly
# from iui_authority_guard so streaming prose, pre-lock shielding, and whole-text
# sanitization operate on the exact same sentence-scoped domain.
_PRELOCK_TRIGGER_RE = _NFKC_TOKEN_RE
_PURE_PROSE_UNSAFE_RE = re.compile(
    r"[\d$¥￥A-Za-z/]|库存|存货|仅剩|还剩|剩余|只剩|余量|还有|现货|价|人均|平摊|分摊"
)
_PURE_PROSE_TAIL_HOLD_CHARS = frozenset(
    "库存储仅还剩只余现有元块第零〇一二两三四五六七八九十百"
)


def _last_clause_split_index(buf: str, *, allow_pure_prose_flush: bool = False) -> int:
    last_end = 0
    for match in _PROSE_CLAUSE_BOUNDARY_RE.finditer(buf):
        last_end = match.end()
    if last_end > 0:
        return last_end
    if not allow_pure_prose_flush or len(buf) < 24:
        return 0
    norm, idx_map = _nfkc_with_index_map(buf)
    if len(norm) < 24 or _PURE_PROSE_UNSAFE_RE.search(norm) is not None:
        return 0
    if _NFKC_TOKEN_RE.search(norm) is not None:
        return 0
    cut_norm = len(norm) - 10
    while cut_norm > 0 and norm[cut_norm - 1] in _PURE_PROSE_TAIL_HOLD_CHARS:
        cut_norm -= 1
    if cut_norm <= 0 or cut_norm >= len(idx_map):
        return 0
    return idx_map[cut_norm]


def _extract_budget_cent(question: str) -> int | None:
    bm = _PREFETCH_BUDGET_RE.search(question or "")
    if not bm:
        return None
    raw_num = bm.group(1) or bm.group(2)
    if not raw_num:
        return None
    try:
        yuan = float(raw_num)
        if 0 < yuan <= 10000:
            if "左右" in bm.group(0):
                yuan = yuan * 1.25
            return max(100, int(round(yuan * 100)))
    except ValueError:
        return None
    return None


class StreamingProseAuthorityGate:
    """Chunk-boundary-safe NFKC prose gate backed by `sanitize_prose_with_authority`.

    Holds back only a trailing partial currency/number/stock token across streaming chunks
    (including 1-char splits of `"库存 999 件"`, `"RMB 12.8"`, `"九块九"`, and `"¥９.９０"`).
    """

    def __init__(
        self,
        authority: dict[str, Any] | None,
        *,
        user_budget_cent: int | None = None,
    ) -> None:
        self._authority = authority
        self._user_budget_cent = user_budget_cent
        self._buf = ""

    def set_authority(self, authority: dict[str, Any] | None) -> None:
        self._authority = authority

    def feed(self, text: str) -> str:
        if not text:
            return ""
        self._buf += text
        split_idx = _last_clause_split_index(self._buf, allow_pure_prose_flush=True)
        if split_idx <= 0:
            return ""
        ready = self._buf[:split_idx]
        self._buf = self._buf[split_idx:]
        return sanitize_prose_with_authority(
            ready,
            self._authority,
            user_budget_cent=self._user_budget_cent,
        )

    def flush(self) -> str:
        if not self._buf:
            return ""
        rem = self._buf
        self._buf = ""
        return sanitize_prose_with_authority(
            rem,
            self._authority,
            user_budget_cent=self._user_budget_cent,
        )


class _PreLockLeadShield:
    """单轮快锁 `# @lock` 通过前的机械价格/库存护栏（NFKC 归一化）。"""

    def __init__(self, *, user_budget_cent: int | None) -> None:
        is_valid = isinstance(user_budget_cent, int) and user_budget_cent > 0
        self._user_budget_cent = user_budget_cent if is_valid else None
        self._pending = ""
        self._held_parts: list[str] = []

    def _is_echoed_user_budget(self, num_str: str, suffix: str | None) -> bool:
        if not suffix or self._user_budget_cent is None:
            return False
        try:
            cent = int(round(float(num_str) * 100))
        except ValueError:
            return False
        if cent == self._user_budget_cent:
            return True
        return suffix == "左右" and abs(int(round(cent * 1.25)) - self._user_budget_cent) <= 100

    def _is_allowed_match(self, m: re.Match[str]) -> bool:
        ynum = m.group("ynum")
        ysuf = m.group("ysuf")
        if ynum is None or not ysuf:
            return False
        return self._is_echoed_user_budget(ynum.replace(",", ""), ysuf)

    def has_held(self) -> bool:
        return bool(self._held_parts)

    def _scan_complete_segment(self, seg: str) -> str:
        if not seg:
            return ""
        norm, idx_map = _nfkc_with_index_map(seg)
        for match in _PRELOCK_TRIGGER_RE.finditer(norm):
            if self._is_allowed_match(match):
                continue
            sent_start_norm = match.start()
            while sent_start_norm > 0 and norm[sent_start_norm - 1] not in "。！？!?；;":
                sent_start_norm -= 1
            split_orig = idx_map[sent_start_norm] if sent_start_norm < len(idx_map) else 0
            self._held_parts.append(seg[split_orig:])
            if self._pending:
                self._held_parts.append(self._pending)
                self._pending = ""
            return seg[:split_orig]
        return seg

    def feed(self, text: str) -> str:
        if not text:
            return ""
        if self._held_parts:
            self._held_parts.append(text)
            return ""
        self._pending += text
        split_idx = _last_clause_split_index(self._pending)
        if split_idx <= 0:
            return ""
        ready = self._pending[:split_idx]
        self._pending = self._pending[split_idx:]
        return self._scan_complete_segment(ready)

    def flush_safe_at_ui_start(self) -> str:
        if self._held_parts:
            if self._pending:
                self._held_parts.insert(0, self._pending)
                self._pending = ""
            return ""
        if not self._pending:
            return ""
        rem = self._pending
        self._pending = ""
        return self._scan_complete_segment(rem)

    def release_with_authority(self, authority: dict[str, Any]) -> str:
        if self._pending or self._held_parts:
            held = self._pending + "".join(self._held_parts)
        else:
            held = ""
        self._pending = ""
        self._held_parts.clear()
        if not held:
            return ""
        return sanitize_prose_with_authority(
            held,
            authority,
            user_budget_cent=self._user_budget_cent,
        )

    def discard(self) -> None:
        self._pending = ""
        self._held_parts.clear()


def _is_single_pass_fast_lock_eligible(
    question: str,
    compact_items: list[dict[str, Any]],
    *,
    enable_single_pass_fast_lock: bool,
    use_single_stream_iui: bool,
) -> bool:
    """判定是否可走 Wave 3 单轮 `# @lock` 并发流式快通道：需有预核验现货且排除个人订单/门店规则/纯寒暄。"""
    if not enable_single_pass_fast_lock or not use_single_stream_iui or not compact_items:
        return False
    q = (question or "").strip()
    if len(q) < 2 or _PREFETCH_GREETING_RE.fullmatch(q):
        return False
    if any(k in q for k in _FAST_LOCK_ORDER_HINTS):
        return False
    if any(k in q for k in _FAST_LOCK_POLICY_HINTS):
        return False
    has_buy = any(k in q for k in _PREFETCH_BUY_HINTS) or any(
        k in q for k in _FAST_LOCK_EXTRA_BUY_HINTS
    )
    has_cat = any(kw in q for _, kws in _PREFETCH_CATEGORY_GROUPS for kw in kws)
    has_budget = _extract_budget_cent(q) is not None
    return bool(has_buy or has_cat or has_budget)


def _compact_prefetch_items(
    raw_items: list[dict[str, Any]],
    *,
    max_items: int = 20,
) -> list[dict[str, Any]]:
    compact: list[dict[str, Any]] = []
    seen_skus: set[str] = set()
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        sku_id = str(it.get("skuId") or "").strip()
        if not sku_id or sku_id in seen_skus:
            continue
        seen_skus.add(sku_id)
        price_cent = it.get("priceCent")
        default_yuan = (
            f"¥{int(price_cent) / 100:.2f}" if isinstance(price_cent, int) else ""
        )
        entry: dict[str, Any] = {
            "skuId": sku_id,
            "title": it.get("title") or "",
            "specKey": it.get("specKey") or "",
            "priceCent": price_cent,
            "priceYuan": it.get("priceYuan") or default_yuan,
            "available": it.get("available"),
            "merchantName": it.get("merchantName") or it.get("storeName") or "",
        }
        for k in ("merchantId", "categoryCode", "imageUrl", "unitPriceLabel"):
            if it.get(k):
                entry[k] = it[k]
        if isinstance(it.get("attributes"), dict) and it["attributes"]:
            entry["attributes"] = it["attributes"]
        compact.append(entry)
        if len(compact) >= max_items:
            break
    return compact


@dataclass
class FastLockOutcome:
    succeeded: bool = False
    security_aborted: bool = False
    abort_reason: str | None = None
    locked_draft: dict[str, Any] | None = None
    iui_artifact: dict[str, Any] | None = None
    tool_trace: list[dict[str, Any]] = field(default_factory=list)
    tool_calls_delta: int = 0
    truth_lock_ms_delta: float = 0.0
    lock_failed: bool = False
    lock_feedback: str = ""
    skeleton_emitted_ms: int | None = None
    iui_compile_first_frame_ms: int | None = None
    iui_compile_total_ms: int | None = None
    e2e_iui_first_frame_ms: int | None = None
    final_prose_ms: int | None = None


@dataclass
class _FastLockStreamBuffers:
    splitter: _iui_mod.SingleStreamInterleavedSplitter
    lead_shield: _PreLockLeadShield
    lead_prose_gate: StreamingProseAuthorityGate
    tail_prose_gate: StreamingProseAuthorityGate
    lead_sec: StreamSecurityBuffer
    tail_sec: StreamSecurityBuffer
    lead_parts: list[str] = field(default_factory=list)
    tail_parts: list[str] = field(default_factory=list)
    lead_flushed: bool = False
    tail_started: bool = False
    held_ui_lines: list[str] = field(default_factory=list)
    var_sku_overrides: dict[str, str] = field(default_factory=dict)
    price_var_overrides: dict[str, str] = field(default_factory=dict)
    known_auth_vars: set[str] = field(default_factory=set)
    emitted_openui_chunks: list[str] = field(default_factory=list)
    pending_ui: list[str] = field(default_factory=list)
    hotpatched_lines: list[str] = field(default_factory=list)
    final_openui: str = ""
    sku_alias_map: dict[str, tuple[dict[str, Any], dict[str, Any]]] = field(
        default_factory=dict
    )


@dataclass
class _FastLockAuditMetrics:
    fast_start: float
    last_push_mono: float
    stream_frames: int = 0
    ui_done_mono: float | None = None
    tool_trace: list[dict[str, Any]] = field(default_factory=list)
    tool_calls_delta: int = 0
    truth_lock_ms_delta: float = 0.0
    skeleton_emitted_ms: int | None = None
    compile_first_frame_ms: int | None = None
    e2e_first_frame_ms: int | None = None


@dataclass
class _FastLockState:
    ui_seen: bool = False
    ui_finalized: bool = False
    lock_future: Any = None
    lock_resolved: bool = False
    lock_failed: bool = False
    lock_feedback: str = ""
    fallback_triggered: bool = False
    finalize_locked_only: bool = False
    aborted_or_cancelled: bool = False
    security_aborted: bool = False
    locked_draft: dict[str, Any] | None = None
    authority: dict[str, Any] | None = None
    msg_id: str = ""


class SinglePassFastLockRunner:
    """Wave 3 单轮 `# @lock` 并发流式快通道执行器（无嵌套 nonlocal 闭包）。"""

    def __init__(
        self,
        *,
        provider: Any,
        execute_tool: Callable[
            [dict[str, Any]],
            tuple[dict[str, Any], dict[str, Any], dict[str, Any]],
        ],
        emit: Callable[[str, dict[str, Any]], None],
        emit_safe_thought: Callable[[str], None],
        check_cancel_and_deadline: Callable[[threading.Event | None], None],
        question: str,
        compact_items: list[dict[str, Any]],
        fast_messages: list[dict[str, Any]],
        user_budget_cent: int | None,
        non_public_titles: set[str],
        conversation_id: str,
        cancel_event: threading.Event | None,
        llm_meta: dict[str, Any],
        started: float,
        answer_parts: list[str],
    ) -> None:
        self.provider = provider
        self.execute_tool = execute_tool
        self.emit = emit
        self.emit_safe_thought = emit_safe_thought
        self.check_cancel_and_deadline = check_cancel_and_deadline
        self.question = question
        self.compact_items = compact_items
        self.fast_messages = fast_messages
        self.user_budget_cent = user_budget_cent
        self.conversation_id = conversation_id
        self.cancel_event = cancel_event
        self.llm_meta = llm_meta
        self.started = started
        self.answer_parts = answer_parts

        now = time.perf_counter()
        self.buf = _FastLockStreamBuffers(
            splitter=_iui_mod.SingleStreamInterleavedSplitter(),
            lead_shield=_PreLockLeadShield(user_budget_cent=user_budget_cent),
            lead_prose_gate=StreamingProseAuthorityGate(
                None,
                user_budget_cent=user_budget_cent,
            ),
            tail_prose_gate=StreamingProseAuthorityGate(
                None,
                user_budget_cent=user_budget_cent,
            ),
            lead_sec=StreamSecurityBuffer(
                non_public_titles=non_public_titles,
                lookahead_chars=32,
                lookahead_max_bytes=128,
            ),
            tail_sec=StreamSecurityBuffer(
                non_public_titles=non_public_titles,
                lookahead_chars=32,
                lookahead_max_bytes=128,
            ),
        )
        self.metrics = _FastLockAuditMetrics(fast_start=now, last_push_mono=now)
        self.state = _FastLockState()
        self.lock_pool = ThreadPoolExecutor(
            max_workers=1,
            thread_name_prefix="agent-fast-lock",
        )

    def _emit_lead_sec(self, raw_safe: str) -> bool:
        if not raw_safe:
            return True
        safe_piece = self.buf.lead_sec.feed(raw_safe)
        if self.buf.lead_sec.aborted:
            return False
        if safe_piece:
            self.buf.lead_parts.append(safe_piece)
            self.answer_parts.append(safe_piece)
            self.emit("answer_delta", {"text": safe_piece})
        return True

    def _feed_lead(self, text: str) -> bool:
        if not text:
            return True
        if self.state.lock_resolved and not self.state.lock_failed:
            sanitized = self.buf.lead_prose_gate.feed(text)
            return self._emit_lead_sec(sanitized) if sanitized else True
        guarded = self.buf.lead_shield.feed(text)
        return self._emit_lead_sec(guarded) if guarded else True

    def _flush_lead(self, *, force_finalize_sec: bool = False) -> bool:
        if self.buf.lead_flushed:
            return not self.buf.lead_sec.aborted
        safe_rem = self.buf.lead_shield.flush_safe_at_ui_start()
        if safe_rem and not self._emit_lead_sec(safe_rem):
            return False
        if self.buf.lead_shield.has_held() and not force_finalize_sec:
            return not self.buf.lead_sec.aborted
        gate_rem = self.buf.lead_prose_gate.flush()
        if gate_rem and not self._emit_lead_sec(gate_rem):
            return False
        self.buf.lead_flushed = True
        rem = self.buf.lead_sec.finalize()
        if self.buf.lead_sec.aborted:
            return False
        if rem:
            self.buf.lead_parts.append(rem)
            self.answer_parts.append(rem)
            self.emit("answer_delta", {"text": rem})
        return True

    def _release_held_lead(self) -> bool:
        if self.buf.lead_shield.has_held():
            assert self.state.authority is not None
            released = self.buf.lead_shield.release_with_authority(self.state.authority)
            if released and not self._emit_lead_sec(released):
                return False
        if not self.buf.lead_flushed:
            gate_rem = self.buf.lead_prose_gate.flush()
            if gate_rem and not self._emit_lead_sec(gate_rem):
                return False
            self.buf.lead_flushed = True
            rem = self.buf.lead_sec.finalize()
            if self.buf.lead_sec.aborted:
                return False
            if rem:
                self.buf.lead_parts.append(rem)
                self.answer_parts.append(rem)
                self.emit("answer_delta", {"text": rem})
        return True

    def _emit_tail_piece(self, sanitized: str) -> bool:
        if not sanitized:
            return True
        if not self.buf.tail_started:
            trimmed = sanitized.lstrip()
            if not trimmed:
                return True
            self.buf.tail_started = True
            existing = "".join(self.answer_parts)
            if existing.strip():
                if existing.endswith("\n\n"):
                    sep = ""
                elif existing.endswith("\n"):
                    sep = "\n"
                else:
                    sep = "\n\n"
                if sep:
                    self.answer_parts.append(sep)
                    self.emit("answer_delta", {"text": sep})
            sanitized = trimmed
        safe_piece = self.buf.tail_sec.feed(sanitized)
        if self.buf.tail_sec.aborted:
            return False
        if safe_piece:
            self.buf.tail_parts.append(safe_piece)
            self.answer_parts.append(safe_piece)
            self.emit("answer_delta", {"text": safe_piece})
        return True

    def _feed_tail(self, text: str) -> bool:
        if not text:
            return True
        if not self.buf.tail_started:
            text = text.lstrip()
            if not text:
                return True
        text = self._apply_sku_aliases_to_prose(text)
        sanitized = self.buf.tail_prose_gate.feed(text)
        return self._emit_tail_piece(sanitized) if sanitized else True

    def _flush_tail(self) -> bool:
        gate_rem = self.buf.tail_prose_gate.flush()
        if gate_rem and not self._emit_tail_piece(gate_rem):
            return False
        rem = self.buf.tail_sec.finalize()
        if self.buf.tail_sec.aborted:
            return False
        if rem:
            self.buf.tail_parts.append(rem)
            self.answer_parts.append(rem)
            self.emit("answer_delta", {"text": rem})
        return True

    def _flush_openui(self, is_final: bool) -> None:
        if (
            not self.state.lock_resolved
            or self.state.lock_failed
            or self.state.authority is None
            or self.state.locked_draft is None
        ):
            return
        delta_chunk = "".join(self.buf.pending_ui)
        self.buf.pending_ui.clear()
        if delta_chunk:
            self.buf.emitted_openui_chunks.append(delta_chunk)
        now_mono = time.perf_counter()
        self.metrics.last_push_mono = now_mono
        if is_final:
            self.state.ui_finalized = True
            self.metrics.ui_done_mono = now_mono
        full_openui = "".join(self.buf.emitted_openui_chunks)
        if not full_openui.strip() or not _iui_mod.has_valid_openui_root(full_openui):
            return
        if self.metrics.stream_frames == 0:
            self.metrics.stream_frames = 1
            if self.metrics.compile_first_frame_ms is None:
                self.metrics.compile_first_frame_ms = round(
                    (now_mono - self.metrics.fast_start) * 1000
                )
            if self.metrics.e2e_first_frame_ms is None:
                self.metrics.e2e_first_frame_ms = round((now_mono - self.started) * 1000)
            if self.metrics.skeleton_emitted_ms is None:
                self.metrics.skeleton_emitted_ms = self.metrics.e2e_first_frame_ms
            self.emit(
                "artifact_delta",
                {
                    "draftId": self.state.locked_draft.get("draftId"),
                    "artifactType": "intelligent_ui",
                    "payload": {
                        "protocolVersion": "openui-lang-v1",
                        "format": "openui-lang",
                        "openui": full_openui,
                        "messageId": self.state.msg_id,
                        "conversationId": self.conversation_id,
                        "draftId": self.state.authority["draftId"],
                        "draftHash": self.state.authority["draftHash"],
                        "authority": self.state.authority,
                        "lockedDraft": self.state.locked_draft,
                        "skeleton": False,
                        "streaming": True,
                        "leadMarkdown": "".join(self.buf.lead_parts).strip(),
                    },
                },
            )
        elif delta_chunk:
            self.metrics.stream_frames += 1
            self.emit(
                "artifact_delta",
                {
                    "draftId": self.state.locked_draft.get("draftId"),
                    "artifactType": "intelligent_ui",
                    "payload": {
                        "protocolVersion": "openui-lang-v1",
                        "format": "openui-lang",
                        "openuiDelta": delta_chunk,
                        "messageId": self.state.msg_id,
                        "conversationId": self.conversation_id,
                        "draftId": self.state.authority["draftId"],
                        "draftHash": self.state.authority["draftHash"],
                        "skeleton": False,
                        "streaming": True,
                    },
                },
            )

    def _apply_sku_aliases_to_ui(self, text: str) -> str:
        if not text or not self.buf.sku_alias_map:
            return text
        lines = text.split("\n")
        out_lines: list[str] = []
        for ln in lines:
            cur = ln
            stripped = cur.lstrip()
            is_comment = stripped.startswith("#")
            for old_sku, (old_cand, new_cand) in self.buf.sku_alias_map.items():
                new_sku = str(new_cand.get("skuId") or "")
                if not old_sku or not new_sku or old_sku == new_sku:
                    continue
                if is_comment:
                    if stripped.startswith("# @lock") and old_sku in cur:
                        cur = cur.replace(old_sku, new_sku)
                    continue
                q_double = f'"{old_sku}"'
                q_single = f"'{old_sku}'"
                if q_double not in cur and q_single not in cur:
                    continue
                cur = cur.replace(q_double, f'"{new_sku}"').replace(
                    q_single, f"'{new_sku}'"
                )
                old_spec = str(old_cand.get("specKey") or "").strip()
                new_spec = str(new_cand.get("specKey") or "").strip()
                if len(old_spec) >= 2 and new_spec and old_spec != new_spec:
                    cur = cur.replace(old_spec, new_spec)
                old_title = str(old_cand.get("title") or "").strip()
                new_title = str(new_cand.get("title") or "").strip()
                if len(old_title) >= 2 and new_title and old_title != new_title:
                    cur = cur.replace(old_title, new_title)
                old_img = str(old_cand.get("imageUrl") or "").strip()
                new_img = str(new_cand.get("imageUrl") or "").strip()
                if old_img and new_img and old_img != new_img:
                    cur = cur.replace(old_img, new_img)
            out_lines.append(cur)
        return "\n".join(out_lines)

    def _apply_sku_aliases_to_prose(self, text: str) -> str:
        if not text or not self.buf.sku_alias_map:
            return text
        out = text
        for _old_sku, (old_cand, new_cand) in self.buf.sku_alias_map.items():
            old_title = str(old_cand.get("title") or "").strip()
            new_title = str(new_cand.get("title") or "").strip()
            if len(old_title) >= 2 and new_title and old_title != new_title:
                out = out.replace(old_title, new_title)
            old_spec = str(old_cand.get("specKey") or "").strip()
            new_spec = str(new_cand.get("specKey") or "").strip()
            if len(old_spec) >= 3 and new_spec and old_spec != new_spec:
                out = out.replace(old_spec, new_spec)
        return out

    def _rewrite_ui_chunk(self, chunk: str) -> str:
        assert self.state.authority is not None
        chunk = self._apply_sku_aliases_to_ui(chunk)
        self.buf.var_sku_overrides.update(
            _iui_mod._collect_campus_row_var_bindings(chunk)
        )
        self.buf.price_var_overrides.update(
            _iui_mod._collect_numeric_price_assignments(
                chunk,
                excluded_vars=set(self.buf.var_sku_overrides),
            )
        )
        rewritten = _iui_mod.enforce_authoritative_campus_rows(
            chunk,
            self.state.authority,
            var_sku_overrides=self.buf.var_sku_overrides,
            price_var_overrides=self.buf.price_var_overrides,
            known_auth_vars=self.buf.known_auth_vars,
        )
        self.buf.known_auth_vars = collect_auth_derived_vars(
            rewritten,
            seed_vars=self.buf.known_auth_vars,
        )
        return rewritten

    def _harvest_fast_lock(self, wait: bool) -> bool:
        if self.state.lock_resolved:
            return not self.state.lock_failed
        if self.state.lock_future is None or (not wait and not self.state.lock_future.done()):
            return False
        try:
            if wait:
                wait_deadline = time.perf_counter() + 5.0
                while True:
                    self.check_cancel_and_deadline(self.cancel_event)
                    rem = wait_deadline - time.perf_counter()
                    if rem <= 0:
                        raise FuturesTimeoutError("fast lock timed out")
                    try:
                        _call, result, trace_entry = self.state.lock_future.result(
                            timeout=min(0.05, rem)
                        )
                        break
                    except FuturesTimeoutError:
                        continue
            else:
                _call, result, trace_entry = self.state.lock_future.result(timeout=0)
        except AgentTurnCancelled:
            raise
        except Exception as exc:
            logger.warning(
                "fast_lock_rpc_failed error_type=%s trace_id=%s conversation_id=%s",
                exc.__class__.__name__,
                current_trace_id(),
                sanitize_log_token(self.conversation_id),
            )
            self.state.lock_resolved = True
            self.state.lock_failed = True
            self.state.lock_feedback = "实时锁价超时或服务暂时不可用"
            self.buf.lead_shield.discard()
            self.buf.held_ui_lines.clear()
            return False

        self.metrics.tool_trace.append(trace_entry)
        self.metrics.tool_calls_delta += 1
        self.metrics.truth_lock_ms_delta += float(trace_entry.get("durationMs") or 0.0)
        is_locked = (
            isinstance(result, dict)
            and result.get("status") == "LOCKED"
            and isinstance(result.get("draft"), dict)
        )
        if is_locked:
            cand_draft = result["draft"]
            cand_auth = _iui_mod.build_authority_from_locked_draft(cand_draft)
            if cand_auth.get("items"):
                self.state.locked_draft = cand_draft
                self.state.authority = cand_auth
                self.buf.lead_prose_gate.set_authority(cand_auth)
                self.buf.tail_prose_gate.set_authority(cand_auth)
                draft_id_str = str(
                    cand_auth.get("draftId") or cand_draft.get("draftId") or "draft"
                )
                self.state.msg_id = f"iui-{draft_id_str[:16]}"
                self.state.lock_resolved = True
                if not self._release_held_lead():
                    self.state.security_aborted = True
                    self.buf.held_ui_lines.clear()
                    return False
                joined_held = self._apply_sku_aliases_to_ui(
                    "".join(self.buf.held_ui_lines)
                )
                self.buf.var_sku_overrides.update(
                    _iui_mod._collect_campus_row_var_bindings(joined_held)
                )
                self.buf.price_var_overrides.update(
                    _iui_mod._collect_numeric_price_assignments(
                        joined_held,
                        excluded_vars=set(self.buf.var_sku_overrides),
                    )
                )
                for held in self.buf.held_ui_lines:
                    self.buf.pending_ui.append(self._rewrite_ui_chunk(held))
                self.buf.held_ui_lines.clear()
                self._flush_openui(is_final=False)
                return True
        self.state.lock_resolved = True
        self.state.lock_failed = True
        self.state.lock_feedback = str(
            (result or {}).get("feedbackMessage")
            or (result or {}).get("error")
            or "部分商品未通过实时库存或预算复验"
        )
        self.buf.lead_shield.discard()
        self.buf.held_ui_lines.clear()
        return False

    def _finalize_ui(self) -> None:
        if (
            not self.state.lock_resolved
            or self.state.lock_failed
            or self.state.authority is None
            or self.state.locked_draft is None
        ):
            return
        self._flush_openui(is_final=True)
        streamed_full = "".join(self.buf.emitted_openui_chunks)
        raw_source = self._apply_sku_aliases_to_ui(
            self.buf.splitter.ui_source or streamed_full
        )
        patched_code, cur_patched_lines = _iui_mod.verify_and_hotpatch_openui_program(
            raw_source,
            self.state.authority,
            var_sku_overrides=self.buf.var_sku_overrides,
            price_var_overrides=self.buf.price_var_overrides,
        )
        self.buf.hotpatched_lines = cur_patched_lines
        self.buf.final_openui = patched_code.strip()
        needs_override = bool(self.buf.hotpatched_lines) or (
            self.buf.final_openui != streamed_full.strip()
        )
        if needs_override and _iui_mod.has_valid_openui_root(
            self.buf.final_openui
        ):
            self.metrics.stream_frames += 1
            self.emit(
                "artifact_delta",
                {
                    "draftId": self.state.locked_draft.get("draftId"),
                    "artifactType": "intelligent_ui",
                    "payload": {
                        "protocolVersion": "openui-lang-v1",
                        "format": "openui-lang",
                        "openui": self.buf.final_openui,
                        "hotpatched": True,
                        "hotpatchedCount": max(1, len(self.buf.hotpatched_lines)),
                        "messageId": self.state.msg_id,
                        "conversationId": self.conversation_id,
                        "draftId": self.state.authority["draftId"],
                        "draftHash": self.state.authority["draftHash"],
                        "skeleton": False,
                        "streaming": True,
                        "leadMarkdown": "".join(self.buf.lead_parts).strip(),
                    },
                },
            )

    def _handle_events(self, ev_list: list[tuple[str, str]]) -> bool:
        for kind, piece in ev_list:
            if kind == "tool_fallback":
                if (
                    self.state.lock_resolved
                    and not self.state.lock_failed
                    and self.metrics.stream_frames > 0
                    and self.state.locked_draft is not None
                    and self.state.authority is not None
                ):
                    self.state.finalize_locked_only = True
                else:
                    self.state.fallback_triggered = True
                    self.buf.lead_shield.discard()
                    self.buf.held_ui_lines.clear()
                return False
            if kind == "lead_md":
                if not self._feed_lead(piece):
                    self.state.security_aborted = True
                    return False
            elif kind == "ui_chunk":
                if not self._flush_lead():
                    self.state.security_aborted = True
                    return False
                if not piece:
                    continue
                self.state.ui_seen = True
                if self.state.lock_future is None:
                    self._submit_lock_directive(piece)
                if (
                    self.state.lock_future is not None
                    and not self.state.lock_resolved
                    and self.state.lock_future.done()
                ):
                    self._harvest_fast_lock(wait=False)
                    if self.state.security_aborted:
                        return False
                    if self.state.lock_failed:
                        self.state.fallback_triggered = True
                        return False
                if not self.state.lock_resolved:
                    self.buf.held_ui_lines.append(piece)
                else:
                    rewritten = self._rewrite_ui_chunk(piece)
                    self.buf.pending_ui.append(rewritten)
                    now_mono = time.perf_counter()
                    should_push = ("\n" in rewritten) or (
                        now_mono - self.metrics.last_push_mono >= 0.030
                    )
                    if should_push:
                        self._flush_openui(is_final=False)
            elif kind == "ui_end":
                if not self._flush_lead():
                    self.state.security_aborted = True
                    return False
                if self.state.lock_future is None:
                    self.buf.lead_shield.discard()
                    self.buf.held_ui_lines.clear()
                    self.state.fallback_triggered = True
                    return False
                if not self.state.lock_resolved:
                    self._harvest_fast_lock(wait=True)
                    if self.state.security_aborted:
                        return False
                if (
                    self.state.lock_failed
                    or self.state.authority is None
                    or self.state.locked_draft is None
                ):
                    self.buf.lead_shield.discard()
                    self.buf.held_ui_lines.clear()
                    self.state.fallback_triggered = True
                    return False
                self._finalize_ui()
            elif kind == "tail_md":
                if not self._flush_lead(force_finalize_sec=True):
                    self.state.security_aborted = True
                    return False
                if not self._feed_tail(piece):
                    self.state.security_aborted = True
                    return False
        return True

    def _submit_lock_directive(self, piece: str) -> None:
        parsed_lock = _iui_mod.parse_fast_lock_directive(piece)
        if parsed_lock is None:
            return
        if self.user_budget_cent is not None and self.user_budget_cent > 0:
            model_bc = parsed_lock.get("budgetCent")
            if isinstance(model_bc, int) and model_bc > 0:
                parsed_lock["budgetCent"] = min(self.user_budget_cent, model_bc)
            else:
                parsed_lock["budgetCent"] = self.user_budget_cent
        parsed_lock, aliases = reconcile_draft_items_within_budget(
            parsed_lock,
            self.compact_items,
        )
        if aliases:
            self.buf.sku_alias_map.update(aliases)
        for lock_it in parsed_lock.get("items") or []:
            if isinstance(lock_it, dict) and not str(lock_it.get("reason") or "").strip():
                lock_it["reason"] = "校内现货优选"
        lock_call = {
            "id": "fast_lock_1",
            "type": "function",
            "function": {
                "name": "commit_recommendation_draft",
                "arguments": json.dumps(
                    parsed_lock,
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
            },
        }
        ctx_copy = contextvars.copy_context()
        self.state.lock_future = self.lock_pool.submit(
            ctx_copy.run,
            self.execute_tool,
            lock_call,
        )

    def _build_outcome(self) -> FastLockOutcome:
        outcome = FastLockOutcome(
            tool_trace=self.metrics.tool_trace,
            tool_calls_delta=self.metrics.tool_calls_delta,
            truth_lock_ms_delta=self.metrics.truth_lock_ms_delta,
            lock_failed=self.state.lock_failed,
            lock_feedback=self.state.lock_feedback,
            skeleton_emitted_ms=self.metrics.skeleton_emitted_ms,
        )
        if self.buf.lead_sec.aborted or self.buf.tail_sec.aborted:
            outcome.security_aborted = True
            outcome.abort_reason = (
                self.buf.lead_sec.abort_reason or self.buf.tail_sec.abort_reason
            )
            return outcome

        openui_final_str = (
            self.buf.final_openui or "".join(self.buf.emitted_openui_chunks)
        ).strip()
        is_success = (
            not self.state.security_aborted
            and not self.state.fallback_triggered
            and self.state.lock_resolved
            and not self.state.lock_failed
            and self.state.locked_draft is not None
            and self.state.authority is not None
            and self.state.ui_seen
            and _iui_mod.has_valid_openui_root(openui_final_str)
        )
        if not is_success:
            self.buf.held_ui_lines.clear()
            return outcome

        assert self.state.locked_draft is not None
        assert self.state.authority is not None
        fast_elapsed_ms = round((time.perf_counter() - self.metrics.fast_start) * 1000)
        done_mono = self.metrics.ui_done_mono or time.perf_counter()
        compile_total_ms = round((done_mono - self.metrics.fast_start) * 1000)
        if self.metrics.compile_first_frame_ms is not None:
            compile_first_ms = self.metrics.compile_first_frame_ms
        else:
            compile_first_ms = compile_total_ms
        if self.metrics.e2e_first_frame_ms is not None:
            e2e_first_ms = self.metrics.e2e_first_frame_ms
        else:
            e2e_first_ms = round((done_mono - self.started) * 1000)

        outcome.succeeded = True
        outcome.locked_draft = self.state.locked_draft
        outcome.final_prose_ms = fast_elapsed_ms
        outcome.iui_compile_first_frame_ms = compile_first_ms
        outcome.iui_compile_total_ms = compile_total_ms
        outcome.e2e_iui_first_frame_ms = e2e_first_ms
        outcome.iui_artifact = {
            "draftId": self.state.locked_draft.get("draftId"),
            "artifactType": "intelligent_ui",
            "payload": {
                "protocolVersion": "openui-lang-v1",
                "format": "openui-lang",
                "openui": openui_final_str,
                "messageId": self.state.msg_id,
                "conversationId": self.conversation_id,
                "draftId": self.state.authority["draftId"],
                "draftHash": self.state.authority["draftHash"],
                "authority": self.state.authority,
                "lockedDraft": self.state.locked_draft,
                "skeleton": False,
                "streaming": False,
                "leadMarkdown": "".join(self.buf.lead_parts).strip(),
                "tailMarkdown": "".join(self.buf.tail_parts).strip(),
                "telemetry": {
                    "ttfpMs": compile_first_ms,
                    "totalMs": compile_total_ms,
                    "streamFrames": self.metrics.stream_frames,
                    "firstCompileOk": True,
                    "repaired": False,
                    "hotpatched": bool(self.buf.hotpatched_lines),
                    "hotpatchedCount": len(self.buf.hotpatched_lines),
                    "singlePassFastLock": True,
                    "executesModelJs": False,
                },
            },
        }
        return outcome

    def run(self) -> FastLockOutcome:
        fast_stream_iter: Any = None
        try:
            try:
                if hasattr(self.provider, "stream_agent_messages"):
                    fast_stream_iter = self.provider.stream_agent_messages(
                        self.fast_messages,
                        tools=None,
                        tool_choice=None,
                        meta_sink=self.llm_meta,
                        cancel_check=(
                            self.cancel_event.is_set
                            if self.cancel_event is not None
                            else None
                        ),
                        call_role="primary",
                    )
                    for chunk in fast_stream_iter:
                        self.check_cancel_and_deadline(self.cancel_event)
                        if not isinstance(chunk, AgentStreamChunk):
                            continue
                        if chunk.kind == "reasoning":
                            self.emit_safe_thought(chunk.text)
                        elif chunk.kind == "tool_calls":
                            if (
                                self.state.lock_resolved
                                and not self.state.lock_failed
                                and self.metrics.stream_frames > 0
                                and self.state.locked_draft is not None
                                and self.state.authority is not None
                            ):
                                self.state.finalize_locked_only = True
                            else:
                                self.state.fallback_triggered = True
                                self.buf.lead_shield.discard()
                                self.buf.held_ui_lines.clear()
                            break
                        elif chunk.kind == "content":
                            if not self._handle_events(self.buf.splitter.feed(chunk.text)):
                                break
                elif hasattr(self.provider, "stream_complete"):
                    fast_stream_iter = self.provider.stream_complete(
                        self.fast_messages[0]["content"],
                        {"question": self.question, "candidates": self.compact_items},
                        json_mode=False,
                    )
                    for tok in fast_stream_iter:
                        self.check_cancel_and_deadline(self.cancel_event)
                        if tok and not self._handle_events(self.buf.splitter.feed(tok)):
                            break
            except ValueError as stream_val_err:
                can_ignore = (
                    self.state.ui_seen
                    and self.state.lock_resolved
                    and not self.state.lock_failed
                    and (
                        "length" in str(stream_val_err)
                        or "超限" in str(stream_val_err)
                    )
                )
                if not can_ignore:
                    self.state.aborted_or_cancelled = True
                    raise
            except BaseException:
                self.state.aborted_or_cancelled = True
                raise

            still_active = (
                not self.state.security_aborted
                and not self.state.fallback_triggered
                and not self.state.finalize_locked_only
            )
            if still_active:
                self._handle_events(self.buf.splitter.finalize())
            if self.state.finalize_locked_only and not self.state.security_aborted:
                if not self.state.ui_finalized:
                    self._finalize_ui()
                cur_openui = (
                    self.buf.final_openui or "".join(self.buf.emitted_openui_chunks)
                )
                if not _iui_mod.has_valid_openui_root(cur_openui):
                    if (
                        self.state.locked_draft is not None
                        and self.state.authority is not None
                    ):
                        self.emit(
                            "artifact_delta",
                            {
                                "draftId": self.state.locked_draft.get("draftId"),
                                "artifactType": "intelligent_ui",
                                "payload": {
                                    "protocolVersion": "openui-lang-v1",
                                    "format": "openui-lang",
                                    "openui": "",
                                    "reset": True,
                                    "messageId": self.state.msg_id,
                                    "conversationId": self.conversation_id,
                                    "draftId": self.state.authority["draftId"],
                                    "draftHash": self.state.authority["draftHash"],
                                    "skeleton": False,
                                    "streaming": False,
                                },
                            },
                        )
                    self.state.finalize_locked_only = False
                    self.state.fallback_triggered = True
                    self.buf.lead_shield.discard()
                    self.buf.held_ui_lines.clear()

            still_active = (
                not self.state.security_aborted
                and not self.state.fallback_triggered
                and not self.state.finalize_locked_only
            )
            if still_active:
                if not self._flush_lead(force_finalize_sec=True) or not self._flush_tail():
                    self.state.security_aborted = True
            if (
                not self.state.security_aborted
                and not self.state.fallback_triggered
                and not self.state.finalize_locked_only
                and self.state.ui_seen
                and not self.state.ui_finalized
            ):
                self._handle_events([("ui_end", "")])
            if self.state.fallback_triggered:
                self.buf.lead_shield.discard()
        finally:
            if fast_stream_iter is not None and hasattr(fast_stream_iter, "close"):
                try:
                    fast_stream_iter.close()
                except Exception:
                    pass
            should_abort_pool = (
                self.state.aborted_or_cancelled
                or self.state.security_aborted
                or self.state.fallback_triggered
                or (self.cancel_event is not None and self.cancel_event.is_set())
            )
            if should_abort_pool:
                if self.state.lock_future is not None:
                    self.state.lock_future.cancel()
                self.lock_pool.shutdown(wait=False, cancel_futures=True)
            else:
                self.lock_pool.shutdown(wait=True)

        return self._build_outcome()


def reconcile_draft_items_within_budget(
    parsed_lock: dict[str, Any],
    compact_items: list[dict[str, Any]] | None,
) -> tuple[dict[str, Any], dict[str, tuple[dict[str, Any], dict[str, Any]]]]:
    """利用已预核验候选池的权威 priceCent 对大模型微超预算组合做确定性预对齐（不绕过 Java 最终锁价复验）。"""
    aliases: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {}
    if not isinstance(parsed_lock, dict) or not compact_items:
        return parsed_lock, aliases
    eff_budget = parsed_lock.get("budgetCent")
    if not isinstance(eff_budget, int) or eff_budget <= 0:
        return parsed_lock, aliases
    raw_items = parsed_lock.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        return parsed_lock, aliases

    cand_by_sku: dict[str, dict[str, Any]] = {}
    valid_cands: list[dict[str, Any]] = []
    for c in compact_items:
        if not isinstance(c, dict):
            continue
        sid = str(c.get("skuId") or "").strip()
        pcent = c.get("priceCent")
        avail = c.get("available")
        if (
            sid
            and isinstance(pcent, int)
            and pcent > 0
            and isinstance(avail, int)
            and avail > 0
        ):
            cand_by_sku[sid] = c
            valid_cands.append(c)

    if not cand_by_sku or any(
        not isinstance(it, dict) or str(it.get("skuId") or "") not in cand_by_sku
        for it in raw_items
    ):
        return parsed_lock, aliases

    def _safe_qty(raw: Any, max_avail: int) -> int:
        if isinstance(raw, bool):
            return 1
        try:
            if isinstance(raw, int):
                q = raw
            elif isinstance(raw, float):
                q = int(raw) if raw == raw and abs(raw) != float("inf") else 1
            elif isinstance(raw, str) and raw.strip().isdigit():
                q = int(raw.strip())
            else:
                q = 1
        except (TypeError, ValueError):
            q = 1
        return max(1, min(max_avail, q))

    items = [dict(it) for it in raw_items]
    for it in items:
        sid = str(it["skuId"])
        max_avail = max(1, min(20, int(cand_by_sku[sid].get("available") or 1)))
        it["quantity"] = _safe_qty(it.get("quantity"), max_avail)

    def _total() -> int:
        return sum(
            int(cand_by_sku[str(it["skuId"])]["priceCent"]) * int(it["quantity"])
            for it in items
        )

    if _total() <= eff_budget:
        parsed_lock = dict(parsed_lock, items=items)
        return parsed_lock, aliases

    # Step 1: 优先调减多件商品的件数（保留同一 skuId，零替换副作用）
    for _ in range(40):
        if _total() <= eff_budget:
            break
        multi_candidates = [it for it in items if int(it["quantity"]) > 1]
        if not multi_candidates:
            break
        target = max(
            multi_candidates,
            key=lambda x: int(cand_by_sku[str(x["skuId"])]["priceCent"]),
        )
        target["quantity"] = int(target["quantity"]) - 1

    # Step 2: 若全部 qty=1 仍微超预算（如挑了多连包），优先换同标题单件规格或同品类更低价现货
    if _total() > eff_budget:
        used_skus = {str(it["skuId"]) for it in items}
        order_idx = sorted(
            range(len(items)),
            key=lambda i: int(cand_by_sku[str(items[i]["skuId"])]["priceCent"]),
            reverse=True,
        )
        for idx in order_idx:
            if _total() <= eff_budget:
                break
            old_sku = str(items[idx]["skuId"])
            old_cand = cand_by_sku[old_sku]
            old_price = int(old_cand["priceCent"])
            qty = int(items[idx]["quantity"])
            other_cost = _total() - old_price * qty
            max_unit_budget = (eff_budget - other_cost) // max(1, qty)
            if max_unit_budget <= 0:
                continue
            old_title = str(old_cand.get("title") or "").strip()
            old_cat = str(old_cand.get("categoryCode") or "").strip()

            same_title_alts = [
                c
                for c in valid_cands
                if str(c["skuId"]) not in used_skus
                and old_title
                and str(c.get("title") or "").strip() == old_title
                and int(c["priceCent"]) <= max_unit_budget
            ]
            chosen_alt: dict[str, Any] | None = None
            if same_title_alts:
                chosen_alt = max(same_title_alts, key=lambda c: int(c["priceCent"]))
            elif old_cat:
                same_cat_alts = [
                    c
                    for c in valid_cands
                    if str(c["skuId"]) not in used_skus
                    and str(c.get("categoryCode") or "").strip() == old_cat
                    and int(c["priceCent"]) <= max_unit_budget
                ]
                if same_cat_alts:
                    chosen_alt = max(same_cat_alts, key=lambda c: int(c["priceCent"]))

            if chosen_alt is not None:
                new_sku = str(chosen_alt["skuId"])
                used_skus.discard(old_sku)
                used_skus.add(new_sku)
                items[idx]["skuId"] = new_sku
                aliases[old_sku] = (old_cand, chosen_alt)

    # Step 3: 若多项组合仍超预算，不再静默 pop 造成正文与锁定快照不一致，
    # 交由权威复验返回明确反馈让模型诚实重选组合。
    return dict(parsed_lock, items=items), aliases

