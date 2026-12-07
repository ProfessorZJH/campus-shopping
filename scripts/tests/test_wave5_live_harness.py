from __future__ import annotations

import importlib.util
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import time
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


harness = _load_script_module("verify_live_fullstack", "verify-live-fullstack.py")


def _find_markdown_link_issues(md_path: Path) -> list[str]:
    issues: list[str] = []
    text = md_path.read_text(encoding="utf-8")
    fence_count = sum(1 for line in text.splitlines() if line.lstrip().startswith("```"))
    if fence_count % 2 != 0:
        issues.append(f"{md_path.name}: unbalanced fenced code blocks ({fence_count})")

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


class Wave5LiveFullStackHarnessTest(unittest.TestCase):
    def test_self_test_mode_passes_fast_and_leaves_repo_clean(self):
        with tempfile.TemporaryDirectory(prefix="wave5-live-ut-") as tmp_dir:
            out_file = Path(tmp_dir) / "self-test-report.json"
            t0 = time.perf_counter()
            stdout = io.StringIO()
            with patch("sys.stdout", stdout):
                rc = harness.main(["--self-test", "--output", str(out_file)])
            elapsed = time.perf_counter() - t0

            self.assertEqual(rc, 0, stdout.getvalue())
            self.assertLess(elapsed, 10.0, f"--self-test should finish quickly, took {elapsed:.2f}s")
            self.assertTrue(out_file.is_file())

            report = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(report["status"], "PASS")
            self.assertEqual(report["mode"], "self-test")
            self.assertFalse(report["existingDatabaseUsed"])
            self.assertFalse(report["externalLlmUsed"])
            self.assertGreaterEqual(report["checksPassed"], 12)
            self.assertIsNotNone(report["performance"])
            self.assertEqual(report["performance"]["status"], "PASS")
            self.assertTrue(report["performance"]["slo"]["passed"])

            check_names = {c["name"] for c in report["checks"]}
            for required in (
                "ephemeral_port_allocation",
                "output_path_jail",
                "secret_redaction_guard",
                "sql_migration_manifest_consistency",
                "process_command_and_env_assembly",
                "spa_shell_and_security_headers",
                "public_endpoints_and_traceparent",
                "auth_session_csrf_and_admin_bootstrap",
                "merchant_admission_catalog_replenish_publish",
                "live_ai_guide_sse_stream",
                "commerce_trade_pickup_review_insights_governance",
                "admin_prometheus_metrics_0_0_4",
                "wave3_perf_benchmark_slo",
            ):
                self.assertIn(required, check_names)

    def test_ephemeral_port_picker_returns_distinct_non_fixed_ports(self):
        ports = harness.allocate_distinct_ports(3)
        self.assertEqual(len(ports), 3)
        self.assertEqual(len(set(ports)), 3)
        for port in ports:
            self.assertGreater(port, 0)
            self.assertNotIn(port, harness.FORBIDDEN_FIXED_PORTS)
        for must_block in (3306, 6379, 6380, 8001, 8080, 8091, 8100):
            self.assertIn(must_block, harness.FORBIDDEN_FIXED_PORTS)

        with self.assertRaises(ValueError):
            harness.build_process_specs(
                mysql_bin=Path("/opt/mysql/bin"),
                jar_path=Path("/opt/app.jar"),
                ai_python=Path(sys.executable),
                workspace=Path(tempfile.gettempdir()) / "campus-live-fullstack-test",
                mysql_port=3306,
                ai_port=ports[1],
                java_port=ports[2],
                mysql_password="ephemeral_mysql_pass_123456",
                ai_service_key="ephemeral_ai_service_key_1234567890",
                admin_username="admin_test",
                admin_password="ephemeral_admin_pass_123456",
            )

        with self.assertRaises(ValueError):
            harness.build_process_specs(
                mysql_bin=Path("/opt/mysql/bin"),
                jar_path=Path("/opt/app.jar"),
                ai_python=Path(sys.executable),
                workspace=Path(tempfile.gettempdir()) / "campus-live-fullstack-test",
                mysql_port=ports[0],
                ai_port=ports[0],
                java_port=ports[2],
                mysql_password="ephemeral_mysql_pass_123456",
                ai_service_key="ephemeral_ai_service_key_1234567890",
                admin_username="admin_test",
                admin_password="ephemeral_admin_pass_123456",
            )

    def test_output_path_jail_restricts_writes_to_var_verify_or_tempdir(self):
        default_out = harness.resolve_safe_output(None)
        self.assertEqual(default_out, (REPO_ROOT / "var" / "verify" / "live-fullstack-report.json").resolve())

        nested_verify = harness.resolve_safe_output(Path("var/verify/sub/custom-live.json"))
        self.assertEqual(nested_verify, (REPO_ROOT / "var" / "verify" / "sub" / "custom-live.json").resolve())

        with tempfile.TemporaryDirectory(prefix="wave5-jail-") as tmp_dir:
            temp_out = harness.resolve_safe_output(Path(tmp_dir) / "report.json")
            self.assertEqual(temp_out, (Path(tmp_dir) / "report.json").resolve())

        for forbidden in (
            REPO_ROOT / "docs" / "testing" / "evidence" / "live.json",
            REPO_ROOT / "scripts" / "live.json",
            REPO_ROOT / "campus-shopping-app" / "report.json",
            REPO_ROOT / "var" / "verify",
            Path(tempfile.gettempdir()),
            Path("../outside-live-report.json"),
        ):
            with self.subTest(forbidden=str(forbidden)):
                with self.assertRaises(ValueError):
                    harness.resolve_safe_output(forbidden)

    def test_secret_redaction_strips_ephemeral_admin_password_and_ai_service_key(self):
        admin_pass = "Adm_" + secrets.token_urlsafe(18)
        ai_key = "AiKey_" + secrets.token_urlsafe(24)
        mysql_pass = "MySql_" + secrets.token_urlsafe(18)
        secrets_list = [admin_pass, ai_key, mysql_pass]

        dirty_report = {
            "status": "PASS",
            "adminPassword": admin_pass,
            "aiServiceKey": ai_key,
            "mysql_pwd": mysql_pass,
            "csrfToken": "csrf_should_be_redacted",
            "diagnostic": (
                f"failed auth header Bearer abcdef1234567890 key={ai_key} pwd={admin_pass} "
                f"JSESSIONID=S1234567890abcdef X-Service-Key: raw_key_header MYSQL_PWD=raw_pwd"
            ),
            "nested": [{"note": f"sk-live9876543210 {mysql_pass}"}],
        }
        redacted = harness.redact_secrets(dirty_report, secrets_list)
        serialized = json.dumps(redacted, ensure_ascii=False)

        self.assertEqual(redacted["adminPassword"], "[REDACTED]")
        self.assertEqual(redacted["aiServiceKey"], "[REDACTED]")
        self.assertEqual(redacted["mysql_pwd"], "[REDACTED]")
        self.assertEqual(redacted["csrfToken"], "[REDACTED]")
        self.assertNotIn(admin_pass, serialized)
        self.assertNotIn(ai_key, serialized)
        self.assertNotIn(mysql_pass, serialized)
        self.assertNotIn("sk-live9876543210", serialized)
        self.assertNotIn("abcdef1234567890", serialized)
        self.assertNotIn("S1234567890abcdef", serialized)
        self.assertNotIn("raw_key_header", serialized)
        self.assertNotIn("raw_pwd", serialized)
        harness.assert_no_secrets_leaked(serialized, secrets_list)

        with self.assertRaises(AssertionError):
            harness.assert_no_secrets_leaked(f"leak:{ai_key}", secrets_list)
        with self.assertRaises(AssertionError):
            harness.assert_no_secrets_leaked("header JSESSIONID=deadbeef1234", secrets_list)

    def test_sse_frame_parser_handles_mixed_line_endings_utf8_and_comments(self):
        raw_sse = (
            ": keepalive comment\r\n"
            "event: started\r\n"
            'data: {"conversationId":"c1","mode":"FULL_RESPONSE","data":null,"errorCode":null}\r\n'
            "\r\n"
            "event:delta\n"
            'data:{"conversationId":"c1","mode":"STREAMING","data":{"text":"冰萃乌龙"},"errorCode":null}\n'
            "\n"
            "event: completed\r"
            'data: {"conversationId":"c1","mode":"FULL_RESPONSE","data":{"answer":"冰萃乌龙"},"errorCode":null}\r'
            "\r"
        ).encode("utf-8")

        frames = harness.parse_sse_frames(raw_sse)
        self.assertEqual([f["event"] for f in frames], ["started", "delta", "completed"])
        self.assertEqual(frames[0]["data"]["conversationId"], "c1")
        self.assertEqual(frames[1]["data"]["data"]["text"], "冰萃乌龙")
        self.assertEqual(frames[2]["data"]["data"]["answer"], "冰萃乌龙")

    def test_prometheus_validator_rejects_raw_cr_and_malformed_type(self):
        valid = (
            "# HELP campus_req_total Total requests\n"
            "# TYPE campus_req_total counter\n"
            'campus_req_total{route="/api/v1/products"} 42\n'
        )
        summary = harness.validate_prometheus_text(valid)
        self.assertEqual(summary["sampleCount"], 1)
        self.assertEqual(summary["metricTypes"], 1)

        with self.assertRaises(AssertionError):
            harness.validate_prometheus_text(valid.replace("\n", "\r\n"))

        with self.assertRaises(AssertionError):
            harness.validate_prometheus_text("# TYPE bad_metric bogus_type\nbad_metric 1\n")

        with self.assertRaises(AssertionError):
            harness.validate_prometheus_text("# HELP empty_only Only comments\n")

    def test_csrf_cookie_http_client_and_loopback_stub_enforce_security_and_complete_e2e(self):
        admin_user = "ut_admin"
        admin_pass = secrets.token_urlsafe(20)
        server, thread = harness.start_loopback_stub_server(admin_user, admin_pass)
        try:
            base_url = f"http://127.0.0.1:{server.server_address[1]}"
            client = harness.LiveHttpClient(base_url, timeout=15.0)

            # Unauthenticated protected endpoint returns 401/A0004
            status, _, raw = client.request_raw("GET", "/api/v1/workspace")
            self.assertEqual(status, 401)
            self.assertEqual(json.loads(raw.decode("utf-8"))["code"], "A0004")

            # Missing CSRF on write returns 403/A0005
            status, _, raw = client.request_raw(
                "POST",
                "/api/v1/auth/login",
                body={"username": admin_user, "password": admin_pass},
                include_csrf=False,
            )
            self.assertEqual(status, 403)
            self.assertEqual(json.loads(raw.decode("utf-8"))["code"], "A0005")

            # Public discovery/home uses real DiscoveryHomeResponseDTO keys (no phantom latestProducts)
            home_payload, _ = client.request_json("GET", "/api/v1/discovery/home")
            self.assertEqual(
                set(home_payload["data"].keys()),
                {"hotKeywords", "hotProducts", "recommendedProducts", "recentProducts", "favoriteProductIds"},
            )

            # Full E2E flow with perf disabled completes cleanly and redacts all secrets
            ephemeral_secrets = [admin_pass]
            flow = harness.run_e2e_flows(
                base_url=base_url,
                admin_username=admin_user,
                admin_password=admin_pass,
                mode="self-test",
                with_perf=False,
                with_browser=False,
                timeout=15.0,
                ephemeral_secrets=ephemeral_secrets,
            )
            self.assertEqual(len(flow["checks"]), 7)
            prom_check = next(c for c in flow["checks"] if c["name"] == "admin_prometheus_metrics_0_0_4")
            self.assertTrue(prom_check["detail"]["nonAdminRejected403"])
            serialized = json.dumps(harness.redact_secrets(flow, ephemeral_secrets), ensure_ascii=False)
            harness.assert_no_secrets_leaked(serialized, ephemeral_secrets)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5.0)

    def test_sql_migration_manifest_and_isolated_process_specs(self):
        mig = harness.verify_migration_manifest_consistency(REPO_ROOT)
        self.assertGreaterEqual(mig["migrationCount"], 22)
        self.assertTrue(mig["schemaSqlPresent"])
        self.assertTrue(mig["dataSqlPresent"])

        ports = harness.allocate_distinct_ports(3)
        ai_key = secrets.token_urlsafe(32)
        mysql_pass = secrets.token_urlsafe(24)
        admin_pass = secrets.token_urlsafe(24)
        fake_host_env = {
            "PATH": os.environ.get("PATH", ""),
            "LLM_API_KEY": "sk-must-be-cleared-from-host",
            "QDRANT_URL": "https://qdrant.example.invalid",
            "LLM_TIMEOUT_SECONDS": "999",
            "MILVUS_TRANSPORT": "bogus",
            "IMAGE_PROVIDER": "QINIU",
            "SPRING_PROFILES_ACTIVE": "prod",
            "CAMPUS_DATABASE_VALIDATE_SCHEMA": "false",
            "HTTP_PROXY": "http://proxy.invalid:8080",
            "HTTPS_PROXY": "http://proxy.invalid:8080",
            "REDIS_ENABLED": "true",
        }
        specs = harness.build_process_specs(
            mysql_bin=Path("/opt/mysql/bin"),
            jar_path=REPO_ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar",
            ai_python=Path(sys.executable),
            workspace=Path(tempfile.gettempdir()) / "campus-live-fullstack-spec",
            mysql_port=ports[0],
            ai_port=ports[1],
            java_port=ports[2],
            mysql_password=mysql_pass,
            ai_service_key=ai_key,
            admin_username="spec_admin",
            admin_password=admin_pass,
            base_env=fake_host_env,
        )
        self.assertIn("--initialize-insecure", specs["mysql"]["initCmd"])
        self.assertIn("--factory", specs["ai"]["cmd"])
        self.assertIn("app.main:create_app", specs["ai"]["cmd"])
        self.assertEqual(specs["ai"]["env"]["LLM_API_KEY"], "")
        self.assertEqual(specs["ai"]["env"]["QDRANT_URL"], "")
        self.assertNotIn("LLM_TIMEOUT_SECONDS", specs["ai"]["env"])
        self.assertNotIn("MILVUS_TRANSPORT", specs["ai"]["env"])
        self.assertNotIn("HTTP_PROXY", specs["ai"]["env"])
        self.assertNotIn("HTTPS_PROXY", specs["java"]["env"])
        self.assertEqual(specs["ai"]["env"]["NO_PROXY"], "127.0.0.1,localhost")
        self.assertEqual(specs["ai"]["env"]["AI_SERVICE_KEY"], ai_key)
        self.assertEqual(specs["java"]["env"]["AI_SERVICE_URL"], f"http://127.0.0.1:{ports[1]}")
        self.assertEqual(specs["java"]["env"]["AI_SERVICE_KEY"], ai_key)
        self.assertEqual(specs["java"]["env"]["REDIS_ENABLED"], "false")
        self.assertEqual(specs["java"]["env"]["DB_INIT_MODE"], "never")
        self.assertEqual(specs["java"]["env"]["BOOTSTRAP_ADMIN"], "true")
        self.assertEqual(specs["java"]["env"]["IMAGE_PROVIDER"], "LOCAL")
        self.assertEqual(specs["java"]["env"]["AI_AGENT_RUNTIME_ENABLED"], "false")
        self.assertNotIn("SPRING_PROFILES_ACTIVE", specs["java"]["env"])
        self.assertNotIn("CAMPUS_DATABASE_VALIDATE_SCHEMA", specs["java"]["env"])
        self.assertIn("--campus.database.validate-schema=true", specs["java"]["cmd"])
        self.assertIn("--campus.jobs.enabled=false", specs["java"]["cmd"])
        self.assertIn("--campus.security.rate-limit-enabled=false", specs["java"]["cmd"])
        self.assertIn(f":{ports[0]}/{harness.LIVE_DB_NAME}", specs["java"]["env"]["DB_URL"])

    def test_mysql_cli_flags_isolation_and_secret_redaction_on_error(self):
        secret_pwd = "MySqlErrSecret_" + secrets.token_urlsafe(12)
        captured_cmd: list[str] = []
        captured_env: dict[str, str] = {}

        def fake_run(cmd, *, input, stdout, stderr, env, creationflags, timeout, check):
            captured_cmd.extend(cmd)
            captured_env.update(env)
            return subprocess.CompletedProcess(
                cmd,
                1,
                stdout=b"",
                stderr=f"ERROR 1064 near '{secret_pwd}'".encode("utf-8"),
            )

        with patch.object(harness.subprocess, "run", side_effect=fake_run):
            with self.assertRaises(RuntimeError) as ctx:
                harness._run_mysql_cli(
                    Path("C:/mysql/bin/mysql.exe"),
                    port=44306,
                    password=secret_pwd,
                    sql_input="SELECT 1;\n",
                )
        self.assertEqual(captured_cmd[1], "--no-defaults")
        self.assertIn("--get-server-public-key", captured_cmd)
        self.assertNotIn(secret_pwd, " ".join(captured_cmd))
        self.assertEqual(captured_env.get("MYSQL_PWD"), secret_pwd)
        self.assertNotIn(secret_pwd, str(ctx.exception))
        self.assertIn("[REDACTED]", str(ctx.exception))

    def test_windows_process_tree_termination_uses_taskkill_immediately(self):
        class FakeProc:
            pid = 99999

            def __init__(self):
                self.waited = False

            def poll(self):
                return None

            def wait(self, timeout=None):
                self.waited = True
                return 0

            def terminate(self):
                raise AssertionError("On Windows, taskkill /T /F should run before plain terminate()")

        proc = FakeProc()
        recorded_cmds: list[list[str]] = []

        def fake_run(cmd, **kwargs):
            recorded_cmds.append(list(cmd))
            return subprocess.CompletedProcess(cmd, 0)

        with patch.object(harness.os, "name", "nt"), patch.object(harness.subprocess, "run", side_effect=fake_run):
            harness.terminate_process_tree(proc)

        self.assertEqual(recorded_cmds, [["taskkill", "/PID", "99999", "/T", "/F"]])
        self.assertTrue(proc.waited)

    def test_remove_temp_workspace_guards_against_non_owned_directories(self):
        temp_parent = Path(tempfile.gettempdir()).resolve()
        ws = Path(tempfile.mkdtemp(prefix="campus-live-fullstack-", dir=temp_parent))
        (ws / "marker.txt").write_text("ephemeral", encoding="utf-8")
        harness.remove_temp_workspace(ws, temp_parent=temp_parent)
        self.assertFalse(ws.exists())

        with self.assertRaises(ValueError):
            harness.remove_temp_workspace(REPO_ROOT / "scripts", temp_parent=temp_parent)

        other_tmp = Path(tempfile.mkdtemp(prefix="unrelated-dir-", dir=temp_parent))
        try:
            with self.assertRaises(ValueError):
                harness.remove_temp_workspace(other_tmp, temp_parent=temp_parent)
        finally:
            other_tmp.rmdir()

    def test_wave5_architecture_doc_exists_and_all_relative_links_resolve(self):
        doc_path = REPO_ROOT / "docs" / "architecture" / "SYSTEM-EVOLUTION-WAVE5-20261206.md"
        self.assertTrue(doc_path.is_file(), f"Missing Wave 5 architecture doc: {doc_path}")
        content = doc_path.read_text(encoding="utf-8")
        for track in ("Track 5A", "Track 5B", "Track 5C", "Track 5D", "Track 5E", "Track 5F", "Track 5G", "Track 5H"):
            self.assertIn(track, content)
        self.assertIn("```mermaid", content)
        self.assertIn("verify-live-fullstack.py", content)

        issues = _find_markdown_link_issues(doc_path)
        self.assertEqual(issues, [], f"Markdown link/fence issues in {doc_path.name}: {issues}")

    def test_browser_console_401_filter_and_server_error_helpers(self):
        # Pre-login anonymous /api/v1/auth/me 401 is expected and filtered
        self.assertEqual(
            harness.classify_browser_console_message(
                msg_type="error",
                text="Failed to load resource: the server responded with a status of 401 ()",
                url="http://127.0.0.1:53639/api/v1/auth/me",
                logged_in=False,
            ),
            ("expected_anon_auth_401", None),
        )

        # Post-login /api/v1/auth/me 401 must NOT be ignored
        kind, detail = harness.classify_browser_console_message(
            msg_type="error",
            text="Failed to load resource: 401",
            url="http://127.0.0.1:53639/api/v1/auth/me",
            logged_in=True,
        )
        self.assertEqual(kind, "error")
        self.assertIn("/api/v1/auth/me", detail or "")

        # Pre-login 401 on any other endpoint must NOT be ignored
        kind, detail = harness.classify_browser_console_message(
            msg_type="error",
            text="Failed to load resource: 401",
            url="http://127.0.0.1:53639/api/v1/orders/page",
            logged_in=False,
        )
        self.assertEqual(kind, "error")
        self.assertIn("/api/v1/orders/page", detail or "")

        # Pre-login 500 on /api/v1/auth/me must NOT be ignored
        kind, _ = harness.classify_browser_console_message(
            msg_type="error",
            text="Failed to load resource: 500",
            url="http://127.0.0.1:53639/api/v1/auth/me",
            logged_in=False,
        )
        self.assertEqual(kind, "error")

        # Non-error console messages are ignored
        self.assertEqual(
            harness.classify_browser_console_message(
                msg_type="warning",
                text="some warning",
                url="http://127.0.0.1:53639/",
                logged_in=True,
            ),
            ("ignore", None),
        )

        # Server error helper flags >=500 only
        self.assertIsNone(harness.format_browser_server_error(200, "GET", "http://127.0.0.1/api/v1/orders/page"))
        self.assertIsNone(harness.format_browser_server_error(401, "GET", "http://127.0.0.1/api/v1/auth/me"))
        self.assertIsNone(harness.format_browser_server_error(403, "GET", "http://127.0.0.1/api/v1/admin/observability/metrics"))
        self.assertEqual(
            harness.format_browser_server_error(500, "GET", "http://127.0.0.1/api/v1/orders/page"),
            "HTTP 500 GET http://127.0.0.1/api/v1/orders/page",
        )

    def test_browser_orders_expectations_align_with_vue_sources(self):
        self.assertEqual(harness.format_short_order_id(None), "")
        self.assertEqual(harness.format_short_order_id(""), "")
        self.assertEqual(harness.format_short_order_id("ord-123456"), "ord-123456")
        self.assertEqual(harness.format_short_order_id("ord1234567890abcdef"), "ORD12345")

        spec = harness.build_browser_orders_expectations(
            expected_product_title="冰萃乌龙",
            expected_order_id="ord1234567890abcdef",
        )
        self.assertEqual(spec["listRoute"], "/#/orders")
        self.assertEqual(spec["detailRouteSuffix"], "#/orders/ord1234567890abcdef")
        self.assertEqual(spec["expectedDefaultTabText"], "全部")
        self.assertEqual(spec["expectedStatusText"], "已完成")
        self.assertEqual(spec["expectedCardActionText"], "查看详情")
        self.assertEqual(spec["expectedReviewedText"], "已评价")
        self.assertEqual(spec["expectedShortNo"], "#ORD12345")

        orders_js = (REPO_ROOT / "frontend" / "src" / "pages" / "Orders.vue").read_text(encoding="utf-8")
        order_card_vue = (REPO_ROOT / "frontend" / "src" / "components" / "OrderDetailCard.vue").read_text(encoding="utf-8")
        timeline_vue = (REPO_ROOT / "frontend" / "src" / "components" / "OrderTimelineDrawer.vue").read_text(encoding="utf-8")

        self.assertIn("tab = ref('ALL')", orders_js)
        self.assertIn("['ALL', '全部']", orders_js)
        self.assertIn("order-tabs tmall-order-tabs", orders_js)
        self.assertIn("orders-grid", orders_js)
        self.assertIn("@open=\"(oid) => go('/orders/' + pathId(oid))\"", orders_js)
        self.assertIn("consumer-order-card", order_card_vue)
        self.assertIn("emit('open', order.orderId)", order_card_vue)
        self.assertIn("order-card-head", order_card_vue)
        self.assertIn("order-short-no", order_card_vue)
        self.assertIn("order-cta-pill", order_card_vue)
        self.assertIn("return '查看详情'", order_card_vue)
        self.assertIn("order-detail-line", order_card_vue)
        self.assertIn("reviewed-done-pill", order_card_vue)
        self.assertIn("已评价", order_card_vue)
        self.assertIn("pickup-hero", timeline_vue)
        self.assertIn("complete: detail.status === 'COMPLETED'", timeline_vue)

    def test_run_browser_smoke_orders_journey_and_error_guards_with_stubbed_playwright(self):
        from types import ModuleType, SimpleNamespace

        def _make_playwright_module(*, inject_post_login_500: bool = False, leak_secret_in_error: str = ""):
            events: list[str] = []

            class FakeExpect:
                def __init__(self, target):
                    self.target = target

                def to_be_visible(self, timeout=None):
                    events.append(f"visible:{self.target.selector}")

                def to_have_count(self, count, timeout=None):
                    events.append(f"count:{self.target.selector}={count}")

                def to_have_text(self, text, timeout=None):
                    events.append(f"text:{self.target.selector}={text}")

                def to_contain_text(self, text, timeout=None):
                    events.append(f"contain:{self.target.selector}={text}")

                def to_have_url(self, pattern, timeout=None):
                    pat = pattern.pattern if hasattr(pattern, "pattern") else str(pattern)
                    events.append(f"url:{pat}")

            class FakeLocator:
                def __init__(self, selector, page):
                    self.selector = selector
                    self.page = page

                @property
                def first(self):
                    return FakeLocator(f"{self.selector}:first", self.page)

                @property
                def last(self):
                    return FakeLocator(f"{self.selector}:last", self.page)

                def locator(self, sub):
                    return FakeLocator(f"{self.selector} {sub}", self.page)

                def filter(self, has_text=None):
                    return FakeLocator(f"{self.selector}[text={has_text}]", self.page)

                def fill(self, value):
                    events.append(f"fill:{self.selector}")

                def click(self):
                    events.append(f"click:{self.selector}")
                    if inject_post_login_500 and "consumer-order-card" in self.selector:
                        resp = SimpleNamespace(
                            status=500,
                            url=f"http://127.0.0.1:59999/api/v1/orders/ord1234567890?pwd={leak_secret_in_error}",
                            request=SimpleNamespace(method="GET"),
                        )
                        self.page.handlers["response"](resp)

                def inner_text(self):
                    return "为您推荐冰萃乌龙，20元以内现做自提。"

            class FakeResponseCtx:
                def __init__(self):
                    self.value = SimpleNamespace(status=200)

                def __enter__(self):
                    return self

                def __exit__(self, exc_type, exc, tb):
                    return False

            class FakePage:
                def __init__(self):
                    self.handlers = {}

                def on(self, name, fn):
                    self.handlers[name] = fn

                def goto(self, url, wait_until=None, timeout=None):
                    events.append(f"goto:{url}")
                    if url.endswith("/#/"):
                        # Simulate expected pre-login anonymous /api/v1/auth/me 401 probe
                        self.handlers["console"](
                            SimpleNamespace(
                                type="error",
                                text="Failed to load resource: 401",
                                location={"url": "http://127.0.0.1:59999/api/v1/auth/me"},
                            )
                        )

                def locator(self, selector):
                    return FakeLocator(selector, self)

                def get_by_label(self, label):
                    return FakeLocator(f"label:{label}", self)

                def expect_response(self, predicate, timeout=None):
                    return FakeResponseCtx()

            class FakeContext:
                def new_page(self):
                    return FakePage()

            class FakeBrowser:
                def new_context(self, **kwargs):
                    return FakeContext()

                def close(self):
                    events.append("browser:close")

            class FakePlaywrightCtx:
                def __enter__(self):
                    return SimpleNamespace(chromium=SimpleNamespace(launch=lambda **kwargs: FakeBrowser()))

                def __exit__(self, exc_type, exc, tb):
                    return False

            pw_pkg = ModuleType("playwright")
            sync_mod = ModuleType("playwright.sync_api")
            sync_mod.expect = lambda target: FakeExpect(target)
            sync_mod.sync_playwright = lambda: FakePlaywrightCtx()
            pw_pkg.sync_api = sync_mod
            return pw_pkg, sync_mod, events

        buyer_pwd = "BrowserBuyerSecret_" + secrets.token_urlsafe(12)
        pw_pkg, sync_mod, events = _make_playwright_module()
        with patch.dict(sys.modules, {"playwright": pw_pkg, "playwright.sync_api": sync_mod}):
            summary = harness.run_browser_smoke(
                "http://127.0.0.1:59999",
                buyer_username="live_buyer",
                buyer_password=buyer_pwd,
                expected_product_title="冰萃乌龙",
                expected_order_id="ord1234567890abcdef",
            )

        self.assertEqual(summary["status"], "PASS")
        self.assertEqual(summary["consoleErrors"], 0)
        self.assertEqual(summary["pageErrors"], 0)
        self.assertEqual(summary["serverErrors"], 0)
        self.assertEqual(summary["expectedAnonAuthProbe401"], 1)
        self.assertTrue(summary["ordersListVerified"])
        self.assertTrue(summary["orderDetailVerified"])
        self.assertEqual(summary["completedOrderShortNo"], "#ORD12345")
        self.assertIn("goto:http://127.0.0.1:59999/#/orders", events)
        self.assertIn("text:.order-tabs.tmall-order-tabs button.active=全部", events)
        self.assertIn("text:.orders-grid .consumer-order-card[text=冰萃乌龙]:first .order-cta-pill=查看详情", events)
        self.assertIn("click:.orders-grid .consumer-order-card[text=冰萃乌龙]:first", events)
        self.assertTrue(any(ev.startswith("url:") and "ord1234567890abcdef" in ev for ev in events), events)
        self.assertIn("visible:section.pickup-hero.complete", events)
        self.assertIn("visible:.reviewed-done-pill", events)
        self.assertIn("contain:.reviewed-done-pill=已评价", events)
        self.assertIn("browser:close", events)

        # Post-login 500 must fail AND redact buyer password from error message
        pw_pkg_err, sync_mod_err, _ = _make_playwright_module(
            inject_post_login_500=True,
            leak_secret_in_error=buyer_pwd,
        )
        with patch.dict(sys.modules, {"playwright": pw_pkg_err, "playwright.sync_api": sync_mod_err}):
            with self.assertRaises(AssertionError) as ctx:
                harness.run_browser_smoke(
                    "http://127.0.0.1:59999",
                    buyer_username="live_buyer",
                    buyer_password=buyer_pwd,
                    expected_product_title="冰萃乌龙",
                    expected_order_id="ord1234567890abcdef",
                )
        self.assertNotIn(buyer_pwd, str(ctx.exception))
        self.assertIn("HTTP 500", str(ctx.exception))

    def test_final_wave6_architecture_doc_exists_and_all_relative_links_resolve(self):
        doc_path = REPO_ROOT / "docs" / "architecture" / "SYSTEM-EVOLUTION-FINAL-20261206.md"
        self.assertTrue(doc_path.is_file(), f"Missing final Wave 6 architecture doc: {doc_path}")
        content = doc_path.read_text(encoding="utf-8")
        for wave in ("Wave 1", "Wave 2", "Wave 3", "Wave 4", "Wave 5", "Wave 6"):
            self.assertIn(wave, content)
        self.assertIn("```mermaid", content)
        self.assertIn("ArchitectureFitnessTest.java", content)
        self.assertIn("verify-live-fullstack.py", content)

        issues = _find_markdown_link_issues(doc_path)
        self.assertEqual(issues, [], f"Markdown link/fence issues in {doc_path.name}: {issues}")


if __name__ == "__main__":
    unittest.main()
