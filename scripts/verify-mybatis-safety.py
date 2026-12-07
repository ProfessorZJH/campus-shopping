#!/usr/bin/env python3
"""MyBatis SQL 安全静态审计门禁（纯 Python 标准库）。

扫描 `campus-shopping-app/src/main/resources/mybatis/mapper/*.xml`，递归展开 `<include refid>`，
在原始 XML 展开文本（已剔除 XML 注释 `<!-- ... -->`）与属性上拦截 `${...}` 注入，并在剥离 SQL 注释与
字符串字面量后强制校验其余三类安全不变量：
1. `SQL_INTERPOLATION`：严禁任何 `${...}` 原始字符串插值（覆盖 `LIKE '%${q}%'` 与 `-- ${q}` 等 OGNL 插值面）；
2. `QUERY_DAO_VIOLATION`：只读 `*QueryDao` Mapper 严禁出现 `FOR UPDATE` / `LOCK IN SHARE MODE` /
   `FOR SHARE` 行锁或 `INSERT` / `UPDATE` / `DELETE` / `REPLACE INTO` 等写语句；
3. `SELECT_STAR`：严禁新增未登记的 `SELECT *` / `SELECT alias.*` 通配投影（存量单表 PO 映射须带到期日受控收口）；
4. `UNBOUNDED_MUTATION`：严禁无顶层无条件 `WHERE` 子句的 `UPDATE` 或 `DELETE FROM` 全表写操作。
"""
from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
import json
from pathlib import Path
import re
import sys
import tempfile
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_MAPPER_DIR = ROOT / "campus-shopping-app/src/main/resources/mybatis/mapper"
DEFAULT_OUTPUT = ROOT / "var/verify/mybatis-safety.json"

RULE_SQL_INTERPOLATION = "SQL_INTERPOLATION"
RULE_QUERY_DAO_VIOLATION = "QUERY_DAO_VIOLATION"
RULE_SELECT_STAR = "SELECT_STAR"
RULE_UNBOUNDED_MUTATION = "UNBOUNDED_MUTATION"

STATEMENT_TAGS = frozenset({"select", "insert", "update", "delete"})
CONDITIONAL_TAGS = frozenset({"if", "choose", "when", "otherwise", "foreach"})

# 词法切分：识别单/双引号字符串、反引号标识符、SQL 注释、${...}/#{...} 参数与普通词元。
SQL_TOKEN_RE = re.compile(
    r"(?P<squote>'(?:''|\\.|[^'\\])*')"
    r'|(?P<dquote>"(?:""|\\.|[^"\\])*")'
    r"|(?P<bquote>`(?:``|[^`])*`)"
    r"|(?P<comment>--[^\r\n]*|#(?!\{)[^\r\n]*|/\*[\s\S]*?\*/)"
    r"|(?P<dollar>\$\{[^}]*\}?)"
    r"|(?P<hash_param>#\{[^}]*\})"
    r"|(?P<paren>[()])"
    r"|(?P<semi>;)"
    r"|(?P<comma>,)"
    r"|(?P<dot>\.)"
    r"|(?P<star>\*)"
    r"|(?P<word>[A-Za-z_]\w*)"
    r"|(?P<other>.)",
    re.DOTALL,
)

QUERY_LOCK_RE = re.compile(
    r"\b(?:FOR\s+UPDATE|LOCK\s+IN\s+SHARE\s+MODE|FOR\s+SHARE)\b",
    re.IGNORECASE,
)
QUERY_DML_RE = re.compile(
    r"\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO|TRUNCATE|ALTER|DROP|CREATE)\b",
    re.IGNORECASE,
)
TAUTOLOGY_WHERE_RE = re.compile(
    r"^\s*\(*\s*(?:(\d+)\s*=\s*\1|'\s*'\s*=\s*'\s*'|\"\s*\"\s*=\s*\"\s*\"|1\s*(?:!=|<>)\s*0|true|not\s+false|1)\s*\)*\s*$",
    re.IGNORECASE,
)

# 存量 PO 单表映射白名单：仅限既有固定语句且强制要求原因与 ISO 到期日；任何新增语句或其它 Mapper 一律拦截。
_APP_MAPPER_PREFIX = "campus-shopping-app/src/main/resources/mybatis/mapper"


def _legacy_po_projection(table: str) -> dict[str, str]:
    return {
        "reason": f"R1 存量 {table} 持久化对象全字段映射，后续迁移版本须显式展开列名",
        "until": "2027-03-31",
    }


LEGACY_SELECT_STAR_ALLOWLIST: dict[str, dict[str, str]] = {
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#root": _legacy_po_projection("ai_document_root"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#document": _legacy_po_projection("ai_document"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#lockDocument": _legacy_po_projection("ai_document"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#documentsByIds": _legacy_po_projection("ai_document"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#conversation": _legacy_po_projection("ai_conversation"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#messages": {
        "reason": "子查询 recent 已显式列举 ai_message 全部投影列，外层仅按 seq_no 二次正序排列",
        "until": "2027-03-31",
    },
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#proposal": _legacy_po_projection("ai_proposal"),
    f"{_APP_MAPPER_PREFIX}/iaidao_mapper.xml#proposals": _legacy_po_projection("ai_proposal"),
    f"{_APP_MAPPER_PREFIX}/icatalogdao_mapper.xml#product": _legacy_po_projection("cat_product"),
    f"{_APP_MAPPER_PREFIX}/icatalogdao_mapper.xml#skus": _legacy_po_projection("cat_sku"),
    f"{_APP_MAPPER_PREFIX}/icatalogdao_mapper.xml#skuForUpdate": _legacy_po_projection("cat_sku"),
    f"{_APP_MAPPER_PREFIX}/icatalogdao_mapper.xml#skusForUpdate": _legacy_po_projection("cat_sku"),
    f"{_APP_MAPPER_PREFIX}/icatalogdao_mapper.xml#categories": _legacy_po_projection("cat_category"),
    f"{_APP_MAPPER_PREFIX}/icatalogquerydao_mapper.xml#skus": _legacy_po_projection("cat_sku"),
    f"{_APP_MAPPER_PREFIX}/icatalogquerydao_mapper.xml#search": _legacy_po_projection("cat_product"),
    f"{_APP_MAPPER_PREFIX}/icatalogquerydao_mapper.xml#recall": _legacy_po_projection("cat_product"),
    f"{_APP_MAPPER_PREFIX}/icatalogquerydao_mapper.xml#publicByIds": _legacy_po_projection("cat_product"),
    f"{_APP_MAPPER_PREFIX}/icatalogquerydao_mapper.xml#searchManaged": _legacy_po_projection("cat_product"),
    f"{_APP_MAPPER_PREFIX}/ifulfillmentdao_mapper.xml#pickup": _legacy_po_projection("ful_pickup_task"),
    f"{_APP_MAPPER_PREFIX}/ifulfillmentdao_mapper.xml#findReadyByMerchantAndPinHash": _legacy_po_projection("ful_pickup_task"),
    f"{_APP_MAPPER_PREFIX}/ifulfillmentdao_mapper.xml#list": _legacy_po_projection("ful_pickup_task"),
    f"{_APP_MAPPER_PREFIX}/ifulfillmentdao_mapper.xml#pickupsByOrders": _legacy_po_projection("ful_pickup_task"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#stock": _legacy_po_projection("inv_stock_balance"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#stocks": _legacy_po_projection("inv_stock_balance"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#stocksForUpdate": _legacy_po_projection("inv_stock_balance"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#reservation": _legacy_po_projection("inv_reservation"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#reservations": _legacy_po_projection("inv_reservation"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#movement": _legacy_po_projection("inv_stock_movement"),
    f"{_APP_MAPPER_PREFIX}/iinventorydao_mapper.xml#movements": _legacy_po_projection("inv_stock_movement"),
    f"{_APP_MAPPER_PREFIX}/iinventoryquerydao_mapper.xml#list": _legacy_po_projection("inv_stock_balance"),
    f"{_APP_MAPPER_PREFIX}/iinventoryquerydao_mapper.xml#movements": _legacy_po_projection("inv_stock_movement"),
    f"{_APP_MAPPER_PREFIX}/imerchantapplicationdao_mapper.xml#queryByApplicantAndRequestKey": _legacy_po_projection("mer_application"),
    f"{_APP_MAPPER_PREFIX}/imerchantapplicationdao_mapper.xml#lock": _legacy_po_projection("mer_application"),
    f"{_APP_MAPPER_PREFIX}/imerchantapplicationdao_mapper.xml#list": _legacy_po_projection("mer_application"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#request": _legacy_po_projection("trd_checkout_request"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#order": _legacy_po_projection("trd_order"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#items": _legacy_po_projection("trd_order_item"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#orders": _legacy_po_projection("trd_order"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#ordersByPickupState": _legacy_po_projection("trd_order"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#cart": _legacy_po_projection("trd_cart_item"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#cartItem": _legacy_po_projection("trd_cart_item"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#afterSale": _legacy_po_projection("trd_after_sale"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#afterSales": _legacy_po_projection("trd_after_sale"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#itemsByOrders": _legacy_po_projection("trd_order_item"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#afterSalesByOrders": _legacy_po_projection("trd_after_sale"),
    f"{_APP_MAPPER_PREFIX}/itradingdao_mapper.xml#reviewsByProduct": _legacy_po_projection("trd_order_review"),
}


def validate_allowlist(allowlist: dict[str, dict[str, str]], today: date | None = None) -> None:
    """校验每条豁免项均具备非空原因、严格 YYYY-MM-DD 格式及未过期日期。"""
    ref_day = today or date.today()
    for key, entry in allowlist.items():
        if not isinstance(entry, dict):
            raise ValueError(f"Invalid allowlist entry for {key}: expected dict")
        reason = entry.get("reason")
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError(f"Allowlist entry missing reason: {key}")
        until = entry.get("until")
        if not isinstance(until, str):
            raise ValueError(f"Allowlist entry missing ISO date 'until': {key}")
        try:
            parsed = date.fromisoformat(until)
        except ValueError:
            raise ValueError(f"Allowlist entry has invalid ISO date '{until}': {key}") from None
        if parsed.isoformat() != until:
            raise ValueError(f"Allowlist date must use YYYY-MM-DD '{until}': {key}")
        if parsed < ref_day:
            raise ValueError(f"Allowlist entry expired on {until}: {key}")


def resolve_safe_output(output: Path | None, default_name: str = "mybatis-safety.json") -> Path:
    """确保报告仅写入忽略目录 `var/` 或系统临时目录，绝不污染受跟踪源码或证据目录。"""
    target = (output or (ROOT / "var/verify" / default_name)).resolve()
    allowed_var = (ROOT / "var").resolve()
    temp_root = Path(tempfile.gettempdir()).resolve()
    if target.is_relative_to(allowed_var) or target.is_relative_to(temp_root):
        return target
    raise ValueError(f"Refusing to write verification output outside var/ or temp dir: {target}")


def strip_comments_and_literals(sql: str) -> str:
    """剥离 SQL 行/块注释与单/双引号字符串字面量，保留 SQL 结构与 `${...}` 插值标记。"""
    out: list[str] = []
    for token in SQL_TOKEN_RE.finditer(sql):
        kind = token.lastgroup
        raw = token.group()
        if kind == "comment":
            out.append(" " * len(raw))
        elif kind in {"squote", "dquote"}:
            # 替换为空白字面量占位，既保留表达式语法位置，又避免字面量内部字符误报。
            quote = raw[0]
            inner_len = max(0, len(raw) - 2)
            out.append(f"{quote}{' ' * inner_len}{quote}")
        else:
            out.append(raw)
    return "".join(out)


def cte_names(cleaned_sql: str) -> set[str]:
    """提取当前语句内定义的 CTE 名称（小写），区分 CTE 投影与物理表 `SELECT *`。"""
    return {
        name.lower()
        for name in re.findall(r"(?:\bWITH(?:\s+RECURSIVE)?|,)\s+([A-Za-z_]\w*)\s+AS\s*\(", cleaned_sql, re.IGNORECASE)
    }


def expand_element_sql(
    element: ET.Element,
    fragments: dict[str, ET.Element],
    *,
    include_optional: bool = True,
    stack: tuple[str, ...] = (),
) -> str:
    """递归展开 MyBatis 动态标签与 `<include refid>`。"""
    parts: list[str] = [element.text or ""]
    for child in element:
        tag = child.tag
        if tag == "include":
            refid = (child.get("refid") or "").strip()
            if not refid or refid not in fragments:
                raise ValueError(f"Unresolved MyBatis <include refid='{refid}'>")
            if refid in stack:
                raise ValueError(f"Cyclic MyBatis <include refid='{refid}'>")
            parts.append(
                expand_element_sql(
                    fragments[refid],
                    fragments,
                    include_optional=include_optional,
                    stack=(*stack, refid),
                )
            )
        elif include_optional or tag not in CONDITIONAL_TAGS:
            inner = expand_element_sql(
                child,
                fragments,
                include_optional=include_optional,
                stack=stack,
            )
            if tag == "where" or (tag == "trim" and (child.get("prefix") or "").strip().upper() == "WHERE"):
                parts.append(f" WHERE {inner} " if inner.strip() else " ")
            elif tag == "set" or (tag == "trim" and (child.get("prefix") or "").strip().upper() == "SET"):
                if inner.strip():
                    parts.append(f" SET {inner} ")
                elif not include_optional:
                    # 动态 <set><if .../></set> 在无条件视图下仍保留 SET 锚点，确保后续无条件 WHERE 正常校验。
                    parts.append(" SET ")
                else:
                    parts.append(" ")
            else:
                parts.append(inner)
        parts.append(child.tail or "")
    return " ".join(parts)


def is_query_dao_mapper(mapper_path: Path | str, namespace: str) -> bool:
    """判断是否为只读 `*QueryDao` Mapper（同时依据文件名与 namespace 双重识别）。"""
    name = Path(mapper_path).name.lower()
    owner = (namespace or "").rsplit(".", 1)[-1].lower()
    return "querydao" in name or owner.endswith("querydao")


def has_dollar_interpolation(expanded_sql: str, element: ET.Element | None = None) -> bool:
    """检测 XML 展开后的原始 SQL（含字符串字面量与 SQL 注释，已剥离 XML 注释）或任意 XML 属性中是否含 `${...}` 插值。"""
    if "${" in expanded_sql:
        return True
    if element is not None:
        for node in element.iter():
            for attr_val in node.attrib.values():
                if "${" in attr_val:
                    return True
    return False


def has_select_star(cleaned_sql: str) -> bool:
    """检测 `SELECT *`、`SELECT DISTINCT *`、`SELECT col, *` 及物理表别名 `SELECT alias.*`。"""
    known_ctes = cte_names(cleaned_sql)
    significant: list[tuple[str, str]] = []
    for token in SQL_TOKEN_RE.finditer(cleaned_sql):
        kind = token.lastgroup
        val = token.group()
        if kind == "other" and val.isspace():
            continue
        if kind == "comment":
            continue
        significant.append((kind or "other", val))

    projection_depths: list[int] = []
    current_depth = 0

    for idx, (kind, val) in enumerate(significant):
        if kind == "paren":
            if val == "(":
                current_depth += 1
            else:
                current_depth = max(0, current_depth - 1)
                while projection_depths and projection_depths[-1] > current_depth:
                    projection_depths.pop()
            continue

        in_current_projection = bool(projection_depths and projection_depths[-1] == current_depth)

        if kind == "word":
            upper = val.upper()
            if upper == "SELECT":
                if not in_current_projection:
                    projection_depths.append(current_depth)
                continue
            if in_current_projection and upper in {
                "FROM",
                "INTO",
                "WHERE",
                "GROUP",
                "HAVING",
                "ORDER",
                "LIMIT",
                "UNION",
            }:
                projection_depths.pop()
                continue

        if kind == "star":
            prev_kind, prev_val = significant[idx - 1] if idx > 0 else ("", "")
            # 1. `alias.*` 或 `` `alias`.* `` 通配投影（排除语句内定义的 CTE 别名）
            if prev_kind == "dot" and idx >= 2:
                qual_kind, qual_val = significant[idx - 2]
                if qual_kind in {"word", "bquote"}:
                    qualifier = qual_val.strip("`").lower()
                    if qualifier not in known_ctes:
                        return True
            # 2. 投影列位置的裸 `*`（如 `SELECT *`、`SELECT DISTINCT *`、`SELECT (SELECT 1), *`），严格排除 `COUNT(*)` 与乘法 `a * b`
            if in_current_projection:
                if prev_kind == "comma":
                    return True
                if prev_kind == "word" and prev_val.upper() in {
                    "SELECT",
                    "ALL",
                    "DISTINCT",
                    "DISTINCTROW",
                    "HIGH_PRIORITY",
                    "STRAIGHT_JOIN",
                    "SQL_SMALL_RESULT",
                    "SQL_BIG_RESULT",
                    "SQL_BUFFER_RESULT",
                    "SQL_NO_CACHE",
                    "SQL_CACHE",
                    "SQL_CALC_FOUND_ROWS",
                }:
                    return True
    return False


def _split_top_level_statements(cleaned_sql: str) -> list[str]:
    segments: list[str] = []
    depth = 0
    start = 0
    for token in SQL_TOKEN_RE.finditer(cleaned_sql):
        kind, val = token.lastgroup, token.group()
        if kind == "paren":
            depth = depth + 1 if val == "(" else max(0, depth - 1)
        elif kind == "semi" and depth == 0:
            chunk = cleaned_sql[start : token.start()].strip()
            if chunk:
                segments.append(chunk)
            start = token.end()
    tail = cleaned_sql[start:].strip()
    if tail:
        segments.append(tail)
    return segments


def _has_valid_top_level_where(statement_sql: str, dml_kind: str) -> bool:
    """确认单条 `UPDATE` 或 `DELETE` 语句在括号深度 0 具备非空且非恒真的 `WHERE` 条件。"""
    depth = 0
    top_words: list[tuple[str, int, int]] = []
    for token in SQL_TOKEN_RE.finditer(statement_sql):
        kind, val = token.lastgroup, token.group()
        if kind == "paren":
            depth += 1 if val == "(" else -1
            if depth < 0:
                return False
        elif kind == "word" and depth == 0:
            top_words.append((val.upper(), token.start(), token.end()))
    if depth != 0 or not top_words:
        return False

    anchor = "SET" if dml_kind == "UPDATE" else "FROM"
    anchor_idx = next((i for i, (w, _, _) in enumerate(top_words) if w == anchor), None)
    if anchor_idx is None:
        return False

    where_idx = next((i for i, (w, _, _) in enumerate(top_words[anchor_idx + 1 :], start=anchor_idx + 1) if w == "WHERE"), None)
    if where_idx is None:
        return False

    pred_start = top_words[where_idx][2]
    pred_end = len(statement_sql)
    for word, pos, _ in top_words[where_idx + 1 :]:
        if word in {"ORDER", "LIMIT", "OFFSET", "RETURNING"}:
            pred_end = pos
            break
    predicate = statement_sql[pred_start:pred_end].strip()
    if not predicate or TAUTOLOGY_WHERE_RE.fullmatch(predicate):
        return False
    return True


def has_unbounded_mutation(tag: str, cleaned_full: str, cleaned_unconditional: str) -> bool:
    """检测是否存在缺少无条件顶层 `WHERE` 子句的 `UPDATE` 或 `DELETE` 语句。"""
    for variant in (cleaned_full, cleaned_unconditional):
        for stmt in _split_top_level_statements(variant):
            # 忽略 INSERT ... ON DUPLICATE KEY UPDATE 子句，避免误判为独立 UPDATE 语句。
            first_word_match = re.match(r"^\s*([A-Za-z_]\w*)", stmt)
            first_word = first_word_match.group(1).upper() if first_word_match else ""
            if first_word == "INSERT":
                continue
            if first_word == "UPDATE" or (tag == "update" and first_word):
                if first_word != "UPDATE" or not _has_valid_top_level_where(stmt, "UPDATE"):
                    return True
            elif first_word == "DELETE" or (tag == "delete" and first_word):
                if first_word != "DELETE" or not _has_valid_top_level_where(stmt, "DELETE"):
                    return True
            elif tag in {"update", "delete"} and not first_word:
                return True
    return False


def _normalize_mapper_key_prefix(mapper_path: Path, repo_root: Path = ROOT) -> str:
    try:
        return mapper_path.resolve().relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        return mapper_path.resolve().as_posix()


def audit_mapper_xml(
    xml_text: str,
    *,
    mapper_path: Path | str = "synthetic_mapper.xml",
    repo_root: Path = ROOT,
    allowlist: dict[str, dict[str, str]] | None = None,
) -> dict[str, object]:
    """审计单份 MyBatis Mapper XML 内容，返回结构化发现列表。"""
    if "<!ENTITY" in xml_text.upper():
        raise ValueError(f"XML ENTITY declarations are forbidden in MyBatis mapper: {mapper_path}")

    path_obj = Path(mapper_path)
    rel_file = _normalize_mapper_key_prefix(path_obj, repo_root)
    root = ET.fromstring(xml_text)
    if root.tag != "mapper":
        raise ValueError(f"Root XML element must be <mapper>, got <{root.tag}> in {rel_file}")

    namespace = root.get("namespace") or ""
    query_dao = is_query_dao_mapper(path_obj, namespace)
    fragments: dict[str, ET.Element] = {}
    for sql_node in root.findall("sql"):
        frag_id = (sql_node.get("id") or "").strip()
        if not frag_id:
            raise ValueError(f"Unnamed <sql> fragment in {rel_file}")
        fragments[frag_id] = sql_node

    active_allowlist = allowlist or {}
    violations: list[dict[str, str]] = []
    allowlisted_hits: list[str] = []
    seen_statement_keys: set[str] = set()
    statement_count = 0

    def record(stmt_id: str, rule: str, message: str) -> None:
        violations.append(
            {
                "file": rel_file,
                "statement": stmt_id,
                "key": f"{rel_file}#{stmt_id}",
                "rule": rule,
                "message": message,
            }
        )

    # 先扫描全部 <sql> 公共片段（即使暂未被 <include> 引用也不允许潜伏 ${...}）。
    for frag_id, frag_node in fragments.items():
        frag_sql = expand_element_sql(frag_node, fragments, include_optional=True, stack=(frag_id,))
        if has_dollar_interpolation(frag_sql, frag_node):
            record(f"sql:{frag_id}", RULE_SQL_INTERPOLATION, "Forbidden ${...} interpolation in <sql> fragment")

    for node in root:
        if node.tag not in STATEMENT_TAGS:
            continue
        statement_count += 1
        stmt_id = (node.get("id") or "<unnamed>").strip()
        stmt_key = f"{rel_file}#{stmt_id}"
        seen_statement_keys.add(stmt_key)

        full_sql = expand_element_sql(node, fragments, include_optional=True)
        unconditional_sql = expand_element_sql(node, fragments, include_optional=False)
        cleaned_full = strip_comments_and_literals(full_sql)
        cleaned_unconditional = strip_comments_and_literals(unconditional_sql)

        # 规则 1：零 ${...} 字符串插值（MyBatis TextSqlNode 会在 SQL 字面量与 SQL 注释内执行 OGNL 替换，须检查原始展开文本）
        if has_dollar_interpolation(full_sql, node):
            record(stmt_id, RULE_SQL_INTERPOLATION, "Forbidden ${...} SQL interpolation detected")

        # 规则 2：只读 *QueryDao 禁行锁、禁写操作
        if query_dao:
            if node.tag != "select":
                record(stmt_id, RULE_QUERY_DAO_VIOLATION, f"Read-only QueryDao cannot declare <{node.tag}> statement")
            elif QUERY_LOCK_RE.search(cleaned_full) or QUERY_DML_RE.search(cleaned_full):
                record(stmt_id, RULE_QUERY_DAO_VIOLATION, "Read-only QueryDao cannot acquire locks or execute DML")

        # 规则 3：禁新增 SELECT * 通配投影
        if has_select_star(cleaned_full):
            if stmt_key in active_allowlist:
                allowlisted_hits.append(stmt_key)
            else:
                record(stmt_id, RULE_SELECT_STAR, "Explicit column projection required (SELECT * is forbidden)")

        # 规则 4：UPDATE / DELETE 必须带顶层无条件非空 WHERE 子句
        if has_unbounded_mutation(node.tag, cleaned_full, cleaned_unconditional):
            record(stmt_id, RULE_UNBOUNDED_MUTATION, f"<{node.tag}> statement must contain an unconditional top-level WHERE clause")

    return {
        "file": rel_file,
        "namespace": namespace,
        "queryDao": query_dao,
        "statementCount": statement_count,
        "statementKeys": sorted(seen_statement_keys),
        "allowlistedSelectStar": allowlisted_hits,
        "violations": violations,
    }


def audit_mapper_file(
    mapper_path: Path,
    *,
    repo_root: Path = ROOT,
    allowlist: dict[str, dict[str, str]] | None = None,
) -> dict[str, object]:
    """读取并审计磁盘上的单个 Mapper XML 文件。"""
    xml_text = mapper_path.read_text(encoding="utf-8")
    return audit_mapper_xml(
        xml_text,
        mapper_path=mapper_path,
        repo_root=repo_root,
        allowlist=allowlist,
    )


def audit_mapper_directory(
    mapper_dir: Path = DEFAULT_MAPPER_DIR,
    *,
    repo_root: Path = ROOT,
    allowlist: dict[str, dict[str, str]] | None = None,
    enforce_allowlist_hygiene: bool = False,
) -> dict[str, object]:
    """扫描整个 Mapper 目录并汇总安全审计报告。"""
    effective_allowlist = LEGACY_SELECT_STAR_ALLOWLIST if allowlist is None else allowlist
    validate_allowlist(effective_allowlist)

    paths = sorted(mapper_dir.glob("*.xml"))
    if not paths:
        raise FileNotFoundError(f"No MyBatis mapper XML files found under {mapper_dir}")

    all_violations: list[dict[str, str]] = []
    all_allowlisted: list[str] = []
    all_seen_keys: set[str] = set()
    query_dao_files: list[str] = []
    total_statements = 0

    for path in paths:
        file_report = audit_mapper_file(path, repo_root=repo_root, allowlist=effective_allowlist)
        total_statements += int(file_report["statementCount"])
        if file_report["queryDao"]:
            query_dao_files.append(str(file_report["file"]))
        all_seen_keys.update(file_report["statementKeys"])  # type: ignore[arg-type]
        all_allowlisted.extend(file_report["allowlistedSelectStar"])  # type: ignore[arg-type]
        all_violations.extend(file_report["violations"])  # type: ignore[arg-type]

    stale_allowlist: list[str] = []
    if enforce_allowlist_hygiene:
        matched_allowlist = set(all_allowlisted)
        stale_allowlist = sorted(key for key in effective_allowlist if key not in matched_allowlist)
        for stale_key in stale_allowlist:
            all_violations.append(
                {
                    "file": stale_key.split("#", 1)[0],
                    "statement": stale_key.split("#", 1)[1] if "#" in stale_key else "<unknown>",
                    "key": stale_key,
                    "rule": RULE_SELECT_STAR,
                    "message": "Stale SELECT_STAR allowlist entry no longer matches a wildcard statement; remove it",
                }
            )

    errors = [f"{v['key']} [{v['rule']}]: {v['message']}" for v in all_violations]
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "kind": "MYBATIS_SQL_SAFETY_AUDIT",
        "status": "PASS" if not all_violations else "FAIL",
        "scannedMappers": len(paths),
        "scannedStatements": total_statements,
        "queryDaoMappers": query_dao_files,
        "allowlistedLegacySelectStarCount": len(all_allowlisted),
        "staleAllowlistKeys": stale_allowlist,
        "violations": all_violations,
        "errors": errors,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mapper-dir",
        type=Path,
        default=DEFAULT_MAPPER_DIR,
        help="Directory containing MyBatis *.xml mappers",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help="JSON report path (must stay inside var/ or system temp directory)",
    )
    parser.add_argument(
        "--strict-no-allowlist",
        action="store_true",
        help="Disable legacy SELECT_STAR allowlist (rejects every SELECT * unconditionally)",
    )
    args = parser.parse_args(argv)

    try:
        out_path = resolve_safe_output(args.output)
        is_default_repo_dir = args.mapper_dir.resolve() == DEFAULT_MAPPER_DIR.resolve()
        allowlist = {} if args.strict_no_allowlist else LEGACY_SELECT_STAR_ALLOWLIST
        report = audit_mapper_directory(
            args.mapper_dir,
            repo_root=ROOT,
            allowlist=allowlist,
            enforce_allowlist_hygiene=is_default_repo_dir and not args.strict_no_allowlist,
        )
    except Exception as exc:
        error_report = {
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "kind": "MYBATIS_SQL_SAFETY_AUDIT",
            "status": "FAIL",
            "errors": [str(exc)],
        }
        print(json.dumps(error_report, ensure_ascii=False, indent=2))
        return 1

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())
