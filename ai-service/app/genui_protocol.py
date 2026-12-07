"""GenUI-X 流式协议解析器、安全归一化器与确定性 UI 合成器。

职责边界：
1. 维护严格组件白名单（L1/L2/L3）、动作白名单、原型污染黑名单及权威交易属性剥离清单。
2. 提供增量 UTF-8 按行解析器 `IncrementalGenUiParser`，支持 GenUI Compact Tagged-DSL 与 JSONL 回退，
   内置自动容错归一化、XSS/URL/引用/节点容量防线，逐行实时产出扁平 `ui_patch` 原子操作。
3. 提供 `synthesize_grounded_genui_ops`，在首包预览与终态核验阶段基于真实 SKU 报价与授权引用
   确定性合成高质量 GenUI 界面，确保 `commitReady=False` 与数据模型权威分离。
"""
from __future__ import annotations

import codecs
from collections import deque
from collections.abc import Iterable, Mapping, Sequence
import json
import re
from typing import Any

# L1 基础排版与文本原语（12）
_L1_COMPONENTS = (
    "Text",
    "Markdown",
    "Heading",
    "Row",
    "Column",
    "Stack",
    "Grid",
    "Card",
    "Divider",
    "Caption",
    "Spacer",
    "ResponsiveBox",
)

# L2 通用展示、图表与表单组件（13）
_L2_COMPONENTS = (
    "Image",
    "MediaText",
    "Carousel",
    "DataTable",
    "Chart",
    "Metric",
    "Timeline",
    "Slider",
    "RadioGroup",
    "CheckboxGroup",
    "DynamicForm",
    "Calculator",
    "EvidenceCitation",
)

# L3 校园智能导购业务领域组件（10）
_L3_COMPONENTS = (
    "ProductCard",
    "ProductList",
    "ProductComparison",
    "BudgetChart",
    "ShoppingPlan",
    "ShoppingChecklist",
    "ClarificationForm",
    "SceneAnalysis",
    "ProposalConfirmation",
    "ActionBar",
)

ALLOWED_COMPONENTS: frozenset[str] = frozenset(_L1_COMPONENTS + _L2_COMPONENTS + _L3_COMPONENTS)

ALLOWED_ACTIONS: frozenset[str] = frozenset(
    {
        "toggle_sku",
        "confirm_proposal",
        "reject_proposal",
        "clarify_submit",
        "refine_query",
        "open_product",
        "open_cart",
        "open_orders",
        "copy_text",
    }
)

FORBIDDEN_KEYS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})

STRIPPED_AUTHORITY_PROPS: frozenset[str] = frozenset(
    {
        "priceCent",
        "price",
        "available",
        "stock",
        "quoteVersion",
        "merchantName",
        "imageUrl",
        "commitReady",
    }
)

_STRIPPED_AUTHORITY_NORMALIZED: frozenset[str] = frozenset(
    {k.lower() for k in STRIPPED_AUTHORITY_PROPS}
    | {"price_cent", "quote_version", "merchant_name", "image_url", "commit_ready"}
)

DEFAULT_MAX_NODES = 2000
DEFAULT_MAX_DEPTH = 16
DEFAULT_MAX_PROPS = 32
DEFAULT_MAX_STRING_LEN = 2048
DEFAULT_MAX_LINE_BYTES = 65_536

_CONTROL_OR_SURROGATE_RE = re.compile(
    r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff\ufeff\u200b\u200c\u200d\u202a-\u202e\u2066-\u2069]"
)
_NODE_ID_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$")
_PROP_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")
_DSL_ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_.:-]{0,127})\s*=\s*([A-Za-z_][A-Za-z0-9_-]*)(.*)$")
_DSL_PAREN_RE = re.compile(r"^\((.*)\)\s*$")
_TRAILING_COMMA_IN_JSON_RE = re.compile(r",\s*([}\]])")

_URL_PROP_KEYS: frozenset[str] = frozenset(
    {"src", "href", "url", "link", "image", "avatar", "iconurl", "poster", "actionurl"}
)
_ACTION_PROP_KEYS: frozenset[str] = frozenset({"action", "actiontype", "onaction", "onclick", "actions"})
_TEXT_PROP_KEYS: frozenset[str] = frozenset(
    {"text", "markdown", "content", "title", "subtitle", "label", "caption", "description", "reason", "summary", "placeholder"}
)

_XSS_SCRIPT_BLOCK_RE = re.compile(r"(?is)<\s*script\b[^>]*>[\s\S]*?(?:<\s*/\s*script\s*>|$)")
_XSS_DANGEROUS_TAG_RE = re.compile(
    r"(?is)<\s*/?\s*(?:script|iframe|object|embed|form|svg|math|style|link|meta|base)\b[^>]*>"
)
_XSS_EVENT_ATTR_TAG_RE = re.compile(r"(?is)<[^>]*\bon[a-z]{2,20}\s*=[^>]*>")
_XSS_EVENT_ATTR_RE = re.compile(r"""(?is)\bon[a-z]{2,20}\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""")
_XSS_SCHEME_RE = re.compile(r"(?is)(?:javascript|vbscript)\s*:[^\s\"'<>]*|data\s*:\s*text/html[^\s\"'<>]*")
_XSS_DETECT_RE = re.compile(
    r"(?is)<\s*/?\s*(?:script|iframe|object|embed|form|svg|math|style|link|meta|base)\b"
    r"|\bon[a-z]{2,20}\s*="
    r"|(?:javascript|vbscript)\s*:"
    r"|data\s*:\s*text/html"
)


def _build_component_aliases() -> dict[str, str]:
    aliases: dict[str, str] = {}
    for comp in ALLOWED_COMPONENTS:
        aliases[comp.lower()] = comp
        snake = re.sub(r"(?<!^)(?=[A-Z])", "_", comp).lower()
        kebab = snake.replace("_", "-")
        aliases[snake] = comp
        aliases[kebab] = comp
    # 常见 LLM 轻量写法自动归并到合法组件白名单；绝不放行 Script/Iframe 等高危组件
    aliases.update(
        {
            "p": "Text",
            "paragraph": "Text",
            "span": "Text",
            "md": "Markdown",
            "h1": "Heading",
            "h2": "Heading",
            "h3": "Heading",
            "title": "Heading",
            "vbox": "Column",
            "container": "Column",
            "box": "Column",
            "hbox": "Row",
            "img": "Image",
            "hr": "Divider",
            "badge": "Caption",
            "btn": "ActionBar",
            "button": "ActionBar",
            "actions": "ActionBar",
            "table": "DataTable",
            "citation": "EvidenceCitation",
            "checklist": "ShoppingChecklist",
            "plan": "ShoppingPlan",
            "budget": "BudgetChart",
            "compare": "ProductComparison",
            "comparison": "ProductComparison",
            "clarify": "ClarificationForm",
            "confirm": "ProposalConfirmation",
            "analysis": "SceneAnalysis",
        }
    )
    return aliases


_COMPONENT_ALIASES: dict[str, str] = _build_component_aliases()


def normalize_component_name(name: str | None) -> str | None:
    """将模型输出组件名归一化到 `ALLOWED_COMPONENTS`；未知或高危组件返回 None。"""
    if not isinstance(name, str):
        return None
    cleaned = name.strip()
    if not cleaned:
        return None
    if cleaned in ALLOWED_COMPONENTS:
        return cleaned
    return _COMPONENT_ALIASES.get(cleaned.lower())


def is_safe_url(value: str) -> bool:
    """仅允许站内相对路径（单 `/` 开头）或 `https://` 外链，拦截 `javascript:` / `data:` / `vbscript:` / `//`。"""
    if not isinstance(value, str):
        return False
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", value).strip()
    if not cleaned or any(ch.isspace() for ch in cleaned):
        return False
    if cleaned.startswith("/"):
        return not cleaned.startswith("//") and not cleaned.startswith("/\\")
    lower = cleaned.lower()
    if lower.startswith("https://"):
        rest = cleaned[8:]
        host = rest.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
        return bool(host) and "@" not in host
    return False


def _sanitize_string(
    val: str,
    *,
    max_len: int = DEFAULT_MAX_STRING_LEN,
    is_url_prop: bool = False,
) -> tuple[str | None, bool, bool]:
    """清洗单个字符串属性，返回 `(清洗后文本或None, 是否触发XSS拦截, 是否触发URL拦截)`。"""
    cleaned = _CONTROL_OR_SURROGATE_RE.sub("", val)
    if is_url_prop:
        if not is_safe_url(cleaned):
            return None, False, True
        return cleaned.strip()[:max_len], False, False

    xss_hit = bool(_XSS_DETECT_RE.search(cleaned))
    if xss_hit:
        cleaned = _XSS_SCRIPT_BLOCK_RE.sub("", cleaned)
        cleaned = _XSS_EVENT_ATTR_TAG_RE.sub("", cleaned)
        cleaned = _XSS_DANGEROUS_TAG_RE.sub("", cleaned)
        cleaned = _XSS_EVENT_ATTR_RE.sub("", cleaned)
        cleaned = _XSS_SCHEME_RE.sub("", cleaned)
        cleaned = cleaned.strip()
        if not cleaned:
            return None, True, False
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len]
    return cleaned, xss_hit, False


def _normalize_smart_quotes(raw: str) -> str:
    return raw.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")


def _extract_ref_id(value: str, prefix: str) -> str:
    val = value.strip()
    if val.startswith("$"):
        val = val[1:]
    if val.startswith(f"{prefix}:"):
        val = val[len(prefix) + 1 :]
    return val


def _json_safe_pairs_hook(counter: list[int]) -> Any:
    def _hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        out: dict[str, Any] = {}
        for k, v in pairs:
            if k in FORBIDDEN_KEYS:
                counter[0] += 1
                continue
            out[k] = v
        return out

    return _hook


class IncrementalGenUiParser:
    """增量 UTF-8/按行 GenUI Compact Tagged-DSL 与 JSONL 解析器。

    特性：
    - 跨分片 UTF-8 多字节字符零乱码（支持 `bytes` 与 `str` 混合喂入）。
    - 每收到完整换行即实时解析并产出规范 `ui_patch` 操作，无需等待整段流结束。
    - 内置自动归一化与 8 维安全防护：组件白名单、动作白名单、`__proto__`/`constructor`/`prototype` 阻断、
      权威交易字段剥离、URL 白名单、XSS 清洗、悬空引用裁剪、节点/深度/属性/字符串容量上限。
    """

    def __init__(
        self,
        *,
        max_nodes: int = DEFAULT_MAX_NODES,
        max_depth: int = DEFAULT_MAX_DEPTH,
        max_props: int = DEFAULT_MAX_PROPS,
        max_string_len: int = DEFAULT_MAX_STRING_LEN,
        max_line_bytes: int = DEFAULT_MAX_LINE_BYTES,
        valid_sku_ids: Iterable[str] | None = None,
        valid_doc_ids: Iterable[str] | None = None,
    ) -> None:
        self.max_nodes = max(1, int(max_nodes))
        self.max_depth = max(1, int(max_depth))
        self.max_props = max(1, int(max_props))
        self.max_string_len = max(16, int(max_string_len))
        self.max_line_bytes = max(256, int(max_line_bytes))
        self.valid_sku_ids: frozenset[str] | None = (
            frozenset(str(x) for x in valid_sku_ids if x) if valid_sku_ids is not None else None
        )
        self.valid_doc_ids: frozenset[str] | None = (
            frozenset(str(x) for x in valid_doc_ids if x) if valid_doc_ids is not None else None
        )

        self._utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        self._text_buf = ""
        self._pending_cr = False
        self._in_fence = False
        self._finalized = False

        self._nodes: dict[str, dict[str, Any]] = {}
        self._parent_of: dict[str, str] = {}
        self._root_id: str | None = None
        self._metrics: dict[str, int] = {
            "lines_parsed": 0,
            "ops_emitted": 0,
            "rejected_components": 0,
            "stripped_authority_props": 0,
            "forbidden_actions_blocked": 0,
            "forbidden_keys_blocked": 0,
            "unsafe_urls_blocked": 0,
            "xss_blocked": 0,
            "dangling_refs_pruned": 0,
            "cap_dropped": 0,
        }

    @property
    def nodes(self) -> dict[str, dict[str, Any]]:
        return dict(self._nodes)

    @property
    def root_id(self) -> str | None:
        return self._root_id

    @property
    def metrics(self) -> dict[str, int]:
        return dict(self._metrics)

    def feed(self, chunk: bytes | bytearray | memoryview | str) -> list[dict[str, Any]]:
        """增量喂入原始 UTF-8 字节或文本分片，立即返回本次完整行产出的规范 op 列表。"""
        if self._finalized or not chunk:
            return []
        if isinstance(chunk, (bytes, bytearray, memoryview)):
            text = self._utf8_decoder.decode(bytes(chunk), final=False)
        elif isinstance(chunk, str):
            text = chunk
        else:
            raise TypeError("chunk 必须为 bytes 或 str")
        if not text:
            return []

        if self._pending_cr:
            self._pending_cr = False
            if text.startswith("\n"):
                text = text[1:]

        if text.endswith("\r"):
            self._pending_cr = True
            text = text[:-1].replace("\r\n", "\n").replace("\r", "\n") + "\n"
        else:
            text = text.replace("\r\n", "\n").replace("\r", "\n")

        self._text_buf += text
        if len(self._text_buf.encode("utf-8", errors="replace")) > self.max_line_bytes and "\n" not in self._text_buf:
            # 防止恶意无换行超长单行触发内存膨胀
            self._text_buf = self._text_buf[: self.max_string_len]
            self._metrics["cap_dropped"] += 1

        ops: list[dict[str, Any]] = []
        while "\n" in self._text_buf:
            line, self._text_buf = self._text_buf.split("\n", 1)
            ops.extend(self._process_line(line))
        return ops

    def finalize(self) -> list[dict[str, Any]]:
        """刷新尾部 UTF-8 与未换行缓冲，并执行悬空子节点/根引用/深度收敛校验。"""
        if self._finalized:
            return []
        self._finalized = True
        ops: list[dict[str, Any]] = []

        tail_decoded = self._utf8_decoder.decode(b"", final=True)
        if tail_decoded:
            self._text_buf += tail_decoded.replace("\r\n", "\n").replace("\r", "\n")
        if self._text_buf:
            for line in self._text_buf.split("\n"):
                ops.extend(self._process_line(line))
            self._text_buf = ""

        ops.extend(self._reconcile_surface_graph())
        self._metrics["ops_emitted"] += len(ops)
        return ops

    def _process_line(self, raw_line: str) -> list[dict[str, Any]]:
        if len(raw_line.encode("utf-8", errors="replace")) > self.max_line_bytes:
            self._metrics["cap_dropped"] += 1
            return []
        line = _CONTROL_OR_SURROGATE_RE.sub("", raw_line).strip()
        if not line:
            return []
        if line.startswith("```"):
            self._in_fence = not self._in_fence
            return []
        if line.startswith("#") or line.startswith("//"):
            return []
        if line.endswith(";"):
            line = line[:-1].rstrip()
        if not line:
            return []

        self._metrics["lines_parsed"] += 1
        emitted: list[dict[str, Any]] = []
        if line.startswith("{"):
            emitted = self._parse_jsonl_line(line)
        elif line.startswith("@"):
            emitted = self._parse_directive_line(line)
        else:
            emitted = self._parse_dsl_node_line(line)

        self._metrics["ops_emitted"] += len(emitted)
        return emitted

    def _parse_directive_line(self, line: str) -> list[dict[str, Any]]:
        if line.startswith("@remove") or line.startswith("@delete") or line.startswith("@rm"):
            parts = line.split(None, 1)
            if len(parts) < 2:
                return []
            node_id = parts[1].strip().rstrip(",")
            if not self._is_valid_node_id(node_id):
                return []
            removed = self._nodes.pop(node_id, None)
            self._parent_of.pop(node_id, None)
            if removed is not None:
                for cid in removed.get("children") or ():
                    if self._parent_of.get(cid) == node_id:
                        self._parent_of.pop(cid, None)
            if self._root_id == node_id:
                self._root_id = None
            return [{"op": "remove_node", "id": node_id}]

        if line.startswith("@root"):
            parts = line.split(None, 1)
            if len(parts) < 2:
                return []
            root_id = parts[1].strip().rstrip(",")
            if not self._is_valid_node_id(root_id):
                return []
            self._root_id = root_id
            return [{"op": "set_root", "rootId": root_id}]

        if line.startswith("@patch"):
            rest = line[len("@patch") :].lstrip(" :")
            if not rest:
                return []
            parts = rest.split(None, 1)
            node_id = parts[0].strip().rstrip(",")
            if not self._is_valid_node_id(node_id):
                return []
            prop_str = parts[1] if len(parts) > 1 else ""
            raw_props = self._parse_prop_tokens(prop_str)
            clean_props, children, ok = self._sanitize_node_props(raw_props, node_id=node_id, comp_type=None)
            if not ok or (not clean_props and children is None):
                return []
            existing = self._nodes.get(node_id)
            if existing is not None:
                existing["props"].update(clean_props)
                if children is not None:
                    for old_cid in existing.get("children") or ():
                        if self._parent_of.get(old_cid) == node_id:
                            self._parent_of.pop(old_cid, None)
                    existing["children"] = children
                    for new_cid in children:
                        self._parent_of[new_cid] = node_id
            patch_payload = dict(clean_props)
            if children is not None:
                patch_payload["children"] = children
            return [{"op": "patch_props", "id": node_id, "props": patch_payload}]

        return []

    def _parse_dsl_node_line(self, line: str) -> list[dict[str, Any]]:
        normalized = _normalize_smart_quotes(line)
        match = _DSL_ASSIGN_RE.match(normalized)
        if not match:
            return []
        node_id, raw_comp, tail = match.group(1), match.group(2), match.group(3).strip()
        if not self._is_valid_node_id(node_id):
            return []

        comp_type = normalize_component_name(raw_comp)
        if comp_type is None:
            self._metrics["rejected_components"] += 1
            return []

        # 自动兼容 Component(key="val", ...) 括号语法
        paren_match = _DSL_PAREN_RE.match(tail)
        if paren_match:
            tail = paren_match.group(1).strip()

        raw_props = self._parse_prop_tokens(tail)
        return self._apply_upsert_node(node_id=node_id, comp_type=comp_type, raw_props=raw_props, raw_children=None)

    def _parse_jsonl_line(self, line: str) -> list[dict[str, Any]]:
        cleaned = _normalize_smart_quotes(line).rstrip(",").strip()
        counter = [0]
        hook = _json_safe_pairs_hook(counter)
        obj: Any = None
        try:
            obj = json.loads(cleaned, object_pairs_hook=hook)
        except json.JSONDecodeError:
            repaired = _TRAILING_COMMA_IN_JSON_RE.sub(r"\1", cleaned)
            try:
                counter[0] = 0
                obj = json.loads(repaired, object_pairs_hook=hook)
            except json.JSONDecodeError:
                return []
        self._metrics["forbidden_keys_blocked"] += counter[0]
        if not isinstance(obj, dict):
            return []

        op = obj.get("op")
        if op == "set_root":
            root_id = obj.get("rootId") or obj.get("id")
            if isinstance(root_id, str) and self._is_valid_node_id(root_id):
                self._root_id = root_id
                return [{"op": "set_root", "rootId": root_id}]
            return []

        if op == "remove_node":
            node_id = obj.get("id")
            if isinstance(node_id, str) and self._is_valid_node_id(node_id):
                self._nodes.pop(node_id, None)
                if self._root_id == node_id:
                    self._root_id = None
                return [{"op": "remove_node", "id": node_id}]
            return []

        if op == "patch_props":
            node_id = obj.get("id")
            raw_props = obj.get("props")
            if not isinstance(node_id, str) or not self._is_valid_node_id(node_id) or not isinstance(raw_props, dict):
                return []
            clean_props, children, ok = self._sanitize_node_props(raw_props, node_id=node_id, comp_type=None)
            if not ok or (not clean_props and children is None):
                return []
            if node_id in self._nodes:
                self._nodes[node_id]["props"].update(clean_props)
                if children is not None:
                    self._nodes[node_id]["children"] = children
            patch_payload = dict(clean_props)
            if children is not None:
                patch_payload["children"] = children
            return [{"op": "patch_props", "id": node_id, "props": patch_payload}]

        if op == "upsert_node":
            node_id = obj.get("id")
            raw_comp = obj.get("type") or obj.get("component")
            if not isinstance(node_id, str) or not self._is_valid_node_id(node_id):
                return []
            comp_type = normalize_component_name(raw_comp if isinstance(raw_comp, str) else None)
            if comp_type is None:
                self._metrics["rejected_components"] += 1
                return []
            raw_props = obj.get("props") if isinstance(obj.get("props"), dict) else {}
            raw_children = obj.get("children") if isinstance(obj.get("children"), list) else None
            return self._apply_upsert_node(
                node_id=node_id,
                comp_type=comp_type,
                raw_props=raw_props,
                raw_children=raw_children,
            )

        if op == "upsert_data":
            path = obj.get("path") or obj.get("key")
            if not isinstance(path, str) or not path.strip() or path in FORBIDDEN_KEYS:
                return []
            clean_path, xss_hit, _ = _sanitize_string(path, max_len=128)
            if clean_path is None or xss_hit:
                self._metrics["xss_blocked"] += int(xss_hit)
                return []
            raw_val = obj.get("value")
            if isinstance(raw_val, dict):
                # LLM 不得伪造价格/库存/commitReady 等权威交易数据
                sanitized_val = self._sanitize_nested_value(raw_val, depth=0)
                if isinstance(sanitized_val, dict):
                    return [{"op": "upsert_data", "path": clean_path, "value": sanitized_val}]
            return []

        return []

    def _apply_upsert_node(
        self,
        *,
        node_id: str,
        comp_type: str,
        raw_props: dict[str, Any],
        raw_children: list[Any] | None,
    ) -> list[dict[str, Any]]:
        is_new = node_id not in self._nodes
        if is_new and len(self._nodes) >= self.max_nodes:
            self._metrics["cap_dropped"] += 1
            return []

        clean_props, props_children, ok = self._sanitize_node_props(raw_props, node_id=node_id, comp_type=comp_type)
        if not ok:
            return []

        children_source = raw_children if raw_children is not None else (props_children or [])
        clean_children = self._sanitize_children_list(children_source, parent_id=node_id)

        # 如果节点已经挂载在某个已知深度的父节点下，提前校验深度上限
        if self._estimate_node_depth(node_id) > self.max_depth:
            self._metrics["cap_dropped"] += 1
            return []

        old_node = self._nodes.get(node_id)
        if old_node is not None:
            for old_cid in old_node.get("children") or ():
                if self._parent_of.get(old_cid) == node_id:
                    self._parent_of.pop(old_cid, None)
        self._nodes[node_id] = {
            "id": node_id,
            "type": comp_type,
            "props": clean_props,
            "children": clean_children,
        }
        for cid in clean_children:
            self._parent_of[cid] = node_id
        ops: list[dict[str, Any]] = [
            {
                "op": "upsert_node",
                "id": node_id,
                "type": comp_type,
                "props": clean_props,
                "children": clean_children,
            }
        ]
        if node_id == "root" and self._root_id is None:
            self._root_id = "root"
            ops.append({"op": "set_root", "rootId": "root"})
        return ops

    def _is_valid_node_id(self, node_id: str) -> bool:
        if not isinstance(node_id, str):
            return False
        if node_id in FORBIDDEN_KEYS:
            self._metrics["forbidden_keys_blocked"] += 1
            return False
        return bool(_NODE_ID_RE.fullmatch(node_id))

    def _parse_prop_tokens(self, text: str) -> dict[str, Any]:
        """字符级扫描 `key=val` 属性序列，容错处理逗号、单/双引号、数组与对象字面量。"""
        props: dict[str, Any] = {}
        n = len(text)
        i = 0
        while i < n:
            while i < n and (text[i].isspace() or text[i] == ","):
                i += 1
            if i >= n:
                break

            key_start = i
            while i < n and (text[i].isalnum() or text[i] in "_.-"):
                i += 1
            key = text[key_start:i]
            while i < n and text[i].isspace():
                i += 1

            if i < n and text[i] in ("=", ":"):
                i += 1
                while i < n and text[i].isspace():
                    i += 1
                if i >= n:
                    if key:
                        props[key] = ""
                    break
                val, i = self._scan_value(text, i)
                if key:
                    props[key] = val
            else:
                # 仅支持单个位置参数 text="xxx" 简写（如 `id = Text "hello"`），否则跳过未知孤立词
                if not key and text[i] in ('"', "'"):
                    val, i = self._scan_value(text, i)
                    props.setdefault("text", val)
                elif key:
                    props[key] = True
                else:
                    i += 1
        return props

    def _scan_value(self, text: str, start: int) -> tuple[Any, int]:
        n = len(text)
        ch = text[start]
        if ch in ('"', "'"):
            quote = ch
            i = start + 1
            buf: list[str] = []
            while i < n:
                c = text[i]
                if c == "\\" and i + 1 < n:
                    nxt = text[i + 1]
                    esc = {"n": "\n", "t": "\t", "r": "\r", "\\": "\\", '"': '"', "'": "'"}.get(nxt)
                    buf.append(esc if esc is not None else nxt)
                    i += 2
                    continue
                if c == quote:
                    return "".join(buf), i + 1
                buf.append(c)
                i += 1
            return "".join(buf), n

        if ch in ("[", "{"):
            close_ch = "]" if ch == "[" else "}"
            depth = 0
            in_q: str | None = None
            i = start
            while i < n:
                c = text[i]
                if in_q is not None:
                    if c == "\\" and i + 1 < n:
                        i += 2
                        continue
                    if c == in_q:
                        in_q = None
                else:
                    if c in ('"', "'"):
                        in_q = c
                    elif c == ch:
                        depth += 1
                    elif c == close_ch:
                        depth -= 1
                        if depth == 0:
                            raw_lit = text[start : i + 1]
                            return self._parse_compound_literal(raw_lit, ch), i + 1
                i += 1
            raw_lit = text[start:n]
            return self._parse_compound_literal(raw_lit, ch), n

        i = start
        while i < n and not text[i].isspace() and text[i] != ",":
            i += 1
        raw_atom = text[start:i]
        return self._parse_scalar(raw_atom), i

    def _parse_compound_literal(self, raw: str, opener: str) -> Any:
        repaired = _TRAILING_COMMA_IN_JSON_RE.sub(r"\1", raw)
        counter = [0]
        hook = _json_safe_pairs_hook(counter)
        try:
            parsed = json.loads(repaired, object_pairs_hook=hook)
            self._metrics["forbidden_keys_blocked"] += counter[0]
            return parsed
        except json.JSONDecodeError:
            pass

        if opener == "[":
            inner = raw.strip()
            if inner.startswith("["):
                inner = inner[1:]
            if inner.endswith("]"):
                inner = inner[:-1]
            items: list[Any] = []
            for part in inner.split(","):
                item = part.strip()
                if not item:
                    continue
                if (item.startswith('"') and item.endswith('"')) or (item.startswith("'") and item.endswith("'")):
                    item = item[1:-1]
                items.append(self._parse_scalar(item) if item else "")
            return items

        return {}

    @staticmethod
    def _parse_scalar(raw: str) -> Any:
        low = raw.lower()
        if low == "true":
            return True
        if low == "false":
            return False
        if low in ("null", "none"):
            return None
        if re.fullmatch(r"-?\d+", raw):
            try:
                return int(raw)
            except ValueError:
                return raw
        if re.fullmatch(r"-?\d+\.\d+", raw):
            try:
                return float(raw)
            except ValueError:
                return raw
        return raw

    def _sanitize_children_list(self, raw_children: list[Any], *, parent_id: str) -> list[str]:
        out: list[str] = []
        seen: set[str] = set()
        for item in raw_children:
            if not isinstance(item, str):
                continue
            cid = item.strip()
            if cid == parent_id or cid in seen or not self._is_valid_node_id(cid):
                continue
            seen.add(cid)
            out.append(cid)
        return out

    def _sanitize_action_value(self, val: Any) -> Any:
        if isinstance(val, str):
            act = val.strip()
            if act in ALLOWED_ACTIONS:
                return act
            self._metrics["forbidden_actions_blocked"] += 1
            return None

        if isinstance(val, dict):
            act_name = val.get("type") or val.get("action") or val.get("name")
            if not isinstance(act_name, str) or act_name.strip() not in ALLOWED_ACTIONS:
                self._metrics["forbidden_actions_blocked"] += 1
                return None
            cleaned = self._sanitize_nested_value(val, depth=0)
            return cleaned if isinstance(cleaned, dict) else None

        if isinstance(val, list):
            safe_list: list[Any] = []
            for item in val:
                sanitized_item = self._sanitize_action_value(item)
                if sanitized_item is not None:
                    safe_list.append(sanitized_item)
            return safe_list

        self._metrics["forbidden_actions_blocked"] += 1
        return None

    def _sanitize_nested_value(self, value: Any, *, depth: int) -> Any:
        if depth > 6:
            return None
        if value is None or isinstance(value, (bool, int, float)):
            return value
        if isinstance(value, str):
            sanitized, xss_hit, _ = _sanitize_string(value, max_len=self.max_string_len)
            if xss_hit:
                self._metrics["xss_blocked"] += 1
            return sanitized
        if isinstance(value, list):
            out_list: list[Any] = []
            for item in value[:64]:
                sv = self._sanitize_nested_value(item, depth=depth + 1)
                if sv is not None:
                    out_list.append(sv)
            return out_list
        if isinstance(value, dict):
            out_dict: dict[str, Any] = {}
            for k, v in value.items():
                if not isinstance(k, str):
                    continue
                if k in FORBIDDEN_KEYS:
                    self._metrics["forbidden_keys_blocked"] += 1
                    continue
                if k in STRIPPED_AUTHORITY_PROPS or k.lower() in _STRIPPED_AUTHORITY_NORMALIZED:
                    self._metrics["stripped_authority_props"] += 1
                    continue
                low_k = k.lower()
                if low_k in _ACTION_PROP_KEYS:
                    sv = self._sanitize_action_value(v)
                    if sv is not None:
                        out_dict[k] = sv
                    continue
                if low_k in _URL_PROP_KEYS and isinstance(v, str):
                    sv, xss_hit, url_hit = _sanitize_string(v, max_len=self.max_string_len, is_url_prop=True)
                    self._metrics["xss_blocked"] += int(xss_hit)
                    self._metrics["unsafe_urls_blocked"] += int(url_hit)
                    if sv is not None:
                        out_dict[k] = sv
                    continue
                sv = self._sanitize_nested_value(v, depth=depth + 1)
                if sv is not None:
                    out_dict[k] = sv
            return out_dict
        return str(value)[: self.max_string_len]

    def _sanitize_node_props(
        self,
        raw_props: Mapping[str, Any],
        *,
        node_id: str,
        comp_type: str | None,
    ) -> tuple[dict[str, Any], list[str] | None, bool]:
        clean: dict[str, Any] = {}
        extracted_children: list[str] | None = None

        for raw_k, raw_v in raw_props.items():
            if not isinstance(raw_k, str):
                continue
            k = raw_k.strip()
            if k in FORBIDDEN_KEYS:
                self._metrics["forbidden_keys_blocked"] += 1
                continue
            if not _PROP_KEY_RE.fullmatch(k):
                continue
            if k in STRIPPED_AUTHORITY_PROPS or k.lower() in _STRIPPED_AUTHORITY_NORMALIZED:
                self._metrics["stripped_authority_props"] += 1
                continue
            if k == "children":
                if isinstance(raw_v, list):
                    extracted_children = self._sanitize_children_list(raw_v, parent_id=node_id)
                continue

            if len(clean) >= self.max_props:
                self._metrics["cap_dropped"] += 1
                break

            low_k = k.lower()
            if low_k in _ACTION_PROP_KEYS:
                safe_act = self._sanitize_action_value(raw_v)
                if safe_act is not None and (not isinstance(safe_act, list) or safe_act):
                    clean[k] = safe_act
                continue

            if low_k in _URL_PROP_KEYS:
                if not isinstance(raw_v, str):
                    self._metrics["unsafe_urls_blocked"] += 1
                    continue
                safe_url, xss_hit, url_hit = _sanitize_string(raw_v, max_len=self.max_string_len, is_url_prop=True)
                self._metrics["xss_blocked"] += int(xss_hit)
                self._metrics["unsafe_urls_blocked"] += int(url_hit)
                if safe_url is not None:
                    clean[k] = safe_url
                continue

            # 校验证明 SKU / 文档引用是否存在悬空越权
            if low_k in ("sku", "skuref", "skuid") and isinstance(raw_v, str):
                sku_id = _extract_ref_id(raw_v, "sku")
                if self.valid_sku_ids is not None and sku_id not in self.valid_sku_ids:
                    self._metrics["dangling_refs_pruned"] += 1
                    if comp_type == "ProductCard":
                        return {}, None, False
                    continue

            if low_k in ("doc", "docref", "documentid") and isinstance(raw_v, str):
                doc_id = _extract_ref_id(raw_v, "citation")
                if doc_id == raw_v.lstrip("$"):
                    doc_id = _extract_ref_id(raw_v, "doc")
                if self.valid_doc_ids is not None and doc_id not in self.valid_doc_ids:
                    self._metrics["dangling_refs_pruned"] += 1
                    if comp_type == "EvidenceCitation":
                        return {}, None, False
                    continue

            safe_val = self._sanitize_nested_value(raw_v, depth=0)
            if safe_val is not None:
                clean[k] = safe_val

        return clean, extracted_children, True

    def _estimate_node_depth(self, target_id: str) -> int:
        # O(depth) 沿父指针上溯替代每节点 O(N) 全图 BFS，保持相同深度上限语义。
        if self._root_id is None or self._root_id not in self._nodes:
            return 1
        if target_id == self._root_id:
            return 1
        depth = 1
        cur = target_id
        seen: set[str] = {cur}
        limit = self.max_depth + 2
        while depth < limit:
            parent = self._parent_of.get(cur)
            if parent is None:
                return 1
            depth += 1
            if parent == self._root_id:
                return depth
            if parent in seen:
                return depth
            seen.add(parent)
            cur = parent
        return depth

    def _reconcile_surface_graph(self) -> list[dict[str, Any]]:
        """收口时裁剪所有不存在或成环/超深度的子节点引用，确保树结构无悬空引用。"""
        ops: list[dict[str, Any]] = []

        # 1. 移除指向不存在节点的 children 悬空引用
        for nid, node in list(self._nodes.items()):
            orig_children = list(node.get("children") or [])
            valid_children = [cid for cid in orig_children if cid in self._nodes and cid != nid]
            if len(valid_children) != len(orig_children):
                self._metrics["dangling_refs_pruned"] += len(orig_children) - len(valid_children)
                node["children"] = valid_children
                ops.append(
                    {
                        "op": "upsert_node",
                        "id": nid,
                        "type": node["type"],
                        "props": dict(node["props"]),
                        "children": valid_children,
                    }
                )

        # 2. 确定合法根节点
        if self._root_id is not None and self._root_id not in self._nodes:
            self._metrics["dangling_refs_pruned"] += 1
            self._root_id = None

        if self._root_id is None and self._nodes:
            referenced = {cid for node in self._nodes.values() for cid in (node.get("children") or ())}
            if "root" in self._nodes:
                self._root_id = "root"
            else:
                roots = [nid for nid in self._nodes if nid not in referenced]
                self._root_id = roots[0] if roots else next(iter(self._nodes))
            ops.append({"op": "set_root", "rootId": self._root_id})

        # 3. 广度优先校验深度与成环，超深节点裁剪其下挂 children
        if self._root_id is not None and self._root_id in self._nodes:
            visited: set[str] = {self._root_id}
            q: deque[tuple[str, int]] = deque([(self._root_id, 1)])
            while q:
                nid, depth = q.popleft()
                node = self._nodes.get(nid)
                if not node:
                    continue
                orig_children = list(node.get("children") or [])
                if depth >= self.max_depth:
                    if orig_children:
                        self._metrics["cap_dropped"] += len(orig_children)
                        node["children"] = []
                        ops.append(
                            {
                                "op": "upsert_node",
                                "id": nid,
                                "type": node["type"],
                                "props": dict(node["props"]),
                                "children": [],
                            }
                        )
                    continue
                kept: list[str] = []
                pruned = False
                for cid in orig_children:
                    if cid in visited or cid not in self._nodes:
                        pruned = True
                        self._metrics["dangling_refs_pruned"] += 1
                        continue
                    visited.add(cid)
                    kept.append(cid)
                    q.append((cid, depth + 1))
                if pruned:
                    node["children"] = kept
                    ops.append(
                        {
                            "op": "upsert_node",
                            "id": nid,
                            "type": node["type"],
                            "props": dict(node["props"]),
                            "children": kept,
                        }
                    )

        return ops


_OPAQUE_REF_KEYS = frozenset({"skuref", "skuid", "docref", "citationref", "documentid", "proposalref", "proposalid", "id", "action", "type", "src", "href", "url"})


def _collect_strings_recursive(val: Any, out: list[str], *, depth: int = 0) -> None:
    if depth > 8 or len(out) >= 256:
        return
    if isinstance(val, str):
        if val:
            out.append(val)
    elif isinstance(val, Mapping):
        for k, v in val.items():
            if isinstance(k, str) and k.lower() in _OPAQUE_REF_KEYS and isinstance(v, str):
                continue
            _collect_strings_recursive(v, out, depth=depth + 1)
    elif isinstance(val, (list, tuple)):
        for item in val[:64]:
            _collect_strings_recursive(item, out, depth=depth + 1)


def extract_text_props_from_ops(ops: Sequence[Mapping[str, Any]]) -> list[str]:
    """递归抽取 `ui_patch` 中所有嵌套展示文案（含 DataTable/Timeline/ClarificationForm/upsert_data），供 `StreamSecurityBuffer` 增量安全扫描。"""
    texts: list[str] = []
    for op in ops:
        if not isinstance(op, Mapping):
            continue
        props = op.get("props")
        if isinstance(props, Mapping):
            _collect_strings_recursive(props, texts, depth=0)
        val = op.get("value")
        if val is not None:
            _collect_strings_recursive(val, texts, depth=0)
    return texts


def _detect_synthesis_intent(
    question: str,
    offers: Sequence[Mapping[str, Any]],
    recommendations: Sequence[Mapping[str, Any]],
    citations: Sequence[Mapping[str, Any]],
) -> str:
    q = (question or "").strip()
    if any(tok in q for tok in ("对比", "比较", "区别", "差异", "哪个好", "哪款好", "还是")) and len(offers) >= 2:
        return "comparison"
    if any(tok in q for tok in ("搭配", "套餐", "清单", "全套", "组合", "备考", "军训", "宿舍", "开学")) and len(recommendations) >= 2:
        return "combo_plan"
    if citations and not recommendations and not offers:
        return "knowledge_qa"
    if not recommendations and not citations:
        return "clarification"
    if len(recommendations) >= 2:
        return "combo_plan"
    return "single_recommend"


def synthesize_grounded_genui_ops(
    question: str,
    answer_text: str,
    offers: list[dict[str, Any]],
    recommendations: list[dict[str, Any]],
    citations: list[dict[str, Any]],
    surface_id: str,
    revision: int,
    budget_cent: int | None = None,
) -> list[dict[str, Any]]:
    """基于已校验报价与授权引用确定性合成高质量 GenUI 原子操作。

    安全不变量：
    - `upsert_data` 仅从服务端已校验的 `offers` / `citations` 写入；
    - `ProductCard` / `EvidenceCitation` 通过 `skuRef` / `docRef` 引用数据模型，不在组件 props 中内联权威价格/库存；
    - 预览及增量建议阶段 `proposal:<surface_id>.commitReady` 恒为 `False`，必须经 Java 交易门控确认后才可提交。
    """
    ops: list[dict[str, Any]] = []
    offer_by_sku: dict[str, dict[str, Any]] = {}
    for o in offers or []:
        if isinstance(o, dict) and isinstance(o.get("skuId"), str) and o["skuId"]:
            offer_by_sku[o["skuId"]] = o

    verified_recs: list[dict[str, Any]] = []
    seen_skus: set[str] = set()
    total_cent = 0
    for rec in recommendations or []:
        if not isinstance(rec, dict):
            continue
        sku_id = rec.get("skuId")
        if not isinstance(sku_id, str) or sku_id not in offer_by_sku or sku_id in seen_skus:
            continue
        qty = rec.get("quantity", 1)
        if isinstance(qty, bool) or not isinstance(qty, int) or not 1 <= qty <= 99:
            qty = 1
        seen_skus.add(sku_id)
        offer = offer_by_sku[sku_id]
        price_cent = offer.get("priceCent", 0)
        if isinstance(price_cent, int) and not isinstance(price_cent, bool):
            total_cent += price_cent * qty
        verified_recs.append(
            {
                "skuId": sku_id,
                "quantity": qty,
                "reason": _CONTROL_OR_SURROGATE_RE.sub("", str(rec.get("reason") or "已校验库存与预算"))[:120],
            }
        )

    # 1. 写入已校验商品数据模型（sku:*）
    for rec in verified_recs:
        sku_id = rec["skuId"]
        o = offer_by_sku[sku_id]
        ops.append(
            {
                "op": "upsert_data",
                "path": f"sku:{sku_id}",
                "value": {
                    "skuId": sku_id,
                    "merchantId": str(o.get("merchantId") or ""),
                    "title": _CONTROL_OR_SURROGATE_RE.sub("", str(o.get("title") or ""))[:100],
                    "specKey": _CONTROL_OR_SURROGATE_RE.sub("", str(o.get("specKey") or ""))[:100],
                    "priceCent": int(o.get("priceCent") or 0),
                    "available": int(o.get("available") or 0),
                    "attributes": dict(o.get("attributes") or {}),
                },
            }
        )

    # 若对比意图但推荐少于2项，则补充已校验候选报价入数据模型供对比表绑定
    intent = _detect_synthesis_intent(question, offers or [], verified_recs, citations or [])
    compare_sku_ids = [r["skuId"] for r in verified_recs]
    if intent == "comparison" and len(compare_sku_ids) < 2:
        for o in offers or []:
            sid = o.get("skuId")
            if isinstance(sid, str) and sid in offer_by_sku and sid not in compare_sku_ids:
                compare_sku_ids.append(sid)
                ops.append(
                    {
                        "op": "upsert_data",
                        "path": f"sku:{sid}",
                        "value": {
                            "skuId": sid,
                            "merchantId": str(o.get("merchantId") or ""),
                            "title": _CONTROL_OR_SURROGATE_RE.sub("", str(o.get("title") or ""))[:100],
                            "specKey": _CONTROL_OR_SURROGATE_RE.sub("", str(o.get("specKey") or ""))[:100],
                            "priceCent": int(o.get("priceCent") or 0),
                            "available": int(o.get("available") or 0),
                            "attributes": dict(o.get("attributes") or {}),
                        },
                    }
                )
            if len(compare_sku_ids) >= 3:
                break

    # 2. 写入已授权引用数据模型（citation:*）
    safe_citations: list[dict[str, Any]] = []
    for idx, cit in enumerate(citations or []):
        if not isinstance(cit, dict):
            continue
        doc_id = cit.get("documentId")
        if not isinstance(doc_id, str) or not doc_id:
            continue
        cit_key = f"citation:{doc_id}"
        cit_val = {
            "documentId": doc_id,
            "chunkId": cit.get("chunkId"),
            "title": _CONTROL_OR_SURROGATE_RE.sub("", str(cit.get("title") or ""))[:120],
            "documentVersion": cit.get("documentVersion"),
            "ordinal": cit.get("ordinal"),
            "score": cit.get("score"),
        }
        ops.append({"op": "upsert_data", "path": cit_key, "value": cit_val})
        safe_citations.append({"docRef": cit_key, "documentId": doc_id, "chunkId": cit.get("chunkId"), "idx": idx})

    # 3. 写入待确认提案数据模型（proposal:*），预览态 commitReady 恒为 False
    proposal_path = f"proposal:{surface_id}"
    ops.append(
        {
            "op": "upsert_data",
            "path": proposal_path,
            "value": {
                "surfaceId": surface_id,
                "revision": int(revision),
                "commitReady": False,
                "budgetCent": budget_cent,
                "totalCent": total_cent,
                "recommendations": verified_recs,
            },
        }
    )

    root_children: list[str] = []

    # 4. 场景意图解析卡片（SceneAnalysis）
    clean_question = _CONTROL_OR_SURROGATE_RE.sub("", str(question or "")).strip()[:240]
    ops.append(
        {
            "op": "upsert_node",
            "id": "scene_analysis",
            "type": "SceneAnalysis",
            "props": {
                "intent": intent,
                "query": clean_question,
                "budgetCent": budget_cent,
                "matchedCount": len(verified_recs),
                "citationCount": len(safe_citations),
            },
            "children": [],
        }
    )
    root_children.append("scene_analysis")

    # 5. 文本答复区（在终态或有安全导购文案时展示）
    clean_answer, _, _ = _sanitize_string(str(answer_text or ""), max_len=DEFAULT_MAX_STRING_LEN)
    if clean_answer:
        ops.append(
            {
                "op": "upsert_node",
                "id": "answer_markdown",
                "type": "Markdown",
                "props": {"text": clean_answer},
                "children": [],
            }
        )
        root_children.append("answer_markdown")

    # 6. 预算可视化（BudgetChart）
    if budget_cent is not None and verified_recs:
        ops.append(
            {
                "op": "upsert_node",
                "id": "budget_chart",
                "type": "BudgetChart",
                "props": {
                    "budgetCent": int(budget_cent),
                    "spentCent": int(total_cent),
                    "remainingCent": max(0, int(budget_cent) - int(total_cent)),
                    "proposalRef": proposal_path,
                },
                "children": [],
            }
        )
        root_children.append("budget_chart")

    # 7. 根据意图合成对比/清单/商品卡片/澄清表单
    if intent == "comparison" and len(compare_sku_ids) >= 2:
        ops.append(
            {
                "op": "upsert_node",
                "id": "product_comparison",
                "type": "ProductComparison",
                "props": {
                    "skuRefs": [f"sku:{sid}" for sid in compare_sku_ids],
                    "title": "候选商品规格与性价比对比",
                },
                "children": [],
            }
        )
        root_children.append("product_comparison")

    if verified_recs:
        card_ids: list[str] = []
        for idx, rec in enumerate(verified_recs):
            cid = f"product_card_{idx}"
            ops.append(
                {
                    "op": "upsert_node",
                    "id": cid,
                    "type": "ProductCard",
                    "props": {
                        "skuRef": f"sku:{rec['skuId']}",
                        "skuId": rec["skuId"],
                        "quantity": rec["quantity"],
                        "reason": rec["reason"],
                    },
                    "children": [],
                }
            )
            card_ids.append(cid)

        ops.append(
            {
                "op": "upsert_node",
                "id": "product_list",
                "type": "ProductList",
                "props": {"title": "已校验商品方案", "layout": "grid"},
                "children": card_ids,
            }
        )
        root_children.append("product_list")

        if intent == "combo_plan" and len(verified_recs) >= 2:
            ops.append(
                {
                    "op": "upsert_node",
                    "id": "shopping_checklist",
                    "type": "ShoppingChecklist",
                    "props": {
                        "title": "搭配采购清单",
                        "items": [
                            {"skuRef": f"sku:{r['skuId']}", "quantity": r["quantity"], "checked": True}
                            for r in verified_recs
                        ],
                    },
                    "children": [],
                }
            )
            root_children.append("shopping_checklist")

    elif intent == "clarification":
        ops.append(
            {
                "op": "upsert_node",
                "id": "clarification_form",
                "type": "ClarificationForm",
                "props": {
                    "prompt": clean_answer or "请补充具体商品品类、规格偏好或预算区间",
                    "action": "clarify_submit",
                    "fields": [
                        {"name": "category", "label": "商品品类", "type": "text"},
                        {"name": "budgetYuan", "label": "预算上限（元）", "type": "number"},
                    ],
                },
                "children": [],
            }
        )
        root_children.append("clarification_form")

    # 8. 授权依据引用节点（EvidenceCitation）
    if safe_citations:
        cit_ids: list[str] = []
        for cit in safe_citations[:4]:
            node_id = f"citation_{cit['idx']}"
            ops.append(
                {
                    "op": "upsert_node",
                    "id": node_id,
                    "type": "EvidenceCitation",
                    "props": {
                        "docRef": cit["docRef"],
                        "documentId": cit["documentId"],
                        "chunkId": cit["chunkId"],
                    },
                    "children": [],
                }
            )
            cit_ids.append(node_id)
        ops.append(
            {
                "op": "upsert_node",
                "id": "citation_list",
                "type": "Column",
                "props": {"gap": "sm"},
                "children": cit_ids,
            }
        )
        root_children.append("citation_list")

    # 9. 交易确认栏与安全操作条（commitReady=False 门控）
    if verified_recs:
        ops.append(
            {
                "op": "upsert_node",
                "id": "proposal_confirm",
                "type": "ProposalConfirmation",
                "props": {
                    "proposalRef": proposal_path,
                    "status": "PREVIEW",
                    "notice": "确认后只加入购物车，不会自动下单或付款。",
                },
                "children": [],
            }
        )
        root_children.append("proposal_confirm")
        ops.append(
            {
                "op": "upsert_node",
                "id": "action_bar",
                "type": "ActionBar",
                "props": {
                    "actions": [
                        {"type": "confirm_proposal", "label": "确认加入购物车", "disabled": True},
                        {"type": "open_cart", "label": "查看购物车"},
                    ]
                },
                "children": [],
            }
        )
        root_children.append("action_bar")

    ops.append(
        {
            "op": "upsert_node",
            "id": "root",
            "type": "Column",
            "props": {"gap": "md"},
            "children": root_children,
        }
    )
    ops.append({"op": "set_root", "rootId": "root"})
    return ops
