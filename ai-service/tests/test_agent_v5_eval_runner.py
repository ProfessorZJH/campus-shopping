"""验证 evaluation/runner.py 已真实接入 Agent v5 主链（A-V5-LOCAL / A-V5-LLM），零读取 Gold 约束，零外发内部文档。"""
from __future__ import annotations

import json
from pathlib import Path
import sys

_AI_ROOT = str(Path(__file__).resolve().parents[1])
if _AI_ROOT not in sys.path:
    sys.path.insert(0, _AI_ROOT)

from evaluation.dataset import load
from evaluation.reports import new_run
from evaluation.runner import prompt_hash, run


def test_agent_v5_eval_runner_executes_real_tool_loop_and_honest_prompt_hash(tmp_path):
    data = load()
    path = new_run(tmp_path / "agent-v5-smoke")
    manifest = run(data, path, split="smoke", profile="local", experiments=("A-V5-LOCAL",))
    assert manifest["configuration"]["runnerEngine"] == "AGENT_V5_TOOL_LOOP"
    assert manifest["configuration"]["promptHash"] == prompt_hash(True)
    assert prompt_hash(True) != prompt_hash(False)

    rows = [json.loads(line) for line in (path / "cases.jsonl").read_text(encoding="utf-8").splitlines()]
    assert len(rows) > 0
    assert all(r["experiment"] == "A-V5-LOCAL" for r in rows)
    assert all(r["result"].get("runnerEngine") == "AGENT_V5_TOOL_LOOP" for r in rows)
    assert all(r["result"].get("toolCallsCount", 0) >= 1 for r in rows)
    assert manifest["boundaryViolations"] == []
