from __future__ import annotations

import importlib.util
import io
import json
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch


SCRIPTS_DIR = Path(__file__).resolve().parents[1]
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def _load_verify_containers():
    script_path = SCRIPTS_DIR / "verify-containers.py"
    spec = importlib.util.spec_from_file_location("verify_containers_mod", script_path)
    assert spec is not None and spec.loader is not None, f"Unable to load {script_path}"
    module = importlib.util.module_from_spec(spec)
    sys.modules["verify_containers_mod"] = module
    spec.loader.exec_module(module)
    return module


vc = _load_verify_containers()


class VerifyContainersDiagnosticsTest(unittest.TestCase):
    def test_redact_container_logs_scrubs_all_random_secrets_and_headers(self):
        secrets_map = {
            "REDIS_SECURITY_PASSWORD": f"rsec_{secrets.token_hex(16)}/+=",
            "REDIS_CACHE_PASSWORD": f"rcache_{secrets.token_hex(16)}",
            "DB_PASSWORD": f"db_{secrets.token_hex(16)}",
            "MYSQL_ROOT_PASSWORD": f"root_{secrets.token_hex(16)}",
            "AI_SERVICE_KEY": f"aisk_{secrets.token_hex(24)}",
            "ADMIN_PASSWORD": f"adm_{secrets.token_hex(16)}",
            "QDRANT_API_KEY": f"qd_{secrets.token_hex(16)}",
            "MILVUS_TOKEN": f"mtok_{secrets.token_hex(16)}",
            "APP_PORT": "18091",
            "ADMIN_USERNAME": "container_admin",
        }
        raw_logs = "\n".join(
            [
                f"app-1  | Connecting jdbc:mysql://campus_app:{secrets_map['DB_PASSWORD']}@mysql:3306/campus_shopping",
                f"app-1  | REDISCLI_AUTH={secrets_map['REDIS_SECURITY_PASSWORD']} cache={secrets_map['REDIS_CACHE_PASSWORD']}",
                f"ai-1   | X-AI-Service-Key: {secrets_map['AI_SERVICE_KEY']} QDRANT_API_KEY={secrets_map['QDRANT_API_KEY']}",
                f"app-1  | Authorization: Bearer bearer_inline_token_99887766",
                f"mysql  | MYSQL_ROOT_PASSWORD={secrets_map['MYSQL_ROOT_PASSWORD']} admin={secrets_map['ADMIN_PASSWORD']}",
                f"ai-1   | milvus={secrets_map['MILVUS_TOKEN']} secret=内部采购口令_deadbeef1234",
                'ai-1   | payload={"title":"doc","base64":"c2VjcmV0X2RvY19ib2R5"}',
                "app-1  | Listening on port 18091 as container_admin",
            ]
        )
        redacted = vc.redact_container_logs(raw_logs, secrets_map)
        for key, value in secrets_map.items():
            if any(word in key for word in ("PASSWORD", "KEY", "TOKEN")):
                self.assertNotIn(value, redacted, f"Secret {key} leaked in redacted logs")
        self.assertNotIn("bearer_inline_token_99887766", redacted)
        self.assertNotIn("内部采购口令_deadbeef1234", redacted)
        self.assertNotIn("c2VjcmV0X2RvY19ib2R5", redacted)
        self.assertIn("[REDACTED]", redacted)
        self.assertIn("18091", redacted)
        self.assertIn("container_admin", redacted)

    def test_extract_failure_diagnostics_reports_http_failures_and_cr08_context(self):
        secret_key = f"aisk_{secrets.token_hex(16)}"
        raw_logs = "\n".join(
            [
                "app-1  | INFO Started Application in 3.2 seconds",
                "ai-1   | INFO Uvicorn running on http://0.0.0.0:8100",
                "ai-1   | INFO POST /v1/index received",
                "ai-1   | Traceback (most recent call last):",
                'ai-1   |   File "/app/app/engine.py", line 188, in index_document',
                "ai-1   | sqlite3.OperationalError: attempt to write a readonly database",
                f"app-1  | ERROR 知识索引调用失败 status=503 key={secret_key}",
                "app-1  | WARN knowledge document index returned HTTP 500",
            ]
        )
        redacted = vc.redact_container_logs(raw_logs, {"AI_SERVICE_KEY": secret_key})
        with tempfile.TemporaryDirectory() as tmp:
            http_report = Path(tmp) / "container-http.json"
            http_report.write_text(
                json.dumps(
                    {
                        "status": "FAILED",
                        "error": f"POST /knowledge/bases/kb1/documents: HTTP=200, code=AI0001 (key={secret_key})",
                        "checks": [
                            {"request": "GET /auth/me", "http": 401, "businessCode": "A0004", "status": "PASS"},
                            {"check": "文档经真实Python接口建立索引", "status": "FAIL", "reason": "indexStatus=FAILED (503)"},
                        ],
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            summary = vc.extract_failure_diagnostics(redacted, http_report, secrets_map={"AI_SERVICE_KEY": secret_key})

        self.assertIn("[http-report] status=FAILED", summary)
        self.assertIn("[http-fail] 文档经真实Python接口建立索引: indexStatus=FAILED (503)", summary)
        self.assertIn("/v1/index", summary)
        self.assertIn("Traceback", summary)
        self.assertIn("readonly database", summary)
        self.assertIn("知识索引调用失败", summary)
        self.assertNotIn(secret_key, summary)
        self.assertLessEqual(len(summary.splitlines()), 120)

    def test_extract_failure_diagnostics_caps_output_at_120_lines_and_keeps_latest_errors(self):
        lines = [f"ai-1   | ERROR historical error #{i}" for i in range(1, 260)]
        lines.append("ai-1   | ERROR final_root_cause_readonly_503")
        redacted = "\n".join(lines)
        summary = vc.extract_failure_diagnostics(redacted, None, max_lines=120)
        summary_lines = summary.splitlines()
        self.assertLessEqual(len(summary_lines), 120)
        self.assertIn("final_root_cause_readonly_503", summary)
        self.assertNotIn("historical error #1\n", summary)

    def test_main_prints_redacted_diagnostics_on_smoke_failure_and_reraises_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "containers.json"
            http_report_path = output_path.parent / "container-http.json"
            captured_secrets: dict[str, str] = {}

            def fake_run(cmd, *args, **kwargs):
                if cmd[:2] == ["docker", "info"]:
                    return MagicMock(returncode=0)
                if "up" in cmd:
                    return MagicMock(returncode=0)
                if any("smoke-full.py" in str(part) for part in cmd):
                    env_idx = cmd.index("--env-file") + 1
                    for line in Path(cmd[env_idx]).read_text(encoding="utf-8").splitlines():
                        if "=" in line:
                            k, v = line.split("=", 1)
                            captured_secrets[k] = v
                    http_report_path.write_text(
                        json.dumps(
                            {
                                "status": "FAILED",
                                "error": "POST /knowledge/bases/b1/documents: HTTP=503",
                                "checks": [{"request": "POST /orders", "status": "PASS"}],
                            }
                        ),
                        encoding="utf-8",
                    )
                    raise subprocess.CalledProcessError(returncode=1, cmd=cmd)
                if "logs" in cmd:
                    leaked = (
                        f"ai-1 | ERROR /v1/index sqlite readonly DB_PASSWORD={captured_secrets.get('DB_PASSWORD', '')}\n"
                        f"app-1 | Exception AI_SERVICE_KEY={captured_secrets.get('AI_SERVICE_KEY', '')}\n"
                    )
                    return MagicMock(returncode=0, stdout=leaked)
                if "down" in cmd:
                    return MagicMock(returncode=0)
                return MagicMock(returncode=0)

            stderr_buf = io.StringIO()
            with (
                patch.object(sys, "argv", ["verify-containers.py", "--output", str(output_path)]),
                patch.object(vc.subprocess, "run", side_effect=fake_run),
                patch.object(sys, "stderr", stderr_buf),
            ):
                with self.assertRaises(subprocess.CalledProcessError) as ctx:
                    vc.main()

            self.assertEqual(ctx.exception.returncode, 1)
            stderr_text = stderr_buf.getvalue()
            self.assertIn("[http-report] status=FAILED", stderr_text)
            self.assertIn("[http-last-pass] POST /orders", stderr_text)
            self.assertIn("/v1/index sqlite readonly", stderr_text)
            self.assertLessEqual(len(stderr_text.splitlines()), 120)
            for key in ("DB_PASSWORD", "AI_SERVICE_KEY", "REDIS_PASSWORD", "AI_MYSQL_RO_PASSWORD", "ADMIN_PASSWORD"):
                self.assertNotIn(captured_secrets[key], stderr_text)
            saved_log = (output_path.parent / "containers.log").read_text(encoding="utf-8")
            for key in ("DB_PASSWORD", "AI_SERVICE_KEY", "REDIS_PASSWORD", "AI_MYSQL_RO_PASSWORD", "ADMIN_PASSWORD"):
                self.assertNotIn(captured_secrets[key], saved_log)

    def test_main_generates_wave2_env_and_provisions_campus_ai_ro_before_smoke(self):
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "containers.json"
            http_report_path = output_path.parent / "container-http.json"
            captured_env: dict[str, str] = {}
            observed_cmds: list[list[str]] = []
            exec_inputs: list[str] = []

            def fake_run(cmd, *args, **kwargs):
                observed_cmds.append([str(part) for part in cmd])
                if cmd[:2] == ["docker", "info"]:
                    return MagicMock(returncode=0)
                if "exec" in cmd and "mysql" in cmd:
                    exec_inputs.append(str(kwargs.get("input") or ""))
                    return MagicMock(returncode=0)
                if any("smoke-full.py" in str(part) for part in cmd):
                    env_idx = cmd.index("--env-file") + 1
                    for line in Path(cmd[env_idx]).read_text(encoding="utf-8").splitlines():
                        if "=" in line:
                            k, v = line.split("=", 1)
                            captured_env[k] = v
                    http_report_path.write_text(
                        json.dumps({"status": "PASS", "checks": [{"request": "GET /categories", "status": "PASS"}]}),
                        encoding="utf-8",
                    )
                    return MagicMock(returncode=0)
                if "cp" in cmd:
                    Path(cmd[-1]).write_bytes(b"jar-bytes")
                    return MagicMock(returncode=0)
                if "logs" in cmd:
                    return MagicMock(returncode=0, stdout="ok")
                return MagicMock(returncode=0)

            with (
                patch.object(sys, "argv", ["verify-containers.py", "--output", str(output_path)]),
                patch.object(vc.subprocess, "run", side_effect=fake_run),
            ):
                vc.main()

            self.assertIn("REDIS_PASSWORD", captured_env)
            self.assertIn("AI_MYSQL_RO_PASSWORD", captured_env)
            self.assertEqual(captured_env.get("AI_MYSQL_RO_SSL_MODE"), "DISABLED")
            self.assertNotIn("REDIS_SECURITY_PASSWORD", captured_env)
            self.assertEqual(len(exec_inputs), 1)
            self.assertIn("campus_ai_ro", exec_inputs[0])
            self.assertIn("GRANT SELECT ON campus_shopping.ai_product_vector", exec_inputs[0])
            self.assertIn("GRANT SELECT ON campus_shopping.ai_knowledge_chunk", exec_inputs[0])
            self.assertIn("GRANT SELECT ON campus_shopping.ai_vector_index_meta", exec_inputs[0])
            exec_idx = next(i for i, c in enumerate(observed_cmds) if "exec" in c and "mysql" in c)
            smoke_idx = next(i for i, c in enumerate(observed_cmds) if any("smoke-full.py" in p for p in c))
            self.assertLess(exec_idx, smoke_idx)


if __name__ == "__main__":
    unittest.main()
