#!/usr/bin/env python3
"""Independent Python Cross-Language Contract & Structural Verifier for Phase 01.

Does NOT trust Node.js summary booleans. Independently performs:
1. Python jsonschema Draft 2020-12 validation of:
   - spec/component-registry.json against spec/component.schema.json
   - every corpus case in fixtures/conformance-corpus.json against spec/corpus-case.schema.json
   - every emitted Document AST (12 examples + 126 corpus cases + 30 streaming prefixes)
     against spec/ast.schema.json + spec/diagnostic.schema.json
2. Independent EBNF grammar verification (spec/language.ebnf):
   - Parses all ISO-14977-style productions
   - Verifies zero undefined non-terminals and reachability from Document root
3. Independent UTF-8 byte-span & exact byte-slice verification directly on raw UTF-8 bytes:
   - Verifies 0 <= startByte <= endByte <= len(raw_bytes)
   - Verifies parent-encloses-child byte containment
   - Verifies exact line/column conversion (1-based logical lines, Unicode code-point columns)
   - Verifies raw UTF-8 slice matches Markdown text, JS delimiter boundaries, and JSX opening "<"
4. Independent hard safety & streaming invariants:
   - Every unclosed JavaScriptBlock MUST NEVER have executionEligibility == "ELIGIBLE"
   - Every ErrorNode MUST have executionEligibility == "BLOCKED_INVALID"
   - Every PendingNode MUST have executionEligibility == "DEFERRED_INCOMPLETE"
   - Zero forbidden DOM/Vue/React/closure markers anywhere in serialized AST JSON
5. Independent corpus deduplication & 34-tag coverage verification:
   - Enforces >= 120 base cases (>= 60 valid, >= 30 invalid, >= 30 streaming)
   - Rejects exact duplicates AND normalized structural duplicates (swapping only numbers/names)
   - Verifies all 34 mandatory Section 16 coverage tags are present
6. Independent Python lexical cross-check (without calling Node):
   - Independently scans pure-Markdown fenced/inline code cases to confirm 0 real JS/JSX blocks
   - Independently checks golden files exist and contain zero local machine absolute paths
"""
from __future__ import annotations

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
RESULTS_DIR = SCRIPTS_PHASE01_DIR / "results"
INTERMEDIATE_DIR = REPO_ROOT / "var" / "verify" / "phase-01"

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


def verify_ebnf_grammar(ebnf_path: Path) -> dict[str, Any]:
    text = ebnf_path.read_text(encoding="utf-8")
    # Strip (* ... *) comments
    no_comments = re.sub(r"\(\*.*?\*\)", "", text, flags=re.S)
    # Strip ? ... ? special sequences and quoted terminals
    productions: dict[str, str] = {}
    for stmt in no_comments.split(";"):
        stmt = stmt.strip()
        if not stmt:
            continue
        if "=" not in stmt:
            continue
        lhs, rhs = stmt.split("=", 1)
        lhs = lhs.strip()
        productions[lhs] = rhs.strip()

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
    """Independent Python UTF-8 byte offset -> (1-based line, 1-based Unicode code-point col)."""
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
            # Streaming prefix split right between CR and LF: hold line break until next chunk resolves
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

        # Byte slice fidelity checks directly against raw UTF-8 bytes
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

    # Platform neutrality check: zero DOM/Vue/React/credential leaks in serialized AST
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
    """Independent Python verifier confirming a markdown-only fenced/escaped text has 0 unescaped live :::js or <Tag."""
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
            # Strip inline code spans and backslash escapes on non-fenced lines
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
    validators = build_schema_validators()
    errors: list[str] = []

    # 1. Verify golden files exist
    required_files = [
        SPEC_DIR / "language.ebnf",
        SPEC_DIR / "language-version.json",
        SPEC_DIR / "ast.schema.json",
        SPEC_DIR / "component.schema.json",
        SPEC_DIR / "component-registry.json",
        SPEC_DIR / "diagnostic.schema.json",
        SPEC_DIR / "corpus-case.schema.json",
        EXAMPLES_DIR / "complex-examples.json",
        FIXTURES_DIR / "conformance-corpus.json",
        FIXTURES_DIR / "streaming-golden-prefixes.json",
        INTERMEDIATE_DIR / "canonical_ast_bundle.json",
    ]
    missing = [str(p.relative_to(REPO_ROOT).as_posix()) for p in required_files if not p.exists()]
    if missing:
        print(json.dumps({"allPassed": False, "missingFiles": missing}, indent=2))
        return 1

    # 2. Verify EBNF grammar
    ebnf_report = verify_ebnf_grammar(SPEC_DIR / "language.ebnf")
    if not ebnf_report["valid"]:
        errors.append(f"EBNF grammar invalid: {ebnf_report}")

    # 3. Validate component-registry.json with Python jsonschema Draft 2020-12
    comp_reg = load_json(SPEC_DIR / "component-registry.json")
    comp_errs = [e.message for e in validators["component"].iter_errors(comp_reg)]
    if comp_errs:
        errors.extend([f"component-registry.json: {m}" for m in comp_errs])

    # Verify business-critical props have NO fake default values
    for comp in comp_reg["components"]:
        for p in comp["props"]:
            if p["isBusinessCritical"] and p["hasDefault"]:
                errors.append(f"Business-critical prop {comp['name']}.{p['name']} MUST NOT have a default value")

    # 4. Validate corpus schema, deduplication, and 34-tag coverage
    corpus_doc = load_json(FIXTURES_DIR / "conformance-corpus.json")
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

    # 5. Independently validate EVERY emitted AST in canonical_ast_bundle.json with Python Draft202012 + UTF-8 span verifier
    bundle = load_json(INTERMEDIATE_DIR / "canonical_ast_bundle.json")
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
        s_errs = verify_ast_utf8_spans_and_invariants(cid, case_by_id[cid]["input"], c_ast)
        span_failures += len(s_errs)
        errors.extend(s_errs)

    for cid, p_ast in bundle["streamingPrefixes"].items():
        asts_checked += 1
        for e in validators["ast"].iter_errors(p_ast):
            ast_schema_failures += 1
            errors.append(f"Python ast.schema.json error on {cid}[prefix]: {e.message}")
        s_errs = verify_ast_utf8_spans_and_invariants(f"{cid}[prefix]", case_by_id[cid]["prefix"], p_ast)
        span_failures += len(s_errs)
        errors.extend(s_errs)

    # 6. Check zero absolute local path leaks in committed specs/examples/fixtures
    abs_path_leaks: list[str] = []
    abs_pat = re.compile(r"[A-Za-z]:[/\\\\](?:Users|develop|Program Files)|file:///")
    for p in required_files[:-1]:
        if abs_pat.search(p.read_text(encoding="utf-8")):
            abs_path_leaks.append(p.relative_to(REPO_ROOT).as_posix())
    if abs_path_leaks:
        errors.append(f"Absolute local path leak in spec/fixture files: {abs_path_leaks}")

    report = {
        "specVersion": "1.0.0",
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
        },
        "hygiene": {"absolutePathLeaks": abs_path_leaks},
        "allPassed": len(errors) == 0,
        "errors": errors[:40],
    }

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    (RESULTS_DIR / "python_cross_language_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["allPassed"] else 1


if __name__ == "__main__":
    sys.exit(main())
