#!/usr/bin/env python3
"""Independent Python Cross-Language Contract & Structural Verifier for Phase 01 (R1 Hardened).

Does NOT trust Node.js summary booleans. Independently performs:
1. Python jsonschema Draft 2020-12 validation of:
   - spec/component-registry.json against spec/component.schema.json
   - every corpus case in conformance-corpus.json against spec/corpus-case.schema.json
   - every emitted Document AST (12 examples + 126 corpus cases + 30 streaming prefixes)
     against spec/ast.schema.json + spec/diagnostic.schema.json
2. Independent EBNF grammar verification (spec/language.ebnf):
   - Parses all ISO-14977-style productions
   - Verifies zero undefined non-terminals and reachability from Document root
3. Independent UTF-8 byte-span & exact byte-slice verification directly on raw UTF-8 bytes
4. Independent hard safety & streaming invariants:
   - Every unclosed JavaScriptBlock MUST NEVER have executionEligibility == "ELIGIBLE"
   - Every ErrorNode MUST have executionEligibility == "BLOCKED_INVALID"
   - Every PendingNode MUST have executionEligibility == "DEFERRED_INCOMPLETE"
   - Zero forbidden DOM/Vue/React/credential markers anywhere in serialized AST JSON
5. Independent R1 P01-03 verification:
   - Verifies prefix + continuation == input (both Unicode string and raw UTF-8 bytes) for ALL streaming_prefix cases
   - Independently derives actual recovery mode from AST + diagnostics and asserts == expectedRecovery.mode
   - Verifies preserved healthy committed top-level nodes >= preservedCommittedBlocksMin
   - Verifies finalExpectation.uiBlockCount & finalExpectation.jsBlockCount
6. Independent corpus deduplication & 34-tag coverage verification
7. Independent Python lexical cross-check & zero absolute path hygiene check
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

SCRIPTS_PHASE01_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_PHASE01_DIR.parents[2]
DOCS_PHASE01_DIR = REPO_ROOT / "docs" / "architecture" / "intelligent-ui-reconstruction" / "phase-01"
SPEC_DIR = DOCS_PHASE01_DIR / "spec"
EXAMPLES_DIR = DOCS_PHASE01_DIR / "examples"
FIXTURES_DIR = DOCS_PHASE01_DIR / "fixtures"
DEFAULT_RESULTS_DIR = SCRIPTS_PHASE01_DIR / "results"
DEFAULT_INTERMEDIATE_DIR = REPO_ROOT / "var" / "verify" / "phase-01"

MANDATORY_34_COVERAGE_TAGS = frozenset(
    {
        "pure_markdown",
        "single_ui",
        "multi_ui",
        "markdown_ui_interleaving",
        "js_jsx_interleaving",
        "zero_newline",
        "utf8_chinese",
        "emoji",
        "utf8_cross_byte_split",
        "crlf",
        "escape_chars",
        "template_literal",
        "comments",
        "jsx_nesting",
        "attr_expression",
        "nested_quotes",
        "markdown_fenced_code",
        "markdown_inline_code",
        "delimiter_conflict",
        "incomplete_js",
        "incomplete_jsx",
        "multi_scope",
        "state_init",
        "derived_state",
        "event_callback",
        "unauthorized_capability",
        "error_recovery",
        "depth_limit",
        "node_limit",
        "same_var_isolation",
        "dynamic_list_key",
        "resource_declaration",
        "authority_boundary",
        "complex_algorithm",
    }
)

KEYWORDS_KEEP = frozenset(
    {
        "js", "const", "let", "var", "function", "return", "if", "else", "for", "of",
        "while", "switch", "case", "default", "try", "catch", "finally", "state", "derived",
        "batch", "resource", "scope", "block", "document", "true", "false", "null", "value",
        "bind", "key", "slot", "title", "label", "min", "max", "step", "variant", "tone",
        "eval", "fetch", "window", "host", "java", "async", "class", "new", "import", "export",
    }
)


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def build_schema_validators() -> dict[str, Draft202012Validator]:
    diag_schema = load_json(SPEC_DIR / "diagnostic.schema.json")
    ast_schema = load_json(SPEC_DIR / "ast.schema.json")
    comp_schema = load_json(SPEC_DIR / "component.schema.json")
    corpus_schema = load_json(SPEC_DIR / "corpus-case.schema.json")

    registry = Registry().with_resources(
        [
            (diag_schema["$id"], Resource.from_contents(diag_schema)),
            ("diagnostic.schema.json", Resource.from_contents(diag_schema)),
            (ast_schema["$id"], Resource.from_contents(ast_schema)),
            (comp_schema["$id"], Resource.from_contents(comp_schema)),
            (corpus_schema["$id"], Resource.from_contents(corpus_schema)),
        ]
    )
    return {
        "ast": Draft202012Validator(ast_schema, registry=registry),
        "component": Draft202012Validator(comp_schema, registry=registry),
        "corpus": Draft202012Validator(corpus_schema, registry=registry),
        "diagnostic": Draft202012Validator(diag_schema, registry=registry),
    }


def derive_actual_recovery_mode_py(final_ast: dict[str, Any], prefix_ast: dict[str, Any] | None) -> str:
    """Independent Python derivation of actual recovery mode purely from AST + diagnostics."""
    diags = final_ast.get("diagnostics", [])
    if any(d.get("recoveryAction") == "reject_document" or d.get("recoverable") is False for d in diags):
        return "whole_document_reject"
    if any(d.get("severity") == "error" for d in diags) or any(
        c.get("type") == "ErrorNode" for c in final_ast.get("children", [])
    ):
        return "local_block_isolation"
    if any(d.get("code") == "IUI-W101" for d in diags) or any(
        c.get("type") == "Markdown" and c.get("escapedRawHtmlCount", 0) > 0
        for c in final_ast.get("children", [])
    ):
        return "escape_raw_html"
    if prefix_ast is not None:
        if prefix_ast.get("sourceMeta", {}).get("streamTermination") == "STREAMING" and (
            prefix_ast.get("completionStatus") in ("PENDING", "PREVIEWABLE")
            or prefix_ast.get("commitBoundary", {}).get("pendingTailKind") != "NONE"
            or any(d.get("severity") == "info" for d in prefix_ast.get("diagnostics", []))
            or prefix_ast.get("sourceMeta", {}).get("totalBytes", 0)
            < final_ast.get("sourceMeta", {}).get("totalBytes", 0)
        ):
            return "streaming_preview"
    return "none"


def inspect_prefix_execution_regions_py(prefix_ast: dict[str, Any]) -> dict[str, int]:
    """Independent Python node-region execution inspection for bidirectional jsExecutionForbidden check."""
    unclosed_eligible = 0
    deferred = 0
    eligible_top = 0

    def walk(node: dict[str, Any]) -> None:
        nonlocal unclosed_eligible, deferred
        ntype = node.get("type")
        ex = node.get("executionEligibility")
        if ntype == "JavaScriptBlock" and not node.get("closed") and ex == "ELIGIBLE":
            unclosed_eligible += 1
        if ntype == "PendingNode" and ex == "ELIGIBLE":
            unclosed_eligible += 1
        if ex == "DEFERRED_INCOMPLETE":
            deferred += 1
        for a in node.get("attributes", []):
            if a.get("executionEligibility") == "DEFERRED_INCOMPLETE":
                deferred += 1
        for ev in node.get("events", []):
            if ev.get("completionStatus") == "PENDING" and ev.get("executionEligibility") == "ELIGIBLE":
                unclosed_eligible += 1
            if ev.get("executionEligibility") == "DEFERRED_INCOMPLETE":
                deferred += 1
        for ch in node.get("children", []):
            walk(ch)

    for ch in prefix_ast.get("children", []):
        if ch.get("type") in ("JavaScriptBlock", "JSXElement", "JSXFragment") and ch.get("executionEligibility") == "ELIGIBLE":
            eligible_top += 1
        walk(ch)
    return {
        "unclosed_eligible": unclosed_eligible,
        "deferred": deferred,
        "eligible_top": eligible_top,
    }


def verify_ebnf_grammar(ebnf_path: Path) -> dict[str, Any]:
    text = ebnf_path.read_text(encoding="utf-8")
    no_comments = re.sub(r"\(\*.*?\*\)", "", text, flags=re.S)
    productions: dict[str, str] = {}
    for stmt in no_comments.split(";"):
        stmt = stmt.strip()
        if not stmt or "=" not in stmt:
            continue
        lhs, rhs = stmt.split("=", 1)
        productions[lhs.strip()] = rhs.strip()

    defined = set(productions.keys())
    undefined_refs: list[str] = []
    edges: dict[str, set[str]] = {}
    for lhs, rhs in productions.items():
        cleaned = re.sub(r"\?.*?\?", " ", rhs, flags=re.S)
        cleaned = re.sub(r'"[^"]*"', " ", cleaned)
        cleaned = re.sub(r"'[^']*'", " ", cleaned)
        refs = set(re.findall(r"\b[A-Za-z][A-Za-z0-9_]*\b", cleaned))
        edges[lhs] = refs
        for r in sorted(refs):
            if r not in defined:
                undefined_refs.append(f"{lhs} -> {r}")

    reachable: set[str] = set()
    stack = ["Document"] if "Document" in defined else []
    while stack:
        cur = stack.pop()
        if cur in reachable:
            continue
        reachable.add(cur)
        for nxt in edges.get(cur, set()):
            if nxt in defined and nxt not in reachable:
                stack.append(nxt)

    unreachable = sorted(defined - reachable)
    return {
        "productionCount": len(defined),
        "hasDocumentRoot": "Document" in defined,
        "undefinedReferences": undefined_refs,
        "unreachableProductions": unreachable,
        "valid": ("Document" in defined) and len(undefined_refs) == 0 and len(unreachable) == 0,
    }


def compute_line_col_map(raw_bytes: bytes, is_streaming: bool = False) -> dict[int, tuple[int, int]]:
    text = raw_bytes.decode("utf-8", errors="strict")
    mapping: dict[int, tuple[int, int]] = {}
    byte_off = 0
    line = 1
    col = 1
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        ch_len = len(ch.encode("utf-8"))
        mapping[byte_off] = (line, col)
        if ch == "\r" and i + 1 < n and text[i + 1] == "\n":
            mapping[byte_off + 1] = (line, col + 1)
            byte_off += 2
            line += 1
            col = 1
            i += 2
            continue
        if ch == "\r" and i + 1 == n and is_streaming:
            byte_off += 1
            col += 1
            i += 1
            continue
        byte_off += ch_len
        if ch == "\n" or ch == "\r":
            line += 1
            col = 1
        else:
            col += 1
        i += 1
    mapping[byte_off] = (line, col)
    return mapping


def verify_ast_utf8_spans_and_invariants(case_id: str, raw_text: str, ast: dict[str, Any]) -> list[str]:
    errs: list[str] = []
    raw_bytes = raw_text.encode("utf-8")
    total_bytes = len(raw_bytes)

    if ast["sourceMeta"]["totalBytes"] != total_bytes:
        errs.append(f"{case_id}: Python totalBytes={total_bytes} != AST {ast['sourceMeta']['totalBytes']}")

    is_streaming = ast["sourceMeta"].get("streamTermination") == "STREAMING"
    lc_map = compute_line_col_map(raw_bytes, is_streaming=is_streaming)

    def check_span(span: dict[str, Any], label: str, parent_span: dict[str, Any] | None = None, synthetic: bool = False) -> None:
        sb = span["startByte"]
        eb = span["endByte"]
        if sb < 0 or eb < sb or eb > total_bytes:
            errs.append(f"{case_id} {label}: invalid span [{sb},{eb}) vs {total_bytes}")
            return
        if parent_span and not synthetic:
            if sb < parent_span["startByte"] or eb > parent_span["endByte"]:
                errs.append(f"{case_id} {label}: [{sb},{eb}) escapes parent [{parent_span['startByte']},{parent_span['endByte']})")
        if sb in lc_map:
            el, ec = lc_map[sb]
            if (span["startLine"], span["startColumn"]) != (el, ec):
                errs.append(f"{case_id} {label}: start line:col AST=({span['startLine']},{span['startColumn']}) != Python=({el},{ec}) at byte {sb}")
        if eb in lc_map:
            el, ec = lc_map[eb]
            if (span["endLine"], span["endColumn"]) != (el, ec):
                errs.append(f"{case_id} {label}: end line:col AST=({span['endLine']},{span['endColumn']}) != Python=({el},{ec}) at byte {eb}")

    check_span(ast["sourceSpan"], "Document")

    def walk(node: dict[str, Any], parent_span: dict[str, Any]) -> None:
        ntype = node["type"]
        nid = node.get("identity", {}).get("nodeId", ntype)
        span = node["sourceSpan"]
        check_span(span, nid, parent_span, bool(node.get("synthetic", False)))

        raw_slice = raw_bytes[span["startByte"] : span["endByte"]].decode("utf-8", errors="replace")
        if ntype == "Markdown" and raw_slice != node["raw"]:
            errs.append(f"{case_id} {nid}: Markdown byte slice != node.raw")
        if ntype == "JavaScriptBlock":
            if not raw_slice.startswith(":::js"):
                errs.append(f"{case_id} {nid}: JavaScriptBlock byte slice does not start with ':::js'")
            if not node["closed"] and node["executionEligibility"] == "ELIGIBLE":
                errs.append(f"{case_id} {nid}: HARD INVARIANT VIOLATION — unclosed JS block marked ELIGIBLE")
        if ntype == "JSXElement":
            if not raw_slice.startswith(f"<{node['componentName']}"):
                errs.append(f"{case_id} {nid}: JSXElement byte slice does not start with '<{node['componentName']}'")
        if ntype == "JSXFragment":
            if not raw_slice.startswith("<>"):
                errs.append(f"{case_id} {nid}: JSXFragment byte slice does not start with '<>'")
        if ntype == "PendingNode" and node["executionEligibility"] != "DEFERRED_INCOMPLETE":
            errs.append(f"{case_id} {nid}: PendingNode must be DEFERRED_INCOMPLETE")
        if ntype == "ErrorNode" and node["executionEligibility"] != "BLOCKED_INVALID":
            errs.append(f"{case_id} {nid}: ErrorNode must be BLOCKED_INVALID")

        for sub_key in ("stateDeclarations", "derivedDeclarations", "resourceReferences", "attributes", "events"):
            for sub in node.get(sub_key, []):
                check_span(sub["sourceSpan"], sub.get("identity", {}).get("nodeId", sub_key), span, bool(sub.get("synthetic", False)))
        for ch in node.get("children", []):
            walk(ch, span)

    for ch in ast.get("children", []):
        walk(ch, ast["sourceSpan"])

    serialized = json.dumps(ast, ensure_ascii=False)
    for forbidden_marker in ("HTMLElement", "__vue__", "$$typeof", "ReactElement", "sk-proj-"):
        if forbidden_marker in serialized:
            errs.append(f"{case_id}: forbidden framework/credential marker '{forbidden_marker}' found in AST")

    return errs


def structural_fingerprint(src: str) -> str:
    s = re.sub(r'"(?:\\.|[^"\\])*"', '"STR"', src)
    s = re.sub(r"'(?:\\.|[^'\\])*'", "'STR'", s)
    s = re.sub(r"\b\d+(?:\.\d+)?\b", "NUM", s)
    s = re.sub(
        r"\b[a-z_][a-zA-Z0-9_]*\b",
        lambda m: m.group(0) if m.group(0) in KEYWORDS_KEEP else "ID",
        s,
    )
    return re.sub(r"\s+", " ", s).strip()


def independent_python_markdown_fence_check(text: str) -> bool:
    lines = text.splitlines()
    in_fence = False
    fence_char = ""
    fence_len = 0
    for line in lines:
        stripped = line.lstrip(" ")
        if not in_fence:
            m = re.match(r"^(`{3,}|~{3,})", stripped)
            if m:
                in_fence = True
                fence_char = m.group(1)[0]
                fence_len = len(m.group(1))
                continue
            clean = re.sub(r"``[^`]*``|`[^`]*`", "", line)
            clean = clean.replace(r"\:::js", "").replace(r"\:::", "").replace(r"\<>", "")
            clean = re.sub(r"\\<[A-Z]", "", clean)
            if ":::js" in clean or re.search(r"<[A-Z][A-Za-z0-9]*[\s/>]|<>", clean):
                return False
        else:
            if re.match(rf"^{re.escape(fence_char)}{{{fence_len},}}\s*$", stripped):
                in_fence = False
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description="Independent Python Phase 01 cross-language verifier")
    parser.add_argument("--corpus-path", type=Path, default=FIXTURES_DIR / "conformance-corpus.json")
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument("--intermediate-dir", type=Path, default=DEFAULT_INTERMEDIATE_DIR)
    args = parser.parse_args()

    corpus_path: Path = args.corpus_path.resolve()
    results_dir: Path = args.results_dir.resolve()
    intermediate_dir: Path = args.intermediate_dir.resolve()

    validators = build_schema_validators()
    errors: list[str] = []

    required_files = [
        SPEC_DIR / "language.ebnf",
        SPEC_DIR / "language-version.json",
        SPEC_DIR / "ast.schema.json",
        SPEC_DIR / "component.schema.json",
        SPEC_DIR / "component-registry.json",
        SPEC_DIR / "diagnostic.schema.json",
        SPEC_DIR / "corpus-case.schema.json",
        EXAMPLES_DIR / "complex-examples.json",
        corpus_path,
        FIXTURES_DIR / "streaming-golden-prefixes.json",
        intermediate_dir / "canonical_ast_bundle.json",
    ]
    missing = [str(p) for p in required_files if not p.exists()]
    if missing:
        print(json.dumps({"allPassed": False, "missingFiles": missing}, indent=2))
        return 1

    ebnf_report = verify_ebnf_grammar(SPEC_DIR / "language.ebnf")
    if not ebnf_report["valid"]:
        errors.append(f"EBNF grammar invalid: {ebnf_report}")

    comp_reg = load_json(SPEC_DIR / "component-registry.json")
    comp_errs = [e.message for e in validators["component"].iter_errors(comp_reg)]
    if comp_errs:
        errors.extend([f"component-registry.json: {m}" for m in comp_errs])

    for comp in comp_reg["components"]:
        for p in comp["props"]:
            if p["isBusinessCritical"] and p["hasDefault"]:
                errors.append(f"Business-critical prop {comp['name']}.{p['name']} MUST NOT have a default value")

    corpus_doc = load_json(corpus_path)
    cases = corpus_doc["cases"]
    cat_counts = {"valid_complete": 0, "invalid_complete": 0, "streaming_prefix": 0}
    seen_ids: set[str] = set()
    seen_exact_inputs: dict[str, str] = {}
    seen_struct_fps: dict[str, str] = {}
    covered_tags: set[str] = set()
    corpus_schema_errors = 0
    duplicate_inputs: list[str] = []
    duplicate_structural: list[str] = []
    md_crosscheck_checked = 0
    continuation_checks_passed = 0
    recovery_mode_checks_passed = 0

    for c in cases:
        cid = c["id"]
        if cid in seen_ids:
            errors.append(f"Duplicate corpus id {cid}")
        seen_ids.add(cid)
        cat_counts[c["category"]] = cat_counts.get(c["category"], 0) + 1
        covered_tags.update(c.get("coverageTags", []))

        for e in validators["corpus"].iter_errors(c):
            corpus_schema_errors += 1
            errors.append(f"corpus-case schema error {cid}: {e.message}")

        raw_in = c["input"]
        if raw_in in seen_exact_inputs:
            duplicate_inputs.append(f"{cid} == {seen_exact_inputs[raw_in]}")
        else:
            seen_exact_inputs[raw_in] = cid

        fp = structural_fingerprint(raw_in)
        if fp in seen_struct_fps:
            duplicate_structural.append(f"{cid} ~= {seen_struct_fps[fp]}")
        else:
            seen_struct_fps[fp] = cid

        # Independent Python R1 P01-03 check: streaming_prefix MUST satisfy prefix + continuation == input (str & UTF-8 bytes)
        if c["category"] == "streaming_prefix":
            pref = c.get("prefix")
            cont = c.get("continuation")
            if not isinstance(pref, str) or not isinstance(cont, str):
                errors.append(f"{cid}: missing string prefix/continuation")
            elif pref + cont != raw_in:
                errors.append(f"{cid}: Python check failed — prefix + continuation != input")
            elif pref.encode("utf-8") + cont.encode("utf-8") != raw_in.encode("utf-8"):
                errors.append(f"{cid}: Python check failed — UTF-8(prefix) + UTF-8(continuation) != UTF-8(input)")
            else:
                continuation_checks_passed += 1

        if c["category"] == "valid_complete" and "pure_markdown" in c["coverageTags"]:
            md_crosscheck_checked += 1
            if not independent_python_markdown_fence_check(raw_in):
                errors.append(f"Independent Python markdown cross-check failed on {cid}")

    if len(cases) < 120:
        errors.append(f"Corpus size {len(cases)} < mandatory minimum 120")
    if cat_counts["valid_complete"] < 60:
        errors.append(f"valid_complete count {cat_counts['valid_complete']} < 60")
    if cat_counts["invalid_complete"] < 30:
        errors.append(f"invalid_complete count {cat_counts['invalid_complete']} < 30")
    if cat_counts["streaming_prefix"] < 30:
        errors.append(f"streaming_prefix count {cat_counts['streaming_prefix']} < 30")
    if duplicate_inputs:
        errors.append(f"Exact duplicate corpus inputs detected: {duplicate_inputs}")
    if duplicate_structural:
        errors.append(f"Structurally duplicate corpus inputs detected: {duplicate_structural}")

    missing_tags = sorted(MANDATORY_34_COVERAGE_TAGS - covered_tags)
    if missing_tags:
        errors.append(f"Missing mandatory coverage tags: {missing_tags}")

    bundle = load_json(intermediate_dir / "canonical_ast_bundle.json")
    examples_doc = load_json(EXAMPLES_DIR / "complex-examples.json")
    example_by_id = {e["id"]: e for e in examples_doc["examples"]}
    case_by_id = {c["id"]: c for c in cases}

    asts_checked = 0
    ast_schema_failures = 0
    span_failures = 0

    for ex_id, ex_ast in bundle["examples"].items():
        asts_checked += 1
        for e in validators["ast"].iter_errors(ex_ast):
            ast_schema_failures += 1
            errors.append(f"Python ast.schema.json error on {ex_id}: {e.message}")
        s_errs = verify_ast_utf8_spans_and_invariants(ex_id, example_by_id[ex_id]["source"], ex_ast)
        span_failures += len(s_errs)
        errors.extend(s_errs)

    for cid, c_ast in bundle["corpus"].items():
        asts_checked += 1
        for e in validators["ast"].iter_errors(c_ast):
            ast_schema_failures += 1
            errors.append(f"Python ast.schema.json error on {cid}: {e.message}")
        case_def = case_by_id[cid]
        s_errs = verify_ast_utf8_spans_and_invariants(cid, case_def["input"], c_ast)
        span_failures += len(s_errs)
        errors.extend(s_errs)

        # Independent Python R1 P01-03 check: expectedRecovery.mode & preserved healthy nodes
        p_ast = bundle.get("streamingPrefixes", {}).get(cid)
        actual_rec_mode = derive_actual_recovery_mode_py(c_ast, p_ast)
        expected_rec = case_def.get("expectedRecovery", {})
        if actual_rec_mode != expected_rec.get("mode"):
            errors.append(
                f"{cid}: Python expectedRecovery.mode mismatch expected={expected_rec.get('mode')} actual={actual_rec_mode}"
            )
        else:
            recovery_mode_checks_passed += 1

        if "preservedCommittedBlocksMin" in expected_rec:
            committed_set = set(c_ast.get("commitBoundary", {}).get("committedNodeIds", []))
            healthy = [
                ch
                for ch in c_ast.get("children", [])
                if ch.get("completionStatus") == "COMMITTED"
                and ch.get("type") not in ("ErrorNode", "PendingNode")
                and ch.get("executionEligibility") != "BLOCKED_INVALID"
                and ch.get("identity", {}).get("nodeId") in committed_set
            ]
            if len(healthy) < expected_rec["preservedCommittedBlocksMin"]:
                errors.append(
                    f"{cid}: Python healthy preserved nodes {len(healthy)} < {expected_rec['preservedCommittedBlocksMin']}"
                )

        if case_def["category"] == "streaming_prefix":
            fe = case_def.get("finalExpectation", {})
            ie = case_def.get("intermediateExpectation", {})
            ui_cnt = sum(1 for ch in c_ast.get("children", []) if ch.get("type") in ("JSXElement", "JSXFragment"))
            js_cnt = sum(1 for ch in c_ast.get("children", []) if ch.get("type") == "JavaScriptBlock")
            if "uiBlockCount" in fe and ui_cnt != fe["uiBlockCount"]:
                errors.append(f"{cid}: Python finalExpectation.uiBlockCount expected={fe['uiBlockCount']} actual={ui_cnt}")
            if "jsBlockCount" in fe and js_cnt != fe["jsBlockCount"]:
                errors.append(f"{cid}: Python finalExpectation.jsBlockCount expected={fe['jsBlockCount']} actual={js_cnt}")
            if p_ast is not None and "jsExecutionForbidden" in ie:
                info = inspect_prefix_execution_regions_py(p_ast)
                if info["unclosed_eligible"] > 0:
                    errors.append(f"{cid}: Python SECURITY VIOLATION unclosed/pending JS marked ELIGIBLE")
                if ie["jsExecutionForbidden"] is True:
                    if (info["deferred"] == 0 and info["eligible_top"] > 0) or p_ast.get("executionEligibility") == "ELIGIBLE":
                        errors.append(f"{cid}: Python jsExecutionForbidden=true violated (deferred={info['deferred']}, eligible={info['eligible_top']})")
                elif ie["jsExecutionForbidden"] is False:
                    if info["deferred"] > 0 or info["eligible_top"] == 0:
                        errors.append(f"{cid}: Python jsExecutionForbidden=false violated (deferred={info['deferred']}, eligible={info['eligible_top']})")
            if p_ast is not None and isinstance(fe.get("identityPreservedForPreviewedNodes"), bool):
                def _collect_jsx_ids(nodes: list[dict[str, Any]]) -> list[str]:
                    out: list[str] = []
                    for n in nodes:
                        if n.get("type") in ("JSXElement", "JSXFragment"):
                            out.append(n["identity"]["nodeId"])
                            out.extend(_collect_jsx_ids(n.get("children", [])))
                    return out
                pre_ids = _collect_jsx_ids(p_ast.get("children", []))
                fin_ids = set(_collect_jsx_ids(c_ast.get("children", [])))
                missing_ids = [pid for pid in pre_ids if pid not in fin_ids]
                if fe["identityPreservedForPreviewedNodes"] is True and (len(pre_ids) == 0 or len(missing_ids) > 0):
                    errors.append(f"{cid}: Python identityPreservedForPreviewedNodes=true violated (missing={missing_ids})")
                elif fe["identityPreservedForPreviewedNodes"] is False and len(pre_ids) > 0 and len(missing_ids) == 0:
                    errors.append(f"{cid}: Python identityPreservedForPreviewedNodes=false violated (all {len(pre_ids)} preserved)")

    for cid, p_ast in bundle["streamingPrefixes"].items():
        asts_checked += 1
        for e in validators["ast"].iter_errors(p_ast):
            ast_schema_failures += 1
            errors.append(f"Python ast.schema.json error on {cid}[prefix]: {e.message}")
        s_errs = verify_ast_utf8_spans_and_invariants(f"{cid}[prefix]", case_by_id[cid]["prefix"], p_ast)
        span_failures += len(s_errs)
        errors.extend(s_errs)

    abs_path_leaks: list[str] = []
    abs_pat = re.compile(r"[A-Za-z]:[/\\\\](?:Users|develop|Program Files)|file:///")
    for p in required_files[:-1]:
        if abs_pat.search(p.read_text(encoding="utf-8")):
            abs_path_leaks.append(str(p.name))
    if abs_path_leaks:
        errors.append(f"Absolute local path leak in spec/fixture files: {abs_path_leaks}")

    report = {
        "specVersion": "1.0.0",
        "r1ReviewBaselineCommit": "bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb",
        "r2ReviewBaselineCommit": "b398224a4fe4785846a1df3518ed4963e65dff15",
        "reviewBaselineCommit": "b398224a4fe4785846a1df3518ed4963e65dff15",
        "generatedAtUtc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "validatorRuntime": f"python {sys.version.split()[0]} (jsonschema Draft202012Validator)",
        "ebnfVerification": ebnf_report,
        "componentRegistryValid": len(comp_errs) == 0,
        "componentCount": len(comp_reg["components"]),
        "corpusCounts": {**cat_counts, "total": len(cases)},
        "deduplication": {
            "exactDuplicates": len(duplicate_inputs),
            "structuralDuplicates": len(duplicate_structural),
            "uniqueStructuralFingerprints": len(seen_struct_fps),
        },
        "coverage": {
            "mandatoryTagCount": len(MANDATORY_34_COVERAGE_TAGS),
            "coveredMandatoryTagCount": len(MANDATORY_34_COVERAGE_TAGS - set(missing_tags)),
            "missingTags": missing_tags,
        },
        "independentAstChecks": {
            "totalAstsValidatedByPython": asts_checked,
            "astSchemaFailures": ast_schema_failures,
            "utf8SpanAndInvariantFailures": span_failures,
            "independentMarkdownCrossChecked": md_crosscheck_checked,
            "independentContinuationChecksPassed": continuation_checks_passed,
            "independentRecoveryModeChecksPassed": recovery_mode_checks_passed,
        },
        "hygiene": {"absolutePathLeaks": abs_path_leaks},
        "allPassed": len(errors) == 0,
        "errors": errors[:40],
    }

    results_dir.mkdir(parents=True, exist_ok=True)
    (results_dir / "python_cross_language_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["allPassed"] else 1


if __name__ == "__main__":
    sys.exit(main())
