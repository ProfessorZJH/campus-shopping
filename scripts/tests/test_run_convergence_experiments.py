"""Phase 6 收敛实验脚本自检测试：校验 EXP-3/EXP-4 与不变量契约，确保结果写入临时路径而不污染 docs/testing/evidence/。"""
from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "run-convergence-experiments.py"


def _load_module():
    spec = importlib.util.spec_from_file_location("run_convergence_experiments", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class RunConvergenceExperimentsTest(unittest.TestCase):
    def test_exp3_stream_security_achieves_zero_leaks_across_adversarial_splits(self) -> None:
        mod = _load_module()
        exp3 = mod.run_exp3_stream_security()
        self.assertEqual(exp3["totalAdversarialTrials"], 50)
        self.assertEqual(exp3["baselineDirectEmitLeakRate"], 1.0)
        self.assertEqual(exp3["convergedLookaheadLeakCount"], 0)
        self.assertEqual(exp3["convergedLookaheadLeakRate"], 0.0)
        self.assertEqual(exp3["benignIntegrityPassRate"], 1.0)

    def test_exp4_ledger_records_deleted_subsystems_and_fitness_gates(self) -> None:
        mod = _load_module()
        exp4 = mod.run_exp4_codebase_ledger("HEAD")
        self.assertGreaterEqual(exp4["architectureFitnessTestCount"], 15)
        self.assertGreaterEqual(exp4["frontend"]["vueSfcCount"], 25)
        self.assertGreater(exp4["frontend"]["uiBundleBytes"], 100_000)


if __name__ == "__main__":
    unittest.main()
