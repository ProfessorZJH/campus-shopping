# Phase 01 Offline Specification Validation Harness

Offline, non-executing reference recognizer, cross-language JSON Schema Draft 2020-12 verifier, and 22-case anti-self-verification mutation test suite for **IUI Language Specification v1.0 (`iui-lang/1.0`)**.

- **Zero external API calls** (`$0.00`)
- **Zero MySQL / Redis / Java service dependencies**
- **Zero execution of model-authored JavaScript** (strictly parse & static-analyze only)
- **Locked dependencies**: `package.json` + `package-lock.json` (`acorn@8.14.1`, `acorn-jsx@5.3.2`, `ajv@8.17.1`, `ajv-formats@3.0.1`)

## Quick Start (One-Command Offline Verification)

```bash
# 1. Install locked Node.js reference parser/schema dependencies (first run on a fresh checkout)
npm ci --prefix scripts/intelligent-ui-reconstruction/phase-01

# 2. Run the full offline suite (Node validator + Python cross-language verifier + 22 mutation tests + 13-phase matrix gate)
python -X utf8 scripts/intelligent-ui-reconstruction/phase-01/verify_all.py
```

## Individual Components

- `src/utf8_source.mjs`: RFC 3629 byte-level streaming UTF-8 decoder & exact half-open `[startByte, endByte)` line/column mapper.
- `src/chunkers.mjs`: 5 deterministic UTF-8 byte chunking strategies (`whole`, `single_byte`, `utf8_char`, `seeded_random`, `syntax_boundary_cut`).
- `src/lexer_parser.mjs`: Streaming-aware Markdown / `:::js` / JSX reference recognizer with zero newline dependency and reversible auto-close.
- `src/static_analyzer.mjs`: Acorn + acorn-jsx ESTree static semantic, lexical scope, reactivity purity/cycle, component contract, and security analyzer.
- `src/run_node_validator.mjs`: Ajv Draft 2020-12 schema checks + 12 complex examples × 5 chunkings + 14 golden streaming prefix steps + 126 corpus cases × 5 chunkings.
- `src/run_mutation_tests.mjs`: 22 anti-self-verification mutation tests (Section 18 `#1`–`#20` + AST/UTF-8 proofs).
- `verify_cross_language.py`: Independent Python `jsonschema.Draft202012Validator` verifier, EBNF production & reachability checker, UTF-8 byte-span & line/col cross-checker, structural deduplicator, and 34-tag coverage verifier.
- `verify_all.py`: Master offline runner producing `results/phase01_validation_report.json`.
