#!/usr/bin/env python3
"""从 docs/api/openapi.json 确定性生成前端 TypeScript API 类型与路由契约（零外部依赖）。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
OPENAPI_PATH = ROOT / "docs" / "api" / "openapi.json"
DEFAULT_OUT = ROOT / "frontend" / "src" / "api" / "generated.ts"
_IDENT_RE = re.compile(r"^[A-Za-z_$][A-Za-z0-9_$]*$")


def _ts_key(name: str) -> str:
    return name if _IDENT_RE.fullmatch(name) else json.dumps(name, ensure_ascii=False).replace('"', "'")


def _ts_literal(value: Any) -> str:
    if isinstance(value, str):
        escaped = value.replace("\\", "\\\\").replace("'", "\\'")
        return f"'{escaped}'"
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    return str(value)


def _ref_name(ref: str) -> str:
    return ref.rsplit("/", 1)[-1]


def _schema_to_ts(schema: Any, *, indent: int = 0) -> str:
    if not isinstance(schema, dict):
        return "unknown"
    if "$ref" in schema:
        return _ref_name(str(schema["$ref"]))
    if "const" in schema:
        return _ts_literal(schema["const"])
    if "enum" in schema and isinstance(schema["enum"], list) and schema["enum"]:
        return " | ".join(_ts_literal(v) for v in schema["enum"])
    for comb in ("anyOf", "oneOf"):
        variants = schema.get(comb)
        if isinstance(variants, list) and variants:
            parts: list[str] = []
            for item in variants:
                rendered = _schema_to_ts(item, indent=indent)
                if rendered not in parts:
                    parts.append(rendered)
            return " | ".join(parts)
    if "allOf" in schema and isinstance(schema["allOf"], list) and schema["allOf"]:
        return " & ".join(_schema_to_ts(item, indent=indent) for item in schema["allOf"])

    stype = schema.get("type")
    if isinstance(stype, list):
        parts = []
        for sub in stype:
            rendered = _schema_to_ts({**schema, "type": sub}, indent=indent)
            if rendered not in parts:
                parts.append(rendered)
        return " | ".join(parts)

    if stype == "null":
        return "null"
    if stype == "string":
        return "string"
    if stype in ("integer", "number"):
        return "number"
    if stype == "boolean":
        return "boolean"
    if stype == "array":
        item_ts = _schema_to_ts(schema.get("items"), indent=indent)
        if " | " in item_ts or " & " in item_ts:
            return f"({item_ts})[]"
        return f"{item_ts}[]"
    if stype == "object" or "properties" in schema or "additionalProperties" in schema:
        props = schema.get("properties")
        if isinstance(props, dict) and props:
            req = set(schema.get("required") or [])
            pad = " " * (indent + 2)
            close_pad = " " * indent
            lines = ["{"]
            for key in props:
                opt = "" if key in req else "?"
                val_ts = _schema_to_ts(props[key], indent=indent + 2)
                lines.append(f"{pad}{_ts_key(key)}{opt}: {val_ts};")
            lines.append(f"{close_pad}}}")
            return "\n".join(lines)
        add = schema.get("additionalProperties")
        if isinstance(add, dict):
            return f"Record<string, {_schema_to_ts(add, indent=indent)}>"
        return "Record<string, unknown>"
    return "unknown"


def _extract_success_data_schema(operation: dict[str, Any]) -> Any:
    responses = operation.get("responses") or {}
    if "204" in responses and "200" not in responses and "201" not in responses:
        return {"type": "null"}
    for status_key in ("200", "201"):
        resp = responses.get(status_key)
        if not isinstance(resp, dict):
            continue
        app_json = ((resp.get("content") or {}).get("application/json") or {}).get("schema") or {}
        candidates = app_json.get("oneOf") or app_json.get("anyOf") or [app_json]
        for cand in candidates:
            if not isinstance(cand, dict):
                continue
            props = cand.get("properties") or {}
            code_schema = props.get("code") or {}
            if code_schema.get("const") == "0000" and "data" in props:
                return props["data"]
    if "204" in responses:
        return {"type": "null"}
    return None


def _extract_request_schema(operation: dict[str, Any]) -> Any:
    rb = operation.get("requestBody") or {}
    return ((rb.get("content") or {}).get("application/json") or {}).get("schema")


def render_typescript(spec: dict[str, Any]) -> str:
    schemas = spec.get("components", {}).get("schemas", {})
    paths = spec.get("paths", {})
    lines: list[str] = [
        "/* AUTO-GENERATED FROM docs/api/openapi.json — DO NOT EDIT BY HAND. */",
        "/* Run: python scripts/generate-ts-api.py */",
        "",
        "export interface ApiEnvelope<T> {",
        "  code: string;",
        "  info: string;",
        "  data: T | null;",
        "  traceId?: string | null;",
        "  details?: Record<string, unknown> | null;",
        "}",
        "",
    ]

    for name in sorted(schemas.keys()):
        schema = schemas[name]
        if not isinstance(schema, dict):
            continue
        if (schema.get("type") == "object" or "properties" in schema) and isinstance(schema.get("properties"), dict) and schema["properties"]:
            req = set(schema.get("required") or [])
            lines.append(f"export interface {name} {{")
            for prop_name, prop_schema in schema["properties"].items():
                opt = "" if prop_name in req else "?"
                prop_ts = _schema_to_ts(prop_schema, indent=2)
                lines.append(f"  {_ts_key(prop_name)}{opt}: {prop_ts};")
            lines.append("}")
            lines.append("")
        else:
            lines.append(f"export type {name} = {_schema_to_ts(schema)};")
            lines.append("")

    lines.append("export interface ApiEndpoints {")
    for path in sorted(paths.keys()):
        ops = paths[path]
        if not isinstance(ops, dict):
            continue
        lines.append(f"  {_ts_key(path)}: {{")
        for method in ("get", "post", "put", "patch", "delete"):
            if method not in ops or not isinstance(ops[method], dict):
                continue
            op = ops[method]
            req_schema = _extract_request_schema(op)
            res_schema = _extract_success_data_schema(op)
            req_ts = _schema_to_ts(req_schema, indent=6) if req_schema is not None else "never"
            res_ts = _schema_to_ts(res_schema, indent=6) if res_schema is not None else "unknown"
            lines.append(f"    {method.upper()}: {{")
            lines.append(f"      request: {req_ts};")
            lines.append(f"      response: {res_ts};")
            lines.append("    };")
        lines.append("  };")
    lines.append("}")
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="从 OpenAPI 3.1 契约生成前端 TypeScript 类型")
    parser.add_argument("--openapi", type=Path, default=OPENAPI_PATH)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--check", action="store_true", help="仅校验产物与 OpenAPI 契约是否一致")
    args = parser.parse_args(argv)

    spec = json.loads(args.openapi.read_text(encoding="utf-8"))
    rendered = render_typescript(spec)
    if args.check:
        if not args.output.is_file():
            print(f"缺失生成文件：{args.output}，请运行 python scripts/generate-ts-api.py", file=sys.stderr)
            return 1
        actual = args.output.read_text(encoding="utf-8")
        if actual != rendered:
            print(f"前端 TypeScript API 类型已漂移：{args.output}，请运行 python scripts/generate-ts-api.py", file=sys.stderr)
            return 1
        print(f"TypeScript API contract verified ({len(spec.get('components', {}).get('schemas', {}))} schemas, {len(spec.get('paths', {}))} paths)")
        return 0

    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8", newline="\n")
    print(f"Generated {args.output} ({len(spec.get('components', {}).get('schemas', {}))} schemas, {len(spec.get('paths', {}))} paths)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
