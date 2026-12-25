"""CI 路径分片脚本 detect-ci-scope.py 单元测试（fail-closed 路由验证）。"""
import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("detect_ci_scope", ROOT / "scripts" / "detect-ci-scope.py")
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)


class DetectCiScopeTest(unittest.TestCase):
    def test_pure_docs_skips_heavy_shards(self):
        scope = mod.compute_scope(
            "pull_request",
            ["AGENTS.md", "docs/architecture/decisions.md", "docs/thesis/02-THESIS-CHAPTER-BLUEPRINT.md", ".github/pull_request_template.md"],
        )
        self.assertFalse(scope["full"])
        for key in ("frontend", "python", "java", "browser", "delivery_images"):
            self.assertFalse(scope[key], msg=f"{key} should be False for pure docs")

    def test_frontend_only_runs_frontend_and_browser(self):
        scope = mod.compute_scope("pull_request", ["frontend/src/pages/Guide.vue", "frontend/src/styles/guide.css"])
        self.assertTrue(scope["frontend"])
        self.assertTrue(scope["browser"])
        self.assertFalse(scope["python"])
        self.assertFalse(scope["java"])
        self.assertFalse(scope["delivery_images"])

    def test_frontend_lockfile_also_runs_delivery_images(self):
        scope = mod.compute_scope("pull_request", ["frontend/package-lock.json"])
        self.assertTrue(scope["frontend"])
        self.assertTrue(scope["browser"])
        self.assertTrue(scope["delivery_images"])
        self.assertFalse(scope["python"])
        self.assertFalse(scope["java"])

    def test_python_only_runs_python(self):
        scope = mod.compute_scope("pull_request", ["ai-service/app/agent_loop.py"])
        self.assertTrue(scope["python"])
        self.assertFalse(scope["frontend"])
        self.assertFalse(scope["browser"])
        self.assertFalse(scope["java"])
        self.assertFalse(scope["delivery_images"])

    def test_java_and_sql_run_java(self):
        scope = mod.compute_scope(
            "pull_request",
            [
                "campus-shopping-case/src/main/java/cn/bugstack/ai/cases/shoppingai/agent/AgentToolGateway.java",
                "docs/database/migrations/V20261224_01__agent_v5_memory_and_turn_ledger.sql",
                "docs/api/openapi.json",
            ],
        )
        self.assertTrue(scope["java"])
        self.assertFalse(scope["frontend"])
        self.assertFalse(scope["browser"])
        self.assertFalse(scope["python"])
        self.assertFalse(scope["delivery_images"])

    def test_compose_only_runs_delivery_images(self):
        scope = mod.compute_scope("pull_request", ["compose.yml"])
        self.assertTrue(scope["delivery_images"])
        self.assertFalse(scope["frontend"])
        self.assertFalse(scope["browser"])
        self.assertFalse(scope["python"])
        self.assertFalse(scope["java"])

    def test_workflow_or_scripts_force_full(self):
        for path in (".github/workflows/full-release.yml", "scripts/verify-release.py", "supply-chain/images.lock.json"):
            scope = mod.compute_scope("pull_request", [path])
            self.assertTrue(scope["full"], msg=f"{path} must trigger full")
            for key in mod.ALL_SHARDS:
                self.assertTrue(scope[key])

    def test_non_pr_events_force_full(self):
        for event in ("push", "schedule", "workflow_dispatch"):
            scope = mod.compute_scope(event, [])
            self.assertTrue(scope["full"])
            for key in mod.ALL_SHARDS:
                self.assertTrue(scope[key])

    def test_unclassified_or_diff_failure_fails_closed_full(self):
        for changed in (None, [], ["unknown-root-file.cfg"]):
            scope = mod.compute_scope("pull_request", changed)
            self.assertTrue(scope["full"])
            for key in mod.ALL_SHARDS:
                self.assertTrue(scope[key])


if __name__ == "__main__":
    unittest.main()
