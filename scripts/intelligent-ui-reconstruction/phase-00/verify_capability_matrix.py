#!/usr/bin/env python3
"""Executable consistency & 13-phase governance verifier for CAPABILITY-MATRIX & Roadmap (R1-08).

Enforces Section 16 & R1-08 invariants:
  1. All 16 mandatory capability IDs (IUI-ARCH-001..IUI-ARCH-016) exist with unique IDs.
  2. Status strictly uses allowed enum:
     NOT_STARTED | PARTIAL | IMPLEMENTED | VERIFIED | BLOCKED | FAILED | UNKNOWN.
  3. Every capability defines all 15 mandatory fields.
  4. CAPABILITY-MATRIX.md references every capability ID and matches CAPABILITY-MATRIX.json statuses.
  5. Enforces the exact 13-phase roadmap (`Phase 00` through `Phase 12`) in BOTH
     `14-phase-roadmap.md` and `ARCHITECTURE-CHARTER.md`, rejecting unauthorized phase compression
     or premature Phase 05 production engine cutover / OpenUI deletion.
  6. Enforces R1-08 demotion check: `IUI-ARCH-016` must not be prematurely marked `VERIFIED`
     during Phase 00 before Phase 07/12 full closure & external sign-off.
"""
from __future__ import annotations

import json
import re
import sys

from common import DOCS_PHASE00_DIR, DOCS_ROOT_DIR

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

EXPECTED_13_PHASES = [
    ("Phase 00", "架构冻结与历史审计"),
    ("Phase 01", "Markdown + JSX + JavaScript 混合回答语言规范"),
    ("Phase 02", "服务端增量编译器"),
    ("Phase 03", "隔离 JavaScript Runtime"),
    ("Phase 04", "自定义 Reconciler 与状态保持"),
    ("Phase 05", "原子组件与视觉设计系统"),
    ("Phase 06", "端到端流式生成与提前交互"),
    ("Phase 07", "OpenAI 真实模型生成验证"),
    ("Phase 08", "动态工具与隔离 HTML 扩展"),
    ("Phase 09", "正式校园业务集成"),
    ("Phase 10", "模型界面决策与视觉质量"),
    ("Phase 11", "性能、安全、弱网及故障恢复"),
    ("Phase 12", "综合独立验收和最终对标"),
]


def main() -> int:
    json_path = DOCS_ROOT_DIR / "CAPABILITY-MATRIX.json"
    md_path = DOCS_ROOT_DIR / "CAPABILITY-MATRIX.md"
    charter_path = DOCS_ROOT_DIR / "ARCHITECTURE-CHARTER.md"
    roadmap_path = DOCS_PHASE00_DIR / "14-phase-roadmap.md"

    for p in (json_path, md_path, charter_path, roadmap_path):
        if not p.exists():
            print(f"[FAIL] Missing governance file: {p}", file=sys.stderr)
            return 1

    data = json.loads(json_path.read_text(encoding="utf-8"))
    md_text = md_path.read_text(encoding="utf-8")
    charter_text = charter_path.read_text(encoding="utf-8")
    roadmap_text = roadmap_path.read_text(encoding="utf-8")
    items = data.get("capabilities") or []
    errors: list[str] = []

    # 1. Verify 13-phase governance in JSON, Charter, and Roadmap
    roadmap_phases = data.get("officialPhaseRoadmap") or []
    if len(roadmap_phases) != 13:
        errors.append(
            f"CAPABILITY-MATRIX.json officialPhaseRoadmap must declare exactly 13 phases (Phase 00..Phase 12), found {len(roadmap_phases)}"
        )

    for phase_id, phase_title in EXPECTED_13_PHASES:
        if phase_id not in roadmap_text or phase_title not in roadmap_text:
            errors.append(f"14-phase-roadmap.md missing official phase '{phase_id}: {phase_title}'")
        if phase_id not in charter_text or phase_title not in charter_text:
            errors.append(f"ARCHITECTURE-CHARTER.md missing official phase '{phase_id}: {phase_title}'")

    # Reject forbidden premature Phase 05 cutover / 6-phase compression regressions
    forbidden_patterns = [
        r"Phase 00\s*[–-]\s*Phase 05 Roadmap",
        r"经批准切换默认引擎，卸载 `@openuidev/\*`",
    ]
    for pat in forbidden_patterns:
        if re.search(pat, roadmap_text):
            errors.append(f"14-phase-roadmap.md still contains forbidden compressed/Phase-05-cutover pattern: {pat}")

    # 2. Verify all 16 capabilities & statuses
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
        if cid == "IUI-ARCH-016" and st == "VERIFIED":
            errors.append("IUI-ARCH-016 must be demoted from VERIFIED to PARTIAL during Phase 00 R1 (R1-08)")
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

    print(
        f"[MATRIX_OK] Verified {len(items)} capabilities ({REQUIRED_IDS[0]}..{REQUIRED_IDS[-1]}) "
        f"and exact 13-phase governance roadmap (Phase 00..Phase 12)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
