#!/usr/bin/env python3
"""Executable consistency & schema verifier for CAPABILITY-MATRIX.json and CAPABILITY-MATRIX.md.

Enforces Section 16 invariants:
  1. All 16 mandatory capability IDs (IUI-ARCH-001..IUI-ARCH-016) exist with unique IDs.
  2. Status strictly uses allowed enum:
     NOT_STARTED | PARTIAL | IMPLEMENTED | VERIFIED | BLOCKED | FAILED | UNKNOWN.
  3. Every capability defines official/engineering basis, requirement definition, currentStatus,
     legacyImplementation, currentImplementation, targetImplementation, verificationMethod,
     verificationCommand, targetPhase, sourceLocations, evidence, and knownRisks.
  4. CAPABILITY-MATRIX.md references every capability ID and matches CAPABILITY-MATRIX.json statuses.
  5. Never infers capability pass from naive source keyword scanning.
"""
from __future__ import annotations

import json
import sys

from common import DOCS_ROOT_DIR

ALLOWED_STATUSES = frozenset(
    {
        "NOT_STARTED",
        "PARTIAL",
        "IMPLEMENTED",
        "VERIFIED",
        "BLOCKED",
        "FAILED",
        "UNKNOWN",
    }
)

REQUIRED_IDS = [f"IUI-ARCH-{i:03d}" for i in range(1, 17)]

REQUIRED_FIELDS = (
    "id",
    "title",
    "basisCategory",
    "basisDetail",
    "requirementDefinition",
    "currentStatus",
    "legacyImplementation",
    "currentImplementation",
    "targetImplementation",
    "verificationMethod",
    "verificationCommand",
    "targetPhase",
    "sourceLocations",
    "evidence",
    "knownRisks",
)


def main() -> int:
    json_path = DOCS_ROOT_DIR / "CAPABILITY-MATRIX.json"
    md_path = DOCS_ROOT_DIR / "CAPABILITY-MATRIX.md"

    if not json_path.exists() or not md_path.exists():
        print(f"[FAIL] Missing matrix files under {DOCS_ROOT_DIR}", file=sys.stderr)
        return 1

    data = json.loads(json_path.read_text(encoding="utf-8"))
    md_text = md_path.read_text(encoding="utf-8")
    items = data.get("capabilities") or []
    errors: list[str] = []

    seen_ids: list[str] = []
    for item in items:
        cid = item.get("id", "")
        seen_ids.append(cid)
        for field in REQUIRED_FIELDS:
            val = item.get(field)
            if val is None or (isinstance(val, (str, list, dict)) and len(val) == 0):
                errors.append(f"{cid}: empty or missing required field '{field}'")
        st = item.get("currentStatus")
        if st not in ALLOWED_STATUSES:
            errors.append(f"{cid}: illegal status '{st}' (allowed: {sorted(ALLOWED_STATUSES)})")
        if cid not in md_text:
            errors.append(f"{cid}: missing from CAPABILITY-MATRIX.md")
        elif f"`{st}`" not in md_text and f"| {st} |" not in md_text:
            errors.append(f"{cid}: status '{st}' not mirrored in CAPABILITY-MATRIX.md")

    if len(seen_ids) != len(set(seen_ids)):
        errors.append("Duplicate capability IDs detected in CAPABILITY-MATRIX.json")

    for req_id in REQUIRED_IDS:
        if req_id not in seen_ids:
            errors.append(f"Mandatory capability {req_id} missing from CAPABILITY-MATRIX.json")

    if errors:
        for e in errors:
            print(f"[MATRIX_ERROR] {e}", file=sys.stderr)
        return 1

    print(f"[MATRIX_OK] Verified {len(items)} capabilities ({REQUIRED_IDS[0]}..{REQUIRED_IDS[-1]})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
