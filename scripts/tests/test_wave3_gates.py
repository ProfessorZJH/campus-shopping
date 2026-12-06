from __future__ import annotations

import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPTS_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_script_module(module_name: str, filename: str):
    script_path = SCRIPTS_DIR / filename
    spec = importlib.util.spec_from_file_location(module_name, script_path)
    assert spec is not None and spec.loader is not None, f"Unable to load {script_path}"
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


wave3_perf = _load_script_module("wave3_benchmark_perf", "benchmark-wave3-perf.py")
wave2_smoke = _load_script_module("wave2_smoke_full", "smoke-wave2-full.py")


def _strip_java_comments(source: str) -> str:
    return re.sub(r"/\*.*?\*/|//[^\n]*", "", source, flags=re.S)


def _find_api_controller_mismatches(api_dir: Path, trigger_http_dir: Path) -> list[str]:
    api_interfaces: set[str] = set()
    for path in sorted(api_dir.glob("I*Api.java")):
        text = _strip_java_comments(path.read_text(encoding="utf-8"))
        match = re.search(r"\binterface\s+(I[A-Z]\w*Api)\b", text)
        if match:
            api_interfaces.add(match.group(1))

    implemented_apis: set[str] = set()
    mismatches: list[str] = []
    for path in sorted(trigger_http_dir.glob("*Controller.java")):
        text = _strip_java_comments(path.read_text(encoding="utf-8"))
        cls_match = re.search(
            r"\bclass\s+(\w+Controller)\b(?:\s+extends\s+[\w.]+)?(?:\s+implements\s+([^{]+))?",
            text,
        )
        if not cls_match:
            continue
        ctrl_name = cls_match.group(1)
        raw_impls = cls_match.group(2) or ""
        apis_on_ctrl = [
            token.strip().split(".")[-1]
            for token in raw_impls.split(",")
            if re.fullmatch(r"I[A-Z]\w*Api", token.strip().split(".")[-1])
        ]
        if not apis_on_ctrl:
            mismatches.append(f"{ctrl_name} does not implement any I*Api interface")
        else:
            implemented_apis.update(apis_on_ctrl)

    for api_name in sorted(api_interfaces):
        if api_name not in implemented_apis:
            mismatches.append(f"{api_name} is not implemented by any trigger HTTP *Controller")
    return mismatches


def _find_v_html_usages(frontend_src: Path) -> list[str]:
    offenders: list[str] = []
    for path in sorted(frontend_src.rglob("*")):
        if not path.is_file() or path.suffix not in {".vue", ".js", ".ts", ".html"}:
            continue
        content = path.read_text(encoding="utf-8")
        if re.search(r"\bv-html\b", content):
            offenders.append(path.relative_to(frontend_src).as_posix())
    return offenders


def _find_markdown_link_issues(md_path: Path) -> list[str]:
    issues: list[str] = []
    text = md_path.read_text(encoding="utf-8")
    fence_count = sum(1 for line in text.splitlines() if line.lstrip().startswith("```"))
    if fence_count % 2 != 0:
        issues.append(f"{md_path.name}: unbalanced fenced code blocks ({fence_count})")

    # Strip fenced code blocks before scanning Markdown links so code snippets do not create false positives.
    stripped_lines: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if not in_fence:
            stripped_lines.append(line)
    prose = "\n".join(stripped_lines)

    for raw_target in re.findall(r"\[[^\]]*\]\(([^)]+)\)", prose):
        target = raw_target.strip().split()[0].strip("<>") if raw_target.strip() else ""
        if not target or target.startswith(("http://", "https://", "mailto:", "file:", "#")):
            continue
        rel_part = target.split("#", 1)[0].strip()
        if not rel_part:
            continue
        resolved = (md_path.parent / rel_part).resolve()
        if not resolved.exists():
            issues.append(f"{md_path.name}: broken relative link -> {raw_target}")
    return issues


class Wave3PerfBenchmarkGateSelfTest(unittest.TestCase):
    def test_percentile_and_latency_summary_accuracy(self):
        self.assertEqual(wave3_perf.percentile([], 0.50), 0.0)
        self.assertEqual(wave3_perf.percentile([18.4567], 0.99), 18.457)

        # Unsorted 1..100 input must still produce exact P50/P95/P99 nearest-rank percentiles.
        samples = [float(x) for x in reversed(range(1, 101))]
        self.assertEqual(wave3_perf.percentile(samples, 0.0), 1.0)
        self.assertEqual(wave3_perf.percentile(samples, 0.50), 50.0)
        self.assertEqual(wave3_perf.percentile(samples, 0.95), 95.0)
        self.assertEqual(wave3_perf.percentile(samples, 0.99), 99.0)
        self.assertEqual(wave3_perf.percentile(samples, 1.0), 100.0)

        summary = wave3_perf.summarize_latencies(samples, elapsed_sec=0.5, error_count=2)
        self.assertEqual(summary["totalRequests"], 100)
        self.assertEqual(summary["successCount"], 98)
        self.assertEqual(summary["errorCount"], 2)
        self.assertEqual(summary["errorRate"], 0.02)
        self.assertEqual(summary["p50Ms"], 50.0)
        self.assertEqual(summary["p95Ms"], 95.0)
        self.assertEqual(summary["p99Ms"], 99.0)
        self.assertEqual(summary["achievedRps"], 200.0)

    def test_slo_violation_detection_catches_latency_error_rate_and_cache_speedup_breaches(self):
        budgets = wave3_perf.SloBudgets(
            max_http_p95_ms=50.0,
            max_http_p99_ms=100.0,
            max_sse_ttfb_p95_ms=40.0,
            max_sse_completion_p99_ms=120.0,
            max_contention_p95_ms=60.0,
            max_error_rate=0.01,
            min_cache_speedup_ratio=3.0,
        )
        nominal_metrics = {
            "httpJson": {"totalRequests": 90, "p95Ms": 12.5, "p99Ms": 24.0, "errorRate": 0.0},
            "sseStream": {"totalStreams": 20, "ttfbP95Ms": 8.0, "completionP99Ms": 30.0, "errorRate": 0.0},
            "cacheSpeedup": {"speedupRatio": 25.0, "singleFlightCoalesced": True},
            "concurrentContention": {"totalRequests": 240, "p95Ms": 15.0, "errorRate": 0.0},
        }
        nominal_eval = wave3_perf.evaluate_perf_slo(nominal_metrics, budgets)
        self.assertTrue(nominal_eval["passed"])
        self.assertEqual(nominal_eval["violations"], [])

        # 1. Latency breaches across HTTP, SSE, and contention
        latency_breach = {
            "httpJson": {"totalRequests": 90, "p95Ms": 75.0, "p99Ms": 140.0, "errorRate": 0.0},
            "sseStream": {"totalStreams": 20, "ttfbP95Ms": 55.0, "completionP99Ms": 180.0, "errorRate": 0.0},
            "cacheSpeedup": {"speedupRatio": 25.0, "singleFlightCoalesced": True},
            "concurrentContention": {"totalRequests": 240, "p95Ms": 90.0, "errorRate": 0.0},
        }
        lat_eval = wave3_perf.evaluate_perf_slo(latency_breach, budgets)
        self.assertFalse(lat_eval["passed"])
        self.assertEqual(len(lat_eval["violations"]), 5)

        # 2. Error-rate breach across HTTP, SSE, and concurrent contention
        error_breach = {
            **nominal_metrics,
            "httpJson": {"totalRequests": 90, "p95Ms": 12.5, "p99Ms": 24.0, "errorRate": 0.05},
            "sseStream": {"totalStreams": 20, "ttfbP95Ms": 8.0, "completionP99Ms": 30.0, "errorRate": 0.10},
            "concurrentContention": {"totalRequests": 240, "p95Ms": 15.0, "errorRate": 0.05},
        }
        err_eval = wave3_perf.evaluate_perf_slo(error_breach, budgets)
        self.assertFalse(err_eval["passed"])
        self.assertTrue(any("httpJson.errorRate" in v for v in err_eval["violations"]))
        self.assertTrue(any("sseStream.errorRate" in v for v in err_eval["violations"]))
        self.assertTrue(any("concurrentContention.errorRate" in v for v in err_eval["violations"]))

        # 3. Cache-speedup & single-flight coalescing breach (including omitted flag)
        cache_breach = {
            **nominal_metrics,
            "cacheSpeedup": {"speedupRatio": 1.25, "singleFlightCoalesced": False},
        }
        cache_eval = wave3_perf.evaluate_perf_slo(cache_breach, budgets)
        self.assertFalse(cache_eval["passed"])
        self.assertEqual(len(cache_eval["violations"]), 2)

        # 4. Zero-sample & non-finite NaN budget must be rejected (never silently pass)
        zero_sample_eval = wave3_perf.evaluate_perf_slo(
            {
                "httpJson": {"totalRequests": 0},
                "sseStream": {"totalStreams": 0},
                "concurrentContention": {"totalRequests": 0},
            },
            wave3_perf.SloBudgets(max_http_p95_ms=float("nan")),
        )
        self.assertFalse(zero_sample_eval["passed"])
        self.assertGreaterEqual(len(zero_sample_eval["violations"]), 4)

        # Output safety guard rejects tracked repository paths such as docs/testing/evidence/
        with self.assertRaises(ValueError):
            wave3_perf.resolve_safe_output(Path("docs/testing/evidence/illegal.json"), "perf.json")

    def test_self_test_passes_cleanly_exits_1_on_breach_and_leaves_zero_dirty_files(self):
        before_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )

        stdout_pass = io.StringIO()
        with patch("sys.stdout", stdout_pass):
            rc_pass = wave3_perf.main(["--self-test"])
        self.assertEqual(rc_pass, 0)
        report = json.loads(stdout_pass.getvalue())
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["mode"], "self-test")
        self.assertLess(report["elapsedSec"], 5.0)
        self.assertTrue(report["slo"]["passed"])
        self.assertGreaterEqual(report["metrics"]["httpJson"]["totalRequests"], 50)
        self.assertGreaterEqual(report["metrics"]["sseStream"]["totalStreams"], 10)
        self.assertGreaterEqual(report["metrics"]["cacheSpeedup"]["speedupRatio"], 3.0)
        self.assertTrue(report["metrics"]["cacheSpeedup"]["singleFlightCoalesced"])
        self.assertGreaterEqual(report["metrics"]["concurrentContention"]["totalRequests"], 100)

        # Tight impossible cache speedup threshold must fail SLO and exit 1
        stdout_fail = io.StringIO()
        with patch("sys.stdout", stdout_fail):
            rc_fail = wave3_perf.main(["--self-test", "--slo-min-cache-speedup", "999999999.0"])
        self.assertEqual(rc_fail, 1)
        fail_report = json.loads(stdout_fail.getvalue())
        self.assertEqual(fail_report["status"], "FAIL")
        self.assertFalse(fail_report["slo"]["passed"])

        after_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(before_status, after_status)


class Wave2FullSmokeGateSelfTest(unittest.TestCase):
    def test_smoke_wave2_self_test_passes_validates_schema_and_leaves_zero_dirty_files(self):
        before_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )

        stdout = io.StringIO()
        with patch.object(sys, "argv", ["smoke-wave2-full.py", "--self-test"]), patch("sys.stdout", stdout):
            rc = wave2_smoke.main()
        self.assertEqual(rc, 0)

        report = json.loads(stdout.getvalue())
        for required_key in ("timestamp", "mode", "baseUrl", "status", "passed", "skipped", "checks"):
            self.assertIn(required_key, report)
        self.assertEqual(report["mode"], "self-test")
        self.assertEqual(report["status"], "PASS")
        self.assertEqual(report["skipped"], 0)
        self.assertGreaterEqual(report["passed"], 8)
        self.assertIsInstance(report["checks"], list)

        check_names = set()
        detailed_count = 0
        for item in report["checks"]:
            self.assertIsInstance(item.get("name"), str)
            self.assertEqual(item.get("status"), "PASS")
            if "detail" in item:
                self.assertIsInstance(item["detail"], dict)
                detailed_count += 1
            check_names.add(item["name"])
        self.assertGreaterEqual(detailed_count, 4)

        for expected_check in (
            "csrf_and_valid_traceparent_echo",
            "anonymous_admin_endpoints_rejected",
            "observability_snapshot",
            "observability_prometheus",
            "audit_cursor_pagination",
            "sse_two_phase_stream",
        ):
            self.assertIn(expected_check, check_names)

        with self.assertRaises(ValueError):
            wave2_smoke.resolve_verify_output(Path("docs/testing/evidence/forbidden.json"), "smoke.json")

        after_status = subprocess.check_output(
            ["git", "status", "--porcelain"],
            cwd=REPO_ROOT,
            text=True,
            encoding="utf-8",
        )
        self.assertEqual(before_status, after_status)


class RepositoryArchitectureHygieneGateTest(unittest.TestCase):
    def test_every_api_interface_matches_a_trigger_controller(self):
        api_dir = REPO_ROOT / "campus-shopping-api/src/main/java/cn/bugstack/ai/api"
        trigger_dir = REPO_ROOT / "campus-shopping-trigger/src/main/java/cn/bugstack/ai/trigger/http"
        self.assertGreaterEqual(len(list(api_dir.glob("I*Api.java"))), 15)
        self.assertEqual(_find_api_controller_mismatches(api_dir, trigger_dir), [])

        # Adversarial mutation check: orphan I*Api and uncontracted *Controller must be detected
        with tempfile.TemporaryDirectory() as tmp:
            fake_api = Path(tmp) / "api"
            fake_trigger = Path(tmp) / "trigger"
            fake_api.mkdir()
            fake_trigger.mkdir()
            (fake_api / "IDemoApi.java").write_text("public interface IDemoApi {}", encoding="utf-8")
            (fake_api / "IOrphanApi.java").write_text("public interface IOrphanApi {}", encoding="utf-8")
            (fake_trigger / "DemoController.java").write_text(
                "public class DemoController implements IDemoApi {}",
                encoding="utf-8",
            )
            (fake_trigger / "RogueController.java").write_text("public class RogueController {}", encoding="utf-8")
            mismatches = _find_api_controller_mismatches(fake_api, fake_trigger)
            self.assertEqual(len(mismatches), 2)

    def test_zero_v_html_in_frontend_src(self):
        frontend_src = REPO_ROOT / "frontend/src"
        self.assertTrue(frontend_src.is_dir())
        self.assertEqual(_find_v_html_usages(frontend_src), [])

        with tempfile.TemporaryDirectory() as tmp:
            fake_src = Path(tmp)
            (fake_src / "Unsafe.vue").write_text('<template><div v-html="raw"></div></template>', encoding="utf-8")
            self.assertEqual(_find_v_html_usages(fake_src), ["Unsafe.vue"])

    def test_system_evolution_wave_docs_internal_links_resolve_cleanly(self):
        arch_dir = REPO_ROOT / "docs/architecture"
        wave_docs = sorted(arch_dir.glob("SYSTEM-EVOLUTION-WAVE*.md"))
        self.assertGreaterEqual(len(wave_docs), 2, "Expected both Wave 2 and Wave 3 evolution reference docs")
        for doc in wave_docs:
            with self.subTest(doc=doc.name):
                self.assertEqual(_find_markdown_link_issues(doc), [])

        with tempfile.TemporaryDirectory() as tmp:
            bad_doc = Path(tmp) / "SYSTEM-EVOLUTION-WAVE99.md"
            bad_doc.write_text("Broken [missing](./does-not-exist.md) link\n```mermaid\nflowchart TB\n", encoding="utf-8")
            self.assertEqual(len(_find_markdown_link_issues(bad_doc)), 2)


if __name__ == "__main__":
    unittest.main()
