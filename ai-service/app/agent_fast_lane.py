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
from .iui_authority_guard import _nfkc_with_index_map, sanitize_prose_with_authority
from .provider_stream import AgentStreamChunk
from .stream_security import StreamSecurityBuffer

logger = logging.getLogger(__name__)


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
    ("饮料", ("饮料", "饮品", "无糖茶", "气泡水", "苏打水", "茶饮", "乌龙茶", "绿茶", "红茶", "矿泉水", "功能饮料", "果汁", "奶茶", "可乐", "雪碧")),
    ("零食", ("零食", "薯片", "坚果", "饼干", "糖果", "巧克力", "辣条", "卤味", "肉干", "锅巴", "小食", "点心")),
    ("咖啡", ("咖啡", "美式", "拿铁", "冷萃", "速溶")),
    ("乳制品", ("牛奶", "酸奶", "纯奶", "燕麦奶", "豆奶")),
    ("速食", ("泡面", "方便面", "自热", "面包", "吐司", "火腿肠", "八宝粥", "燕麦", "代餐", "夜宵")),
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

_PRELOCK_YUAN_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:元|块)(以内|以下|左右|预算|内)?")
_PRELOCK_TRIGGER_RE = re.compile(
    r"¥\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:元|块)(?:以内|以下|左右|预算|内)?|库存\s*:?\s*\d+|仅剩\s*\d+\s*[件瓶包份个]?"
)
_PROSE_TRAILING_PARTIAL_RE = re.compile(
    r"(?:"
    r"¥\s*\d*(?:\.\d*)?(?:\s*/\s*[A-Za-z0-9\u4e00-\u9fa5]*|\s+)?"
    r"|\d+(?:\.\d*)?\s*(?:[元块](?:以[内下]?|左[右]?|预[算]?|内|\s*/\s*[A-Za-z0-9\u4e00-\u9fa5]*)?|/\s*[A-Za-z0-9\u4e00-\u9fa5]*)?"
    r"|库(?:存\s*:?\s*\d*)?"
    r"|仅(?:剩\s*\d*\s*[件瓶包份个]?)?"
    r")$"
)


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
    (so split tokens like `"¥9"` + `"9.00"`, `"9.9 "` + `"元"`, `"¥１"` + `"２"`, `"库存 "` + `"999"`
    never slip through chunk boundaries).
    """

    def __init__(self, authority: dict[str, Any] | None, *, user_budget_cent: int | None = None) -> None:
        self._authority = authority
        self._user_budget_cent = user_budget_cent
        self._buf = ""

    def set_authority(self, authority: dict[str, Any] | None) -> None:
        self._authority = authority

    def feed(self, text: str) -> str:
        if not text:
            return ""
        self._buf += text
        norm, idx_map = _nfkc_with_index_map(self._buf)
        m = _PROSE_TRAILING_PARTIAL_RE.search(norm)
        if m is not None and m.start() < len(idx_map):
            split_orig = idx_map[m.start()]
            ready = self._buf[:split_orig]
            self._buf = self._buf[split_orig:]
        else:
            ready = self._buf
            self._buf = ""
        if not ready:
            return ""
        return sanitize_prose_with_authority(ready, self._authority, user_budget_cent=self._user_budget_cent)

    def flush(self) -> str:
        if not self._buf:
            return ""
        rem = self._buf
        self._buf = ""
        return sanitize_prose_with_authority(rem, self._authority, user_budget_cent=self._user_budget_cent)


class _PreLockLeadShield:
    """单轮快锁 `# @lock` 通过前的机械价格/库存护栏（NFKC 归一化）：
    - 无金额/库存的开场导语零缓冲直出；
    - 仅当 `user_budget_cent` 已知且数字严格匹配时放行“30元以内/预算/左右”类用户回显短语；
    - 其余未核验金额/库存字面量（含全角 `¥１２`、`９.９ 元`、`仅剩 88 件`）暂扣至 `LOCKED` 后经
      `sanitize_prose_with_authority` 脱敏释放，失败回退时整段丢弃。
    """

    def __init__(self, *, user_budget_cent: int | None) -> None:
        self._user_budget_cent = user_budget_cent if isinstance(user_budget_cent, int) and user_budget_cent > 0 else None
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
        full = m.group(0)
        if full.startswith(("¥", "库存", "仅剩")):
            return False
        ym = _PRELOCK_YUAN_RE.fullmatch(full)
        return bool(ym is not None and self._is_echoed_user_budget(ym.group(1), ym.group(2)))

    def has_held(self) -> bool:
        return bool(self._held_parts)

    def feed(self, text: str) -> str:
        if not text:
            return ""
        if self._held_parts:
            self._held_parts.append(text)
            return ""
        buf = self._pending + text
        self._pending = ""
        norm, idx_map = _nfkc_with_index_map(buf)
        safe_out: list[str] = []
        norm_pos = 0
        orig_pos = 0
        while norm_pos < len(norm):
            m = _PRELOCK_TRIGGER_RE.search(norm, norm_pos)
            if m is None:
                break
            orig_start = idx_map[m.start()]
            orig_end = idx_map[m.end() - 1] + 1
            if self._is_allowed_match(m):
                safe_out.append(buf[orig_pos:orig_end])
                norm_pos = m.end()
                orig_pos = orig_end
                continue
            if not m.group(0).startswith(("¥", "库存", "仅剩")):
                ym = _PRELOCK_YUAN_RE.fullmatch(m.group(0))
                if ym is not None and not ym.group(2) and norm[m.end() :] in ("", "以", "左", "预"):
                    safe_out.append(buf[orig_pos:orig_start])
                    self._pending = buf[orig_start:]
                    return "".join(safe_out)
            safe_out.append(buf[orig_pos:orig_start])
            self._held_parts.append(buf[orig_start:])
            return "".join(safe_out)

        tail_norm = norm[norm_pos:]
        pm = _PROSE_TRAILING_PARTIAL_RE.search(tail_norm)
        if pm is not None and (norm_pos + pm.start()) < len(idx_map):
            split_orig = idx_map[norm_pos + pm.start()]
            safe_out.append(buf[orig_pos:split_orig])
            self._pending = buf[split_orig:]
        else:
            safe_out.append(buf[orig_pos:])
        return "".join(safe_out)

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
        norm, idx_map = _nfkc_with_index_map(rem)
        m = _PRELOCK_TRIGGER_RE.search(norm)
        if m is not None and not self._is_allowed_match(m):
            split_orig = idx_map[m.start()]
            self._held_parts.append(rem[split_orig:])
            return rem[:split_orig]
        return rem

    def release_with_authority(self, authority: dict[str, Any]) -> str:
        held = (self._pending + "".join(self._held_parts)) if (self._pending or self._held_parts) else ""
        self._pending = ""
        self._held_parts.clear()
        if not held:
            return ""
        return sanitize_prose_with_authority(held, authority, user_budget_cent=self._user_budget_cent)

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
    if any(k in q for k in _FAST_LOCK_ORDER_HINTS) or any(k in q for k in _FAST_LOCK_POLICY_HINTS):
        return False
    has_buy = any(k in q for k in _PREFETCH_BUY_HINTS) or any(k in q for k in _FAST_LOCK_EXTRA_BUY_HINTS)
    has_cat = any(kw in q for _, kws in _PREFETCH_CATEGORY_GROUPS for kw in kws)
    has_budget = _extract_budget_cent(q) is not None
    return bool(has_buy or has_cat or has_budget)


def _compact_prefetch_items(raw_items: list[dict[str, Any]], *, max_items: int = 16) -> list[dict[str, Any]]:
    compact: list[dict[str, Any]] = []
    seen_skus: set[str] = set()
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        sku_id = str(it.get("skuId") or "").strip()
        if not sku_id or sku_id in seen_skus:
            continue
        seen_skus.add(sku_id)
        entry: dict[str, Any] = {
            "skuId": sku_id,
            "title": it.get("title") or "",
            "specKey": it.get("specKey") or "",
            "priceCent": it.get("priceCent"),
            "priceYuan": it.get("priceYuan") or (
                f"¥{int(it['priceCent']) / 100:.2f}" if isinstance(it.get("priceCent"), int) else ""
            ),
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


class SinglePassFastLockRunner:
    """Wave 3 单轮 `# @lock` 并发流式快通道执行器（无嵌套 nonlocal 闭包）。"""

    def __init__(
        self,
        *,
        provider: Any,
        execute_tool: Callable[[dict[str, Any]], tuple[dict[str, Any], dict[str, Any], dict[str, Any]]],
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

        self.splitter = _iui_mod.SingleStreamInterleavedSplitter()
        self.lead_shield = _PreLockLeadShield(user_budget_cent=user_budget_cent)
        self.lead_prose_gate = StreamingProseAuthorityGate(None, user_budget_cent=user_budget_cent)
        self.tail_prose_gate = StreamingProseAuthorityGate(None, user_budget_cent=user_budget_cent)
        self.lead_sec = StreamSecurityBuffer(non_public_titles=non_public_titles, lookahead_chars=32, lookahead_max_bytes=128)
        self.tail_sec = StreamSecurityBuffer(non_public_titles=non_public_titles, lookahead_chars=32, lookahead_max_bytes=128)
        self.lead_parts: list[str] = []
        self.tail_parts: list[str] = []
        self.lead_flushed = False
        self.tail_started = False
        self.held_ui_lines: list[str] = []
        self.var_sku_overrides: dict[str, str] = {}
        self.price_var_overrides: dict[str, str] = {}
        self.emitted_openui_chunks: list[str] = []
        self.pending_ui: list[str] = []
        self.fast_start = time.perf_counter()
        self.last_push_mono = self.fast_start
        self.stream_frames = 0
        self.ui_seen = False
        self.ui_finalized = False
        self.ui_done_mono: float | None = None
        self.lock_future: Any = None
        self.lock_resolved = False
        self.lock_failed = False
        self.lock_feedback = ""
        self.fallback_triggered = False
        self.finalize_locked_only = False
        self.aborted_or_cancelled = False
        self.security_aborted = False
        self.locked_draft: dict[str, Any] | None = None
        self.authority: dict[str, Any] | None = None
        self.msg_id = ""
        self.hotpatched_lines: list[str] = []
        self.final_openui = ""
        self.tool_trace: list[dict[str, Any]] = []
        self.tool_calls_delta = 0
        self.truth_lock_ms_delta = 0.0
        self.skeleton_emitted_ms: int | None = None
        self.compile_first_frame_ms: int | None = None
        self.e2e_first_frame_ms: int | None = None
        self.lock_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="agent-fast-lock")

    def _emit_lead_sec(self, raw_safe: str) -> bool:
        if not raw_safe:
            return True
        safe_piece = self.lead_sec.feed(raw_safe)
        if self.lead_sec.aborted:
            return False
        if safe_piece:
            self.lead_parts.append(safe_piece)
            self.answer_parts.append(safe_piece)
            self.emit("answer_delta", {"text": safe_piece})
        return True

    def _feed_lead(self, text: str) -> bool:
        if not text:
            return True
        if self.lock_resolved and not self.lock_failed:
            sanitized = self.lead_prose_gate.feed(text)
            return self._emit_lead_sec(sanitized) if sanitized else True
        guarded = self.lead_shield.feed(text)
        return self._emit_lead_sec(guarded) if guarded else True

    def _flush_lead(self, *, force_finalize_sec: bool = False) -> bool:
        if self.lead_flushed:
            return not self.lead_sec.aborted
        safe_rem = self.lead_shield.flush_safe_at_ui_start()
        if safe_rem and not self._emit_lead_sec(safe_rem):
            return False
        if self.lead_shield.has_held() and not force_finalize_sec:
            return not self.lead_sec.aborted
        gate_rem = self.lead_prose_gate.flush()
        if gate_rem and not self._emit_lead_sec(gate_rem):
            return False
        self.lead_flushed = True
        rem = self.lead_sec.finalize()
        if self.lead_sec.aborted:
            return False
        if rem:
            self.lead_parts.append(rem)
            self.answer_parts.append(rem)
            self.emit("answer_delta", {"text": rem})
        return True

    def _release_held_lead(self) -> bool:
        if self.lead_shield.has_held():
            assert self.authority is not None
            released = self.lead_shield.release_with_authority(self.authority)
            if released and not self._emit_lead_sec(released):
                return False
        if not self.lead_flushed:
            gate_rem = self.lead_prose_gate.flush()
            if gate_rem and not self._emit_lead_sec(gate_rem):
                return False
            self.lead_flushed = True
            rem = self.lead_sec.finalize()
            if self.lead_sec.aborted:
                return False
            if rem:
                self.lead_parts.append(rem)
                self.answer_parts.append(rem)
                self.emit("answer_delta", {"text": rem})
        return True

    def _emit_tail_piece(self, sanitized: str) -> bool:
        if not sanitized:
            return True
        if not self.tail_started:
            trimmed = sanitized.lstrip()
            if not trimmed:
                return True
            self.tail_started = True
            existing = "".join(self.answer_parts)
            if existing.strip():
                sep = "" if existing.endswith("\n\n") else ("\n" if existing.endswith("\n") else "\n\n")
                if sep:
                    self.answer_parts.append(sep)
                    self.emit("answer_delta", {"text": sep})
            sanitized = trimmed
        safe_piece = self.tail_sec.feed(sanitized)
        if self.tail_sec.aborted:
            return False
        if safe_piece:
            self.tail_parts.append(safe_piece)
            self.answer_parts.append(safe_piece)
            self.emit("answer_delta", {"text": safe_piece})
        return True

    def _feed_tail(self, text: str) -> bool:
        if not text:
            return True
        if not self.tail_started:
            text = text.lstrip()
            if not text:
                return True
        sanitized = self.tail_prose_gate.feed(text)
        return self._emit_tail_piece(sanitized) if sanitized else True

    def _flush_tail(self) -> bool:
        gate_rem = self.tail_prose_gate.flush()
        if gate_rem and not self._emit_tail_piece(gate_rem):
            return False
        rem = self.tail_sec.finalize()
        if self.tail_sec.aborted:
            return False
        if rem:
            self.tail_parts.append(rem)
            self.answer_parts.append(rem)
            self.emit("answer_delta", {"text": rem})
        return True

    def _flush_openui(self, is_final: bool) -> None:
        if not self.lock_resolved or self.lock_failed or self.authority is None or self.locked_draft is None:
            return
        delta_chunk = "".join(self.pending_ui)
        self.pending_ui.clear()
        if delta_chunk:
            self.emitted_openui_chunks.append(delta_chunk)
        now_mono = time.perf_counter()
        self.last_push_mono = now_mono
        if is_final:
            self.ui_finalized = True
            self.ui_done_mono = now_mono
        full_openui = "".join(self.emitted_openui_chunks)
        if not full_openui.strip() or not _iui_mod.has_valid_openui_root(full_openui):
            return
        if self.stream_frames == 0:
            self.stream_frames = 1
            if self.compile_first_frame_ms is None:
                self.compile_first_frame_ms = round((now_mono - self.fast_start) * 1000)
            if self.e2e_first_frame_ms is None:
                self.e2e_first_frame_ms = round((now_mono - self.started) * 1000)
            if self.skeleton_emitted_ms is None:
                self.skeleton_emitted_ms = self.e2e_first_frame_ms
            self.emit("artifact_delta", {
                "draftId": self.locked_draft.get("draftId"),
                "artifactType": "intelligent_ui",
                "payload": {
                    "protocolVersion": "openui-lang-v1",
                    "format": "openui-lang",
                    "openui": full_openui,
                    "messageId": self.msg_id,
                    "conversationId": self.conversation_id,
                    "draftId": self.authority["draftId"],
                    "draftHash": self.authority["draftHash"],
                    "authority": self.authority,
                    "lockedDraft": self.locked_draft,
                    "skeleton": False,
                    "streaming": True,
                    "leadMarkdown": "".join(self.lead_parts).strip(),
                },
            })
        elif delta_chunk:
            self.stream_frames += 1
            self.emit("artifact_delta", {
                "draftId": self.locked_draft.get("draftId"),
                "artifactType": "intelligent_ui",
                "payload": {
                    "protocolVersion": "openui-lang-v1",
                    "format": "openui-lang",
                    "openuiDelta": delta_chunk,
                    "messageId": self.msg_id,
                    "conversationId": self.conversation_id,
                    "draftId": self.authority["draftId"],
                    "draftHash": self.authority["draftHash"],
                    "skeleton": False,
                    "streaming": True,
                },
            })

    def _harvest_fast_lock(self, wait: bool) -> bool:
        if self.lock_resolved:
            return not self.lock_failed
        if self.lock_future is None or (not wait and not self.lock_future.done()):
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
                        _call, result, trace_entry = self.lock_future.result(timeout=min(0.05, rem))
                        break
                    except FuturesTimeoutError:
                        continue
            else:
                _call, result, trace_entry = self.lock_future.result(timeout=0)
        except AgentTurnCancelled:
            raise
        except Exception as exc:
            logger.warning("fast_lock_rpc_failed error_type=%s", exc.__class__.__name__)
            self.lock_resolved = True
            self.lock_failed = True
            self.lock_feedback = "实时锁价超时或服务暂时不可用"
            self.lead_shield.discard()
            self.held_ui_lines.clear()
            return False

        self.tool_trace.append(trace_entry)
        self.tool_calls_delta += 1
        self.truth_lock_ms_delta += float(trace_entry.get("durationMs") or 0.0)
        if isinstance(result, dict) and result.get("status") == "LOCKED" and isinstance(result.get("draft"), dict):
            cand_draft = result["draft"]
            cand_auth = _iui_mod.build_authority_from_locked_draft(cand_draft)
            if cand_auth.get("items"):
                self.locked_draft = cand_draft
                self.authority = cand_auth
                self.lead_prose_gate.set_authority(cand_auth)
                self.tail_prose_gate.set_authority(cand_auth)
                draft_id_str = str(cand_auth.get("draftId") or cand_draft.get("draftId") or "draft")
                self.msg_id = f"iui-{draft_id_str[:16]}"
                self.lock_resolved = True
                if not self._release_held_lead():
                    self.security_aborted = True
                    self.held_ui_lines.clear()
                    return False
                joined_held = "".join(self.held_ui_lines)
                self.var_sku_overrides.update(_iui_mod._collect_campus_row_var_bindings(joined_held))
                self.price_var_overrides.update(
                    _iui_mod._collect_numeric_price_assignments(joined_held, excluded_vars=set(self.var_sku_overrides))
                )
                for held in self.held_ui_lines:
                    self.pending_ui.append(
                        _iui_mod.enforce_authoritative_campus_rows(
                            held,
                            self.authority,
                            var_sku_overrides=self.var_sku_overrides,
                            price_var_overrides=self.price_var_overrides,
                        )
                    )
                self.held_ui_lines.clear()
                self._flush_openui(is_final=False)
                return True
        self.lock_resolved = True
        self.lock_failed = True
        self.lock_feedback = str(
            (result or {}).get("feedbackMessage")
            or (result or {}).get("error")
            or "部分商品未通过实时库存或预算复验"
        )
        self.lead_shield.discard()
        self.held_ui_lines.clear()
        return False

    def _finalize_ui(self) -> None:
        if not self.lock_resolved or self.lock_failed or self.authority is None or self.locked_draft is None:
            return
        self._flush_openui(is_final=True)
        raw_full = "".join(self.emitted_openui_chunks)
        patched_code, cur_patched_lines = _iui_mod.verify_and_hotpatch_openui_program(
            raw_full,
            self.authority,
            var_sku_overrides=self.var_sku_overrides,
            price_var_overrides=self.price_var_overrides,
        )
        self.hotpatched_lines = cur_patched_lines
        self.final_openui = patched_code.strip()
        if self.hotpatched_lines and _iui_mod.has_valid_openui_root(self.final_openui):
            self.stream_frames += 1
            self.emit("artifact_delta", {
                "draftId": self.locked_draft.get("draftId"),
                "artifactType": "intelligent_ui",
                "payload": {
                    "protocolVersion": "openui-lang-v1",
                    "format": "openui-lang",
                    "openui": self.final_openui,
                    "hotpatched": True,
                    "hotpatchedCount": len(self.hotpatched_lines),
                    "messageId": self.msg_id,
                    "conversationId": self.conversation_id,
                    "draftId": self.authority["draftId"],
                    "draftHash": self.authority["draftHash"],
                    "skeleton": False,
                    "streaming": True,
                    "leadMarkdown": "".join(self.lead_parts).strip(),
                },
            })

    def _handle_events(self, ev_list: list[tuple[str, str]]) -> bool:
        for kind, piece in ev_list:
            if kind == "tool_fallback":
                if (
                    self.lock_resolved
                    and not self.lock_failed
                    and self.stream_frames > 0
                    and self.locked_draft is not None
                    and self.authority is not None
                ):
                    self.finalize_locked_only = True
                else:
                    self.fallback_triggered = True
                    self.lead_shield.discard()
                    self.held_ui_lines.clear()
                return False
            if kind == "lead_md":
                if not self._feed_lead(piece):
                    self.security_aborted = True
                    return False
            elif kind == "ui_chunk":
                if not self._flush_lead():
                    self.security_aborted = True
                    return False
                if not piece:
                    continue
                self.ui_seen = True
                if self.lock_future is None:
                    parsed_lock = _iui_mod.parse_fast_lock_directive(piece)
                    if parsed_lock is not None:
                        if self.user_budget_cent is not None and self.user_budget_cent > 0:
                            model_bc = parsed_lock.get("budgetCent")
                            parsed_lock["budgetCent"] = min(self.user_budget_cent, model_bc) if (isinstance(model_bc, int) and model_bc > 0) else self.user_budget_cent
                        for lock_it in parsed_lock.get("items") or []:
                            if isinstance(lock_it, dict) and not str(lock_it.get("reason") or "").strip():
                                lock_it["reason"] = "校内现货优选"
                        lock_call = {
                            "id": "fast_lock_1",
                            "type": "function",
                            "function": {
                                "name": "commit_recommendation_draft",
                                "arguments": json.dumps(parsed_lock, ensure_ascii=False, separators=(",", ":")),
                            },
                        }
                        ctx_copy = contextvars.copy_context()
                        self.lock_future = self.lock_pool.submit(ctx_copy.run, self.execute_tool, lock_call)
                if self.lock_future is not None and not self.lock_resolved and self.lock_future.done():
                    self._harvest_fast_lock(wait=False)
                    if self.security_aborted:
                        return False
                    if self.lock_failed:
                        self.fallback_triggered = True
                        return False
                if not self.lock_resolved:
                    self.held_ui_lines.append(piece)
                else:
                    assert self.authority is not None
                    self.var_sku_overrides.update(_iui_mod._collect_campus_row_var_bindings(piece))
                    self.price_var_overrides.update(
                        _iui_mod._collect_numeric_price_assignments(piece, excluded_vars=set(self.var_sku_overrides))
                    )
                    rewritten = _iui_mod.enforce_authoritative_campus_rows(
                        piece,
                        self.authority,
                        var_sku_overrides=self.var_sku_overrides,
                        price_var_overrides=self.price_var_overrides,
                    )
                    self.pending_ui.append(rewritten)
                    now_mono = time.perf_counter()
                    if (now_mono - self.last_push_mono >= 0.035) or ("\n" in rewritten and len(self.pending_ui) >= 2):
                        self._flush_openui(is_final=False)
            elif kind == "ui_end":
                if not self._flush_lead():
                    self.security_aborted = True
                    return False
                if self.lock_future is None:
                    self.lead_shield.discard()
                    self.held_ui_lines.clear()
                    self.fallback_triggered = True
                    return False
                if not self.lock_resolved:
                    self._harvest_fast_lock(wait=True)
                    if self.security_aborted:
                        return False
                if self.lock_failed or self.authority is None or self.locked_draft is None:
                    self.lead_shield.discard()
                    self.held_ui_lines.clear()
                    self.fallback_triggered = True
                    return False
                self._finalize_ui()
            elif kind == "tail_md":
                if not self._flush_lead(force_finalize_sec=True):
                    self.security_aborted = True
                    return False
                if not self._feed_tail(piece):
                    self.security_aborted = True
                    return False
        return True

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
                        cancel_check=(self.cancel_event.is_set if self.cancel_event is not None else None),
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
                                self.lock_resolved
                                and not self.lock_failed
                                and self.stream_frames > 0
                                and self.locked_draft is not None
                                and self.authority is not None
                            ):
                                self.finalize_locked_only = True
                            else:
                                self.fallback_triggered = True
                                self.lead_shield.discard()
                                self.held_ui_lines.clear()
                            break
                        elif chunk.kind == "content":
                            if not self._handle_events(self.splitter.feed(chunk.text)):
                                break
                elif hasattr(self.provider, "stream_complete"):
                    fast_stream_iter = self.provider.stream_complete(
                        self.fast_messages[0]["content"],
                        {"question": self.question, "candidates": self.compact_items},
                        json_mode=False,
                    )
                    for tok in fast_stream_iter:
                        self.check_cancel_and_deadline(self.cancel_event)
                        if tok and not self._handle_events(self.splitter.feed(tok)):
                            break
            except ValueError as stream_val_err:
                if not (
                    self.ui_seen
                    and self.lock_resolved
                    and not self.lock_failed
                    and ("length" in str(stream_val_err) or "超限" in str(stream_val_err))
                ):
                    self.aborted_or_cancelled = True
                    raise
            except BaseException:
                self.aborted_or_cancelled = True
                raise

            if not self.security_aborted and not self.fallback_triggered and not self.finalize_locked_only:
                self._handle_events(self.splitter.finalize())
            if self.finalize_locked_only and not self.security_aborted:
                if not self.ui_finalized:
                    self._finalize_ui()
                if not _iui_mod.has_valid_openui_root(self.final_openui or "".join(self.emitted_openui_chunks)):
                    if self.locked_draft is not None and self.authority is not None:
                        self.emit("artifact_delta", {
                            "draftId": self.locked_draft.get("draftId"),
                            "artifactType": "intelligent_ui",
                            "payload": {
                                "protocolVersion": "openui-lang-v1",
                                "format": "openui-lang",
                                "openui": "",
                                "reset": True,
                                "messageId": self.msg_id,
                                "conversationId": self.conversation_id,
                                "draftId": self.authority["draftId"],
                                "draftHash": self.authority["draftHash"],
                                "skeleton": False,
                                "streaming": False,
                            },
                        })
                    self.finalize_locked_only = False
                    self.fallback_triggered = True
                    self.lead_shield.discard()
                    self.held_ui_lines.clear()
            if not self.security_aborted and not self.fallback_triggered and not self.finalize_locked_only:
                if not self._flush_lead(force_finalize_sec=True) or not self._flush_tail():
                    self.security_aborted = True
            if (
                not self.security_aborted
                and not self.fallback_triggered
                and not self.finalize_locked_only
                and self.ui_seen
                and not self.ui_finalized
            ):
                self._handle_events([("ui_end", "")])
            if self.fallback_triggered:
                self.lead_shield.discard()
        finally:
            if fast_stream_iter is not None and hasattr(fast_stream_iter, "close"):
                try:
                    fast_stream_iter.close()
                except Exception:
                    pass
            should_abort_pool = (
                self.aborted_or_cancelled
                or self.security_aborted
                or self.fallback_triggered
                or (self.cancel_event is not None and self.cancel_event.is_set())
            )
            if should_abort_pool:
                if self.lock_future is not None:
                    self.lock_future.cancel()
                self.lock_pool.shutdown(wait=False, cancel_futures=True)
            else:
                self.lock_pool.shutdown(wait=True)

        outcome = FastLockOutcome(
            tool_trace=self.tool_trace,
            tool_calls_delta=self.tool_calls_delta,
            truth_lock_ms_delta=self.truth_lock_ms_delta,
            lock_failed=self.lock_failed,
            lock_feedback=self.lock_feedback,
            skeleton_emitted_ms=self.skeleton_emitted_ms,
        )
        if self.lead_sec.aborted or self.tail_sec.aborted:
            outcome.security_aborted = True
            outcome.abort_reason = self.lead_sec.abort_reason or self.tail_sec.abort_reason
            return outcome

        if (
            not self.security_aborted
            and not self.fallback_triggered
            and self.lock_resolved
            and not self.lock_failed
            and self.locked_draft is not None
            and self.authority is not None
            and self.ui_seen
            and _iui_mod.has_valid_openui_root(self.final_openui or "".join(self.emitted_openui_chunks))
        ):
            fast_elapsed_ms = round((time.perf_counter() - self.fast_start) * 1000)
            done_mono = self.ui_done_mono or time.perf_counter()
            compile_total_ms = round((done_mono - self.fast_start) * 1000)
            compile_first_ms = self.compile_first_frame_ms if self.compile_first_frame_ms is not None else compile_total_ms
            e2e_first_ms = self.e2e_first_frame_ms if self.e2e_first_frame_ms is not None else round((done_mono - self.started) * 1000)
            openui_final_str = (self.final_openui or "".join(self.emitted_openui_chunks)).strip()
            outcome.succeeded = True
            outcome.locked_draft = self.locked_draft
            outcome.final_prose_ms = fast_elapsed_ms
            outcome.iui_compile_first_frame_ms = compile_first_ms
            outcome.iui_compile_total_ms = compile_total_ms
            outcome.e2e_iui_first_frame_ms = e2e_first_ms
            outcome.iui_artifact = {
                "draftId": self.locked_draft.get("draftId"),
                "artifactType": "intelligent_ui",
                "payload": {
                    "protocolVersion": "openui-lang-v1",
                    "format": "openui-lang",
                    "openui": openui_final_str,
                    "messageId": self.msg_id,
                    "conversationId": self.conversation_id,
                    "draftId": self.authority["draftId"],
                    "draftHash": self.authority["draftHash"],
                    "authority": self.authority,
                    "lockedDraft": self.locked_draft,
                    "skeleton": False,
                    "streaming": False,
                    "leadMarkdown": "".join(self.lead_parts).strip(),
                    "tailMarkdown": "".join(self.tail_parts).strip(),
                    "telemetry": {
                        "ttfpMs": compile_first_ms,
                        "totalMs": compile_total_ms,
                        "streamFrames": self.stream_frames,
                        "firstCompileOk": True,
                        "repaired": False,
                        "hotpatched": bool(self.hotpatched_lines),
                        "hotpatchedCount": len(self.hotpatched_lines),
                        "singlePassFastLock": True,
                        "executesModelJs": False,
                    },
                },
            }
            return outcome

        self.held_ui_lines.clear()
        return outcome
