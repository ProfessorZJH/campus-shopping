#!/usr/bin/env python3
"""根据 GitHub 事件与变更路径 fail-closed 计算 CI 校验分片范围。"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

ALL_SHARDS = ("frontend", "python", "java", "java_integration", "browser", "delivery_images")

# 始终触发全量验收的高影响路径前缀/精确路径
FULL_TRIGGER_PREFIXES = (
    ".github/workflows/",
    ".github/rulesets/",
    "scripts/",
    "supply-chain/",
)

# 已知纯文档/元数据（不影响运行代码、打包或数据库迁移）
PURE_DOC_EXACT = frozenset({
    ".github/pull_request_template.md",
    ".github/dependabot.yml",
    ".editorconfig",
    ".gitignore",
    ".gitattributes",
    "THIRD_PARTY.md",
    "AGENTS.md",
    "README.md",
})
PURE_DOC_NON_CONTRACT_PREFIXES = (
    "docs/architecture/",
    "docs/development/",
    "docs/operations/",
    "docs/specs/",
    "docs/testing/",
    "docs/thesis/",
    "docs/ai/",
    "openspec/",
)

# 打包、依赖或镜像层变更 → 触发实际交付镜像构建与 Compose 联调
DELIVERY_IMAGE_EXACT = frozenset({
    "Dockerfile",
    "compose.yml",
    "compose.local.yml",
    ".dockerignore",
    "pom.xml",
    "mvnw",
    "mvnw.cmd",
    ".python-version",
    "frontend/package.json",
    "frontend/package-lock.json",
    "ai-service/Dockerfile",
    "ai-service/requirements.lock",
    "ai-service/requirements-dev.lock",
})


def _full_scope(reason: str) -> dict[str, object]:
    return {
        "full": True,
        **{shard: True for shard in ALL_SHARDS},
        "reason": reason,
    }


def _is_pure_doc(norm: str) -> bool:
    if norm in PURE_DOC_EXACT:
        return True
    if any(norm.startswith(p) for p in PURE_DOC_NON_CONTRACT_PREFIXES):
        return True
    if norm.startswith("docs/") and not norm.startswith(("docs/api/", "docs/database/", "docs/dev-ops/mysql/")):
        return True
    return "/" not in norm and norm.endswith(".md")


def compute_scope(event_name: str, changed_files: list[str] | None) -> dict[str, object]:
    """根据事件类型与标准化路径列表计算需要执行的 CI 分片（未知/异常一律 fail-closed 全量）。"""
    if event_name != "pull_request":
        return _full_scope(f"event={event_name}")
    if changed_files is None:
        return _full_scope("diff_unavailable")

    paths = []
    for raw in changed_files:
        norm = raw.strip().replace("\\", "/")
        while norm.startswith("./"):
            norm = norm[2:]
        if norm:
            paths.append(norm)
    if not paths:
        return _full_scope("empty_diff")

    selected = {k: False for k in ALL_SHARDS}
    for path in paths:
        if any(path.startswith(prefix) for prefix in FULL_TRIGGER_PREFIXES):
            return _full_scope(f"full_trigger:{path}")

        matched = False
        if path in DELIVERY_IMAGE_EXACT or path.startswith("Dockerfile") or (path.startswith("compose") and path.endswith((".yml", ".yaml"))):
            selected["delivery_images"] = True
            matched = True

        if path.startswith("frontend/"):
            selected["frontend"] = True
            selected["browser"] = True
            matched = True
        elif path.startswith("ai-service/"):
            selected["python"] = True
            selected["java_integration"] = True
            matched = True
        elif path.startswith(("campus-shopping-", ".mvn/", "docs/api/", "docs/database/", "docs/dev-ops/mysql/")) or path in ("pom.xml", "mvnw", "mvnw.cmd"):
            selected["java"] = True
            selected["java_integration"] = True
            matched = True
        elif path == ".env.example":
            selected["java"] = True
            selected["java_integration"] = True
            selected["python"] = True
            selected["delivery_images"] = True
            matched = True
        elif _is_pure_doc(path):
            matched = True

        if not matched:
            return _full_scope(f"unclassified_path:{path}")

    return {
        "full": False,
        **selected,
        "reason": "path_scoped",
    }


def _git_changed_files(base_sha: str, head_sha: str) -> list[str] | None:
    if not base_sha or not head_sha:
        return None
    try:
        out = subprocess.check_output(
            ["git", "diff", "--name-only", f"{base_sha}...{head_sha}"],
            text=True,
            encoding="utf-8",
            stderr=subprocess.PIPE,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    return [line for line in out.splitlines() if line.strip()]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", ""))
    parser.add_argument("--base", default=os.environ.get("PR_BASE_SHA", ""))
    parser.add_argument("--head", default=os.environ.get("PR_HEAD_SHA", ""))
    parser.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT", ""))
    parser.add_argument("--files", nargs="*", help="显式传入变更路径（供离线测试）")
    args = parser.parse_args()

    if args.files is not None:
        changed: list[str] | None = list(args.files)
    elif args.event == "pull_request":
        changed = _git_changed_files(args.base, args.head)
    else:
        changed = []

    scope = compute_scope(args.event, changed)
    print(json.dumps(scope, ensure_ascii=False))
    if args.github_output:
        with Path(args.github_output).open("a", encoding="utf-8") as fh:
            for key in ("full", *ALL_SHARDS):
                fh.write(f"{key}={'true' if scope[key] else 'false'}\n")
            fh.write(f"reason={scope['reason']}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
