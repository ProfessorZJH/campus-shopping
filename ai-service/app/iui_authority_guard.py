"""Single-truth OpenUI Lang authority guard & NFKC prose/literal sanitizer."""
from __future__ import annotations

import json, re, unicodedata
from typing import Any, Callable

_STR_PAT = r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\''
_STR_RE, _STR_SPLIT_RE, _OBJ_RE = re.compile(_STR_PAT), re.compile(rf"({_STR_PAT})"), re.compile(rf"\{{(?:[^\"'{{}}]|{_STR_PAT})*\}}")
_TOK_RE, _AUTO_TOK_RE, _CALL_OR_STR_RE = re.compile(rf"{_STR_PAT}|[()\[\]{{}},]"), re.compile(rf"{_STR_PAT}|[\"']|[()\[\]{{}}]"), re.compile(rf"{_STR_PAT}|(?<![A-Za-z0-9_.$@])(@?[A-Za-z_][A-Za-z0-9_]*)\(")
_NUM_RE, _PURE_NUM_RE, _UNIT_NUM_RE = re.compile(r"^-?\d+(?:\.\d+)?$"), re.compile(r"^-?\d+(?:\.\d+)?(?:\s*[+\-*/]\s*-?\d+(?:\.\d+)?)*$"), re.compile(r"(\d+(?:\.\d+)?)")
_PRICE_ASSIGN_RE = re.compile(r"^(\s*)(\$?[A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(-?\d+(?:\.\d+)?(?:\s*[+\-*/]\s*-?\d+(?:\.\d+)?)*)(\s*)$")
_QVAR_RE, _Q_SLOT_RE = re.compile(r"\$[A-Za-z_][A-Za-z0-9_]*"), re.compile(r"^\$q\d+$")
_NON_PRICE_VARS, _TOTAL_LIKE = frozenset({"$budget", "$people", "$sleepHour", "budget", "people", "sleepHour"}), frozenset({"total", "sum", "subtotal", "grandtotal", "amount", "cost", "price"})
_PACK_UNITS, _CHART_KEY_RE = frozenset({"瓶", "杯", "件", "份", "包", "盒", "袋", "罐", "个", "支", "提", "组", "桶", "听", "张", "本"}), re.compile(r"price|amount|cost|yuan", re.IGNORECASE)
_BTN_MAP, _BTN_SIZES, _BTN_VARS = {'"secondary"': '"outline", "primary"', '"primary"': '"solid", "primary"', '"danger"': '"solid", "danger"', '"success"': '"solid", "success"'}, frozenset({'"sm"', '"md"', '"lg"'}), frozenset({'"solid"', '"outline"', '"soft"', '"ghost"'})
_MUL_OP = r"(?:@?[A-Za-z_][A-Za-z0-9_]*\([^()]*\)|\([^()]*\)|\$?[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?)"
_INFIX_MUL_RE, _TOTAL_REF_RE = re.compile(rf"{_MUL_OP}(?:\s*\*\s*{_MUL_OP})+"), re.compile(r"@Yuan\(\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*\)|CampusBudgetSummary\([^,]+,\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*[,)]")
_TGTS, _EXEMPT_TGTS = frozenset({"CampusProductRow", "@Mul", "@LineTotal", "@AuthPrice", "@AuthStock", "@Sum", "@Yuan", "CampusBudgetSummary", "Table"}), frozenset({"CampusProductRow", "Table", "@AuthPrice", "@AuthStock", "@LineTotal", "Chart"})
_NFKC_TOKEN_RE = re.compile(r"(?:库存\s*:?\s*(?P<s1>\d+)|仅剩\s*(?P<s2>\d+)\s*[件瓶包份个]?)|¥\s*(?P<cnum>\d+(?:\.\d+)?)(?P<cunit>\s*/\s*(?:100ml|100g|[A-Za-z0-9\u4e00-\u9fa5]+))?|(?P<ynum>\d+(?:\.\d+)?)\s*(?:元|块)(?:(?P<yunit>\s*/\s*(?:100ml|100g|[A-Za-z0-9\u4e00-\u9fa5]+))|(?P<ysuf>以内|以下|左右|预算|内))?")

def _nfkc_with_index_map(text: str) -> tuple[str, list[int]]:
    pairs = [(c, i) for i, ch in enumerate(text) for c in unicodedata.normalize("NFKC", ch)]
    return "".join(c for c, _ in pairs), [i for _, i in pairs]

def _find_close(text: str, idx: int) -> int:
    depth = 0
    for m in _TOK_RE.finditer(text, idx):
        if (depth := depth + (1 if (t := m.group(0)) == "(" else (-1 if t == ")" else 0))) == 0 and t == ")":
            return m.start()
    return -1

def _split_args(s: str) -> list[str]:
    if not s.strip():
        return []
    args, start, depth = [], 0, 0
    for m in _TOK_RE.finditer(s):
        depth += 1 if (t := m.group(0)) in "([{" else (-1 if t in ")]}" and depth > 0 else 0)
        if t == "," and depth == 0:
            args.append(s[start : m.start()].strip())
            start = m.end()
    return args + [s[start:].strip()]

def _unquote(raw: str) -> str | None:
    s = (raw or "").strip()
    if len(s) < 2 or s[0] != s[-1] or s[0] not in ('"', "'"):
        return None
    try:
        return json.loads(s) if s[0] == '"' else s[1:-1]
    except Exception:
        return s[1:-1]

def _rewrite_calls(text: str, targets: frozenset[str], fn: Callable[[str, list[str]], str | None]) -> str:
    if "(" not in text:
        return text
    out, pos = [], 0
    while pos < len(text) and (m := _CALL_OR_STR_RE.search(text, pos)):
        if (name := m.group(1)) and name in targets and (cl := _find_close(text, m.end() - 1)) != -1:
            inner = _rewrite_calls(text[m.end() : cl], targets, fn)
            out.extend((text[pos : m.start()], rep if (rep := fn(name, _split_args(inner))) is not None else f"{name}({inner})"))
            pos = cl + 1
        else:
            out.append(text[pos : m.end()])
            pos = m.end()
    return "".join(out) + text[pos:]

def _outside_strings(text: str, fn: Callable[[str], str]) -> str:
    return "".join(fn(p) if i % 2 == 0 else p for i, p in enumerate(_STR_SPLIT_RE.split(text)))

def _valid_pc(item: dict[str, Any] | None) -> int | None:
    if not isinstance(item, dict) or item.get("tradable", True) is False or isinstance(raw := item.get("priceCent"), bool) or raw is None:
        return None
    return v if str(raw).lstrip("-").isdigit() and (v := int(raw)) > 0 else None

def _unit_cent(item: dict[str, Any]) -> int | None:
    return raw if (isinstance(raw := item.get("unitPriceCent"), int) and not isinstance(raw, bool) and raw > 0) else (int(round(float(m.group(1)) * 100)) if (m := _UNIT_NUM_RE.search(str(item.get("unitPriceLabel") or ""))) else None)

def _build_ctx(authority: dict[str, Any] | None, *, user_budget_cent: int | None = None) -> dict[str, Any]:
    auth = authority if isinstance(authority, dict) else {}
    raw = [it for it in (auth.get("items") or []) if isinstance(it, dict)]
    by_sku = {str(k): v for k, v in auth["itemsBySku"].items() if isinstance(v, dict)} if isinstance(auth.get("itemsBySku"), dict) else {str(it["skuId"]): it for it in raw if it.get("skuId")}
    bmax, tot = auth.get("budgetMaxCent"), auth.get("totalCent")
    rem = (bmax - tot) if (isinstance(bmax, int) and isinstance(tot, int) and bmax > tot > 0) else None
    summaries = {v for v in (tot, bmax, auth.get("remainingBudgetCent"), rem, user_budget_cent) if isinstance(v, int) and not isinstance(v, bool) and v > 0}
    valid = [it for it in by_sku.values() if _valid_pc(it) is not None]
    return {"by_sku": by_sku, "raw": raw, "valid": valid, "summaries": summaries, "prices": summaries | {pc for it in valid if (pc := _valid_pc(it)) is not None}, "units": {uc for it in valid if (uc := _unit_cent(it))}, "stocks": {max(0, int(it.get("available") or 0)) for it in valid}, "ub": user_budget_cent if isinstance(user_budget_cent, int) and user_budget_cent > 0 else None}

def _match_item(text: str, valid: list[dict[str, Any]]) -> dict[str, Any] | None:
    hits = {str(it["skuId"]): it for it in valid if len(t := str(it.get("title") or "").strip()) >= 2 and t in text}
    return next(iter(hits.values())) if len(hits) == 1 else None

def _scrub_text(text: str, ctx: dict[str, Any], *, item: dict[str, Any] | None = None, force: bool = False, auto_bind: bool = False) -> str:
    if not text or not _NFKC_TOKEN_RE.search((ni := _nfkc_with_index_map(text))[0]):
        return text
    norm, imap, it, out, last = ni[0], ni[1], (item if item is not None else (_match_item(text, ctx["valid"]) if auto_bind else None)), [], 0
    for m in _NFKC_TOKEN_RE.finditer(norm):
        s_i, e_i = imap[m.start()], imap[m.end() - 1] + 1
        orig = text[s_i:e_i]
        has_fw_digit = any("\uff10" <= c <= "\uff19" for c in orig)
        if (s_raw := m.group("s1") or m.group("s2")) is not None:
            rep = f"库存 {max(0, int(it.get('available') or 0))}" if it else (orig if (not has_fw_digit and int(s_raw) in ctx["stocks"]) else "实时库存")
        else:
            cent, u_raw, ysuf, ub = int(round(float(m.group("cnum") or m.group("ynum")) * 100)), m.group("cunit") or m.group("yunit") or "", m.group("ysuf") or "", ctx["ub"]
            if not has_fw_digit and ysuf == "左右" and ub and abs(int(round(cent * 1.25)) - ub) <= 100:
                rep = orig
            elif u_raw and u_raw.lstrip(" /") not in _PACK_UNITS:
                ul, uc = (str(it.get("unitPriceLabel") or "").strip(), _unit_cent(it)) if it else ("", None)
                rep = ((orig if (not has_fw_digit and cent == uc) else ul) if (ul and uc) else "实时锁定价") if it else (orig if (not has_fw_digit and cent in ctx["units"]) else "实时锁定价")
            else:
                bp = _valid_pc(it) if it is not None else None
                rep = (orig if (not has_fw_digit and cent in ctx["prices"]) else "实时锁定价") if it is None else ("实时锁定价" if bp is None else (f"¥{bp / 100:.2f}" if (force or has_fw_digit or (cent != bp and cent not in ctx["summaries"])) else orig))
        out.extend((text[last:s_i], rep))
        last = e_i
    return "".join(out) + text[last:]

def sanitize_prose_with_authority(text: str, authority: dict[str, Any] | None, *, user_budget_cent: int | None = None) -> str:
    """Unified NFKC prose sanitizer for pre-lock lead_md, fast-lane tail_md, and Round 1 prose."""
    return _scrub_text(text, _build_ctx(authority, user_budget_cent=user_budget_cent), auto_bind=False)

def _scrub_expr_strings(expr: str, ctx: dict[str, Any], *, item: dict[str, Any] | None = None, force: bool = False) -> str:
    return _STR_RE.sub(lambda m: json.dumps(sc, ensure_ascii=False) if (dec := _unquote(m.group(0))) is not None and (sc := _scrub_text(dec, ctx, item=item, force=force, auto_bind=item is None)) != dec else m.group(0), expr) if ('"' in expr or "'" in expr) else expr

def _collect_campus_row_var_bindings(text: str) -> dict[str, str]:
    b: dict[str, str] = {}
    _rewrite_calls(text, frozenset({"CampusProductRow"}), lambda _n, a: (b.__setitem__(a[5].strip(), sid) if len(a) >= 6 and (sid := _unquote(a[0])) and a[5].strip().startswith("$") and len(a[5].strip()) >= 2 else None) and None)
    return b

def _collect_numeric_price_assignments(text: str, *, excluded_vars: set[str] | frozenset[str] = frozenset()) -> dict[str, str]:
    return {m.group(2): m.group(4) for ln in (text or "").splitlines() if ln.strip() and not ln.lstrip().startswith("#") and (m := _PRICE_ASSIGN_RE.match(ln)) and m.group(2) not in _NON_PRICE_VARS and m.group(2) not in excluded_vars and not _Q_SLOT_RE.fullmatch(m.group(2))}

def _chart_num(kc: str, vs: str, mt: dict[str, Any] | None, ctx: dict[str, Any]) -> str:
    is_u = "unit" in kc.lower()
    if mt is not None:
        return str(round(c / 100.0, 2)) if (c := (_unit_cent(mt) if is_u else _valid_pc(mt))) else "0"
    return vs if int(round(float(vs) * 100)) in (ctx["units"] if is_u else ctx["prices"]) else "0"

def _scrub_chart_obj(match: re.Match[str], ctx: dict[str, Any]) -> str:
    pairs = [(p.split(":", 1)[0], p.split(":", 1)[1]) if ":" in p else (p, None) for p in _split_args(match.group(0)[1:-1])]
    if not any(v is not None and _CHART_KEY_RE.search(k.strip().strip("\"'")) for k, v in pairs):
        return match.group(0)
    sk = next((_unquote(v) for k, v in pairs if v and k.strip().strip("\"'").lower() == "skuid"), None)
    nm = next((_unquote(v) for k, v in pairs if v and k.strip().strip("\"'").lower() in ("name", "title") and _unquote(v)), "")
    mt = (cand if sk and _valid_pc(cand := ctx["by_sku"].get(sk)) is not None else None) or (_match_item(nm or "", ctx["valid"]) if nm else None)
    return "{" + ", ".join(f"{k.strip()}: {_chart_num(kc, vs, mt, ctx)}" if (v is not None and _CHART_KEY_RE.search(kc := k.strip().strip("\"'")) and _NUM_RE.fullmatch(vs := v.strip())) else (f"{k.strip()}: {v.strip()}" if v is not None else k) for k, v in pairs) + "}"

def enforce_authoritative_campus_rows(openui_line: str, authority: dict[str, Any], *, var_sku_overrides: dict[str, str] | None = None, price_var_overrides: dict[str, str] | None = None) -> str:
    """Two-pass authoritative compiler: @LineTotal/@AuthPrice/@AuthStock + universal NFKC scrubber."""
    if not openui_line or not isinstance(authority, dict) or not (ctx := _build_ctx(authority))["by_sku"]:
        return openui_line
    by_sku, raw_items, explicit_b = ctx["by_sku"], ctx["raw"], {**_collect_campus_row_var_bindings(openui_line), **(var_sku_overrides or {})}
    var_to_sku, invalid_vars = {}, set()
    for idx, it in enumerate(raw_items, start=1):
        for qk in [f"$q{idx}"] + ([f"$q{it['slot']}"] if isinstance(it.get("slot"), int) and it["slot"] >= 1 else []):
            if qk not in explicit_b:
                var_to_sku.__setitem__(qk, str(it["skuId"])) if _valid_pc(it) is not None else invalid_vars.add(qk)
    for qv, sid in explicit_b.items():
        (var_to_sku.__setitem__(qv, sid), invalid_vars.discard(qv)) if _valid_pc(by_sku.get(sid)) is not None else (var_to_sku.pop(qv, None), invalid_vars.add(qv))
    row_pairs = [(q, s) for q, s in explicit_b.items() if var_to_sku.get(q) == s] or ([] if explicit_b else [(f"$q{i}", str(it["skuId"])) for i, it in enumerate(raw_items, start=1) if _valid_pc(it) is not None])
    canon_total = "@Sum([" + ", ".join(f"@LineTotal({json.dumps(s, ensure_ascii=False)}, {q})" for q, s in row_pairs) + "])" if row_pairs else "0"
    pvars = {**(price_var_overrides or {}), **_collect_numeric_price_assignments(openui_line, excluded_vars=set(var_to_sku) | invalid_vars)}
    pvar_skus, used_as_total = {}, set()
    for ln in openui_line.splitlines():
        if ln.strip() and not ln.lstrip().startswith("#"):
            used_as_total.update(t for cm in _TOTAL_REF_RE.finditer(ln) if (t := cm.group(1) or cm.group(2)) in pvars)
            if ("@Mul" in ln or "*" in ln) and len(qvs := {v for v in _QVAR_RE.findall(ln) if v in var_to_sku or v in invalid_vars}) == 1:
                [pvar_skus.setdefault(t, set()).add(var_to_sku.get(next(iter(qvs)), "")) for t in re.findall(r"\$?[A-Za-z_][A-Za-z0-9_]*", ln) if t in pvars]

    def _compile_q(expr: str) -> str | None:
        qvs = set() if (set(dvars := _QVAR_RE.findall(expr)) & _NON_PRICE_VARS) else {v for v in dvars if v in var_to_sku or v in invalid_vars or _Q_SLOT_RE.fullmatch(v)}
        return (f"@LineTotal({json.dumps(var_to_sku[qv], ensure_ascii=False)}, {qv})" if (qv := next(iter(qvs))) in var_to_sku else "0") if len(qvs) == 1 else None

    def _rw(name: str, a: list[str]) -> str | None:
        if name == "CampusProductRow":
            if len(a) < 6 or not (sid := _unquote(a[0])) or _valid_pc(it := by_sku.get(sid)) is None or it is None:
                return 'Caption("")'
            sl, tl, img = json.dumps(sid, ensure_ascii=False), json.dumps(str(it.get("title") or (_unquote(a[1]) or "")), ensure_ascii=False), str(it.get("imageUrl") or "")
            oa = [sl, tl, _scrub_expr_strings(a[2], ctx, item=it, force=True), f"@AuthPrice({sl})", f"@AuthStock({sl})", a[5].strip()] + ([json.dumps(img, ensure_ascii=False)] if (img or len(a) >= 8) else []) + ([_scrub_expr_strings(a[7], ctx, item=it, force=True)] if len(a) >= 8 else [])
            return "CampusProductRow(" + ", ".join(oa) + ")"
        if name == "@Mul":
            return _compile_q(", ".join(a))
        if name == "@LineTotal" and len(a) == 2:
            sid, qv = _unquote(a[0]), a[1].strip()
            ts = "" if (qv in invalid_vars or (qv not in var_to_sku and _Q_SLOT_RE.fullmatch(qv))) else var_to_sku.get(qv, sid or "")
            return "0" if _valid_pc(by_sku.get(ts)) is None else (f"@LineTotal({json.dumps(ts, ensure_ascii=False)}, {qv})" if ts != sid else None)
        if name in ("@AuthPrice", "@AuthStock") and len(a) == 1:
            return "0" if not (sid := _unquote(a[0])) or _valid_pc(by_sku.get(sid)) is None else None
        if name == "@Sum" and len(a) == 1 and a[0].startswith("[") and a[0].endswith("]"):
            el = _split_args(a[0][1:-1])
            if el and all(_PURE_NUM_RE.fullmatch(e) or (e in pvars and e not in pvar_skus) for e in el):
                return canon_total if not all(e == "0" for e in el) else None
            ne = ["0" if (_PURE_NUM_RE.fullmatch(e) and e != "0") else e for e in el]
            return "@Sum([" + ", ".join(ne) + "])" if ne != el else None
        if name == "@Yuan" and len(a) == 1 and _PURE_NUM_RE.fullmatch(a[0]) and a[0] != "0":
            return f"@Yuan({canon_total})"
        if name == "CampusBudgetSummary" and len(a) >= 2 and _PURE_NUM_RE.fullmatch(a[1]) and a[1] != "0":
            return "CampusBudgetSummary(" + ", ".join([a[0], canon_total, *a[2:]]) + ")"
        if name == "Table" and len(a) >= 2 and a[1].startswith("[") and a[1].endswith("]"):
            rows = _split_args(a[1][1:-1])
            nrs = [f"[{', '.join(_scrub_expr_strings(c, ctx, item=_match_item(' '.join(_unquote(x) or '' for x in cs), ctx['valid'])) for c in cs)}]" if (r.startswith("[") and r.endswith("]") and (cs := _split_args(r[1:-1])) is not None) else r for r in rows]
            return "Table(" + ", ".join([a[0], "[" + ", ".join(nrs) + "]", *a[2:]]) + ")" if nrs != rows else None
        return None

    out_parts = []
    for raw_ln in openui_line.splitlines(keepends=True):
        body, nl = raw_ln.rstrip("\r\n"), raw_ln[len(raw_ln.rstrip("\r\n")) :]
        if not body.strip() or body.lstrip().startswith("#"):
            out_parts.append(raw_ln)
            continue
        if (ma := _PRICE_ASSIGN_RE.match(body)) and (vn := ma.group(2)) not in _NON_PRICE_VARS and not _Q_SLOT_RE.fullmatch(vn):
            skus = pvar_skus.get(vn)
            rhs = (("@AuthPrice(" + json.dumps(sid, ensure_ascii=False) + ")") if (sid := next(iter(skus))) else "0") if (skus and len(skus) == 1) else (canon_total if (vn in used_as_total or vn.lower() in _TOTAL_LIKE) else ("0" if (skus and ma.group(4) != "0") else None))
            if rhs is not None:
                out_parts.append(f"{ma.group(1)}{vn}{ma.group(3)}{rhs}{ma.group(5)}{nl}")
                continue
        cur = _outside_strings(_rewrite_calls(body, _TGTS, _rw), lambda s: _INFIX_MUL_RE.sub(lambda m: _compile_q(m.group(0)) or m.group(0), s) if "*" in s else s)
        cur = _OBJ_RE.sub(lambda m: _scrub_chart_obj(m, ctx), cur) if "{" in cur else cur
        held: list[str] = []
        masked = _scrub_expr_strings(_rewrite_calls(cur, _EXEMPT_TGTS, lambda nm, a: (held.append(f"{nm}({', '.join([a[0], _scrub_expr_strings(a[1], ctx), *a[2:]] if (nm == 'Chart' and len(a) >= 2) else a)})"), f"\x01E{len(held) - 1}\x01")[1]), ctx)
        for idx_h in range(len(held) - 1, -1, -1):
            masked = masked.replace(f"\x01E{idx_h}\x01", held[idx_h])
        out_parts.append(masked + nl)
    return "".join(out_parts)

def _auto_close_unbalanced_delimiters(line: str) -> str:
    st, ps, cs = [], {"(": ")", "[": "]", "{": "}"}, {")": "(", "]": "[", "}": "{"}
    for m in _AUTO_TOK_RE.finditer(line):
        if (t := m.group(0)) in ('"', "'"):
            return line + t + "".join(ps[c] for c in reversed(st))
        st.append(t) if t in ps else (st.pop() if (t in cs and st and st[-1] == cs[t]) else None)
    return line + "".join(ps[c] for c in reversed(st))

def verify_and_hotpatch_openui_program(openui_code: str, authority: dict[str, Any], *, var_sku_overrides: dict[str, str] | None = None, price_var_overrides: dict[str, Any] | None = None) -> tuple[str, list[str]]:
    """Zero-blocking end-of-stream static structural hotpatch + full authoritative rewrite."""
    if not openui_code:
        return "", []
    ends_nl, raw = openui_code.endswith("\n"), openui_code.splitlines()
    closed = [ln if (not ln.strip() or ln.lstrip().startswith("#")) else _auto_close_unbalanced_delimiters(ln) for ln in raw]
    mv = {**(var_sku_overrides or {}), **_collect_campus_row_var_bindings(joined := "\n".join(closed))}
    mpv = {**(price_var_overrides or {}), **_collect_numeric_price_assignments(joined, excluded_vars=set(mv))}
    def _hp(name: str, a: list[str]) -> str | None:
        if name in ("HtmlView", "YouTube"):
            return 'Caption("")'
        if name == "Card" and len(a) >= 2:
            return f"Card({a[0]})" if _NUM_RE.fullmatch(a[1].strip()) else ((f"Card({a[0]})" if a[1].strip() == "null" else f"Card({a[0]}, {a[1]})") if (len(a) >= 3 and any(_NUM_RE.fullmatch(e.strip()) and float(e.strip()) > 6 for e in a[2:])) else None)
        if name == "Button" and len(a) >= 3:
            a2, a3 = a[2].strip(), (a[3].strip() if len(a) >= 4 else "")
            if len(a) == 4 and a3 in _BTN_SIZES:
                return f"Button({a[0]}, {a[1]}, {_BTN_MAP[a2]}, {a3})" if a2 in _BTN_MAP else (f'Button({a[0]}, {a[1]}, {a2}, "primary", {a3})' if a2 in _BTN_VARS else None)
            if len(a) == 3 and a2 in _BTN_MAP and a2 != '"success"':
                return f"Button({a[0]}, {a[1]}, {_BTN_MAP[a2]})"
            return "Button(" + ", ".join([a[0], a[1], '"outline"' if a2 == '"secondary"' else '"solid"', *a[3:]]) + ")" if (len(a) >= 5 and a2 in ('"secondary"', '"primary"')) else None
        return None
    mid = [ln if (not o.strip() or o.lstrip().startswith("#")) else _rewrite_calls(_outside_strings(ln, lambda s: s.replace("@FormatNumber(", "@Format(")), frozenset({"HtmlView", "YouTube", "Card", "Button"}), _hp) for o, ln in zip(raw, closed)]
    patched = enforce_authoritative_campus_rows("\n".join(mid), authority, var_sku_overrides=mv, price_var_overrides=mpv).splitlines()
    return "\n".join(patched) + ("\n" if ends_nl else ""), [n.strip() for o, n in zip(raw, patched) if o.strip() and not o.lstrip().startswith("#") and n != o]
