#!/usr/bin/env python3
"""Wave 5 Track 5H: Isolated 3-Process Live Full-Stack E2E & Perf Orchestrator (stdlib-only).

Supports two execution modes:
1. --self-test: Fast (<5s), zero-external-binary self-verification covering:
   - Ephemeral loopback port allocation (never fixed production ports)
   - Ephemeral secret redaction & fail-closed leak guard
   - Repository SQL migration & database-manifest.json SHA-256 consistency
   - Isolated 3-process command & environment assembly
   - Full E2E HTTP/Cookie/CSRF/traceparent/SSE/Prometheus/Perf orchestration against
     an in-process loopback stub server
   - Strict var/verify/ (or temp dir) output path enforcement
2. --live: Spins up 3 completely isolated real processes on ephemeral 127.0.0.1 ports:
   - Fresh temporary MySQL 8 instance (--initialize-insecure, isolated schema campus_live_verify)
   - Real FastAPI AI service (uvicorn app.main:create_app --factory, local deterministic mode)
   - Real Spring Boot JVM (java -jar <jar>, REDIS_ENABLED=false, DB_INIT_MODE=never)
   Executes full real HTTP business + AI SSE stream + Prometheus + optional perf/browser
   checks, and guarantees process teardown and temp directory cleanup in try/finally.

Security & Isolation Invariants (AGENTS.md):
- Never reads .env, never touches existing MySQL databases or fixed ports (3306/8001/8080/8091).
- Generates random ephemeral credentials per run and redacts them from every saved report.
- Writes reports only under var/verify/ (or system temp dir in automated tests).
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import http.cookiejar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
VERIFY_ROOT = (ROOT / "var" / "verify").resolve()
DEFAULT_OUTPUT = VERIFY_ROOT / "live-fullstack-report.json"

FORBIDDEN_FIXED_PORTS: frozenset[int] = frozenset({3306, 6379, 6380, 8001, 8080, 8091, 8100})
W3C_TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")
ZERO_TRACE_ID = "0" * 32
ZERO_SPAN_ID = "0" * 16
SSE_LINE_SPLIT_RE = re.compile(r"\r\n|\n|\r")
PROM_LABEL_PAIR_SRC = r'[a-zA-Z_][a-zA-Z0-9_]*="(?:\\.|[^"\\])*"'
PROM_SAMPLE_RE = re.compile(
    rf'^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{{(\s*(?:{PROM_LABEL_PAIR_SRC}(?:\s*,\s*{PROM_LABEL_PAIR_SRC})*\s*,?\s*)?)\}})?\s+([-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?)$'
)
PIN_CODE_RE = re.compile(r"^\d{6}$")

SENSITIVE_KEY_TOKENS: tuple[str, ...] = (
    "password",
    "secret",
    "servicekey",
    "service_key",
    "x-service-key",
    "x_service_key",
    "apikey",
    "api_key",
    "authorization",
    "cookie",
    "csrf",
    "jsessionid",
    "credential",
    "mysql_pwd",
)
SECRET_PATTERN_RE = re.compile(
    r"(?:Bearer\s+[A-Za-z0-9._\-]{8,}|sk-[A-Za-z0-9_\-]{8,}|JSESSIONID=[A-Za-z0-9._\-]+|X-Service-Key\s*[:=]\s*\S+|MYSQL_PWD=\S+)",
    re.IGNORECASE,
)

EXTERNAL_AI_AND_REDIS_ENV_KEYS: tuple[str, ...] = (
    "QDRANT_URL",
    "QDRANT_API_KEY",
    "EMBEDDING_BASE_URL",
    "EMBEDDING_API_KEY",
    "EMBEDDING_MODEL",
    "LLM_BASE_URL",
    "LLM_API_KEY",
    "LLM_MODEL",
    "MILVUS_URI",
    "MILVUS_TOKEN",
    "AI_REDIS_URL",
    "AI_REDIS_PASSWORD",
    "AI_RERANKER_URL",
    "AI_RERANKER_KEY",
    "AI_RERANKER_MODEL",
    "AI_DISTRIBUTED_GATE_ENABLED",
    "REDIS_SECURITY_ADDRESS",
    "REDIS_SECURITY_PASSWORD",
    "REDIS_CACHE_ADDRESS",
    "REDIS_CACHE_PASSWORD",
    "REDIS_NAMESPACE",
    "QINIU_ACCESS_KEY",
    "QINIU_SECRET_KEY",
    "QINIU_BUCKET",
    "QINIU_DOWNLOAD_DOMAIN",
    "QINIU_REGION",
    "AI_EGRESS_BASE_IDS",
    "AI_EGRESS_MERCHANT_IDS",
)

HOST_ENV_KEYS_TO_STRIP: tuple[str, ...] = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "QDRANT_COLLECTION",
    "MILVUS_TRANSPORT",
    "MILVUS_PRODUCT_COLLECTION",
    "LLM_TIMEOUT_SECONDS",
    "AI_TRUSTED_HTTP_HOSTS",
    "SPRING_PROFILES_ACTIVE",
    "SPRING_APPLICATION_JSON",
    "CAMPUS_DATABASE_VALIDATE_SCHEMA",
    "QINIU_PRIVATE_BUCKET",
    "QINIU_PUBLIC_HTTP_DOWNLOAD",
    "MYSQL_PWD",
)

SUBPROCESS_FLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
LIVE_DB_NAME = "campus_live_verify"


# ---------------------------------------------------------------------------
# Port Allocation, Output Path Jail & Secret Redaction
# ---------------------------------------------------------------------------


def allocate_ephemeral_port(exclude: set[int] | None = None) -> int:
    """Bind 127.0.0.1:0 to allocate a fresh ephemeral port never colliding with fixed ports."""
    blocked = set(FORBIDDEN_FIXED_PORTS)
    if exclude:
        blocked.update(exclude)
    for _ in range(32):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            port = int(probe.getsockname()[1])
        if port > 0 and port not in blocked:
            return port
    raise RuntimeError("无法分配独立的本机回环临时端口")


def allocate_distinct_ports(count: int = 3) -> list[int]:
    """Allocate `count` distinct ephemeral ports on 127.0.0.1."""
    if count < 1:
        raise ValueError("count must be >= 1")
    chosen: list[int] = []
    used: set[int] = set()
    for _ in range(count):
        port = allocate_ephemeral_port(exclude=used)
        chosen.append(port)
        used.add(port)
    return chosen


def resolve_safe_output(
    output: Path | str | None,
    default_filename: str = "live-fullstack-report.json",
    *,
    allow_temp_dir: bool = True,
) -> Path:
    """Enforce output strictly inside var/verify/ (or system temp dir when permitted)."""
    if output is None:
        return (VERIFY_ROOT / default_filename).resolve()
    raw = Path(output)
    candidate = (raw if raw.is_absolute() else (ROOT / raw)).resolve()
    allowed_roots = [VERIFY_ROOT]
    if allow_temp_dir:
        allowed_roots.append(Path(tempfile.gettempdir()).resolve())
    for allowed_root in allowed_roots:
        try:
            candidate.relative_to(allowed_root)
            if candidate == allowed_root:
                raise ValueError(f"输出路径必须为具体文件而非目录根: {candidate}")
            return candidate
        except ValueError as err:
            if "必须为具体文件" in str(err):
                raise
            continue
    raise ValueError(
        f"输出路径仅允许位于 var/verify/（或系统临时目录）下，禁止写入仓库跟踪目录: {candidate}"
    )


def redact_text(text: str, secret_values: list[str] | tuple[str, ...]) -> str:
    """Redact all exact ephemeral secret values and bearer/sk- credential patterns from text."""
    result = text
    for secret in sorted({s for s in secret_values if s and len(s) >= 6}, key=len, reverse=True):
        if secret in result:
            result = result.replace(secret, "[REDACTED]")
    result = SECRET_PATTERN_RE.sub("[REDACTED]", result)
    return result


def redact_secrets(payload: Any, secret_values: list[str] | tuple[str, ...]) -> Any:
    """Recursively redact sensitive keys and exact ephemeral secrets from JSON-serializable data."""
    if isinstance(payload, dict):
        sanitized: dict[str, Any] = {}
        for key, value in payload.items():
            key_lower = str(key).lower()
            if any(token in key_lower for token in SENSITIVE_KEY_TOKENS):
                sanitized[key] = "[REDACTED]"
            else:
                sanitized[key] = redact_secrets(value, secret_values)
        return sanitized
    if isinstance(payload, list):
        return [redact_secrets(item, secret_values) for item in payload]
    if isinstance(payload, tuple):
        return [redact_secrets(item, secret_values) for item in payload]
    if isinstance(payload, str):
        return redact_text(payload, secret_values)
    return payload


def assert_no_secrets_leaked(serialized: str, secret_values: list[str] | tuple[str, ...]) -> None:
    """Fail-closed guard verifying no ephemeral secret or secret token pattern appears anywhere in serialized output."""
    for secret in secret_values:
        if secret and len(secret) >= 6 and secret in serialized:
            raise AssertionError("安全门禁阻断：检测到临时凭据或密钥即将写入报告，已中止落盘")
    if SECRET_PATTERN_RE.search(serialized):
        raise AssertionError("安全门禁阻断：检测到敏感凭据模式即将写入报告，已中止落盘")


# ---------------------------------------------------------------------------
# Protocol Parsers & Validators (W3C traceparent, SSE, Prometheus 0.0.4)
# ---------------------------------------------------------------------------


def parse_traceparent(header_value: str | None) -> tuple[str, str, str] | None:
    """Validate W3C traceparent header strictly."""
    if not header_value or len(header_value) > 128:
        return None
    for ch in header_value:
        code = ord(ch)
        if (code < 0x20 and ch != "\t") or code == 0x7F:
            return None
    trimmed = header_value.strip(" \t")
    if len(trimmed) != 55:
        return None
    match = W3C_TRACEPARENT_RE.fullmatch(trimmed)
    if not match:
        return None
    trace_id, span_id, flags = match.group(1), match.group(2), match.group(3)
    if trace_id == ZERO_TRACE_ID or span_id == ZERO_SPAN_ID:
        return None
    return trace_id, span_id, flags


def mint_traceparent(incoming: str | None = None) -> tuple[str, str, str]:
    """Generate a valid W3C traceparent (preserving trace_id if incoming is valid)."""
    parsed = parse_traceparent(incoming)
    if parsed is not None:
        trace_id, _, flags = parsed
    else:
        trace_id = secrets.token_hex(16)
        while trace_id == ZERO_TRACE_ID:
            trace_id = secrets.token_hex(16)
        flags = "01"
    span_id = secrets.token_hex(8)
    while span_id == ZERO_SPAN_ID:
        span_id = secrets.token_hex(8)
    return trace_id, span_id, f"00-{trace_id}-{span_id}-{flags}"


def parse_sse_frames(raw_bytes: bytes) -> list[dict[str, Any]]:
    """Parse UTF-8 Server-Sent Events frames per WHATWG SSE framing rules."""
    text = raw_bytes.decode("utf-8")
    frames: list[dict[str, Any]] = []
    current_event: str | None = None
    data_lines: list[str] = []

    def flush() -> None:
        nonlocal current_event, data_lines
        if current_event is not None or data_lines:
            joined = "\n".join(data_lines)
            parsed: Any = joined
            if joined:
                try:
                    parsed = json.loads(joined)
                except json.JSONDecodeError:
                    parsed = joined
            frames.append({"event": current_event or "message", "data": parsed})
        current_event = None
        data_lines = []

    for line in SSE_LINE_SPLIT_RE.split(text):
        if line == "":
            flush()
            continue
        if line.startswith(":"):
            continue
        if line.startswith("event:"):
            val = line[len("event:") :]
            current_event = val[1:] if val.startswith(" ") else val
        elif line.startswith("data:"):
            val = line[len("data:") :]
            data_lines.append(val[1:] if val.startswith(" ") else val)
    flush()
    return frames


def validate_prometheus_text(text: str) -> dict[str, Any]:
    """Validate Prometheus 0.0.4 text exposition format with zero raw CR bytes."""
    if "\r" in text:
        raise AssertionError("Prometheus 0.0.4 文本不允许包含 raw CR (\\r) 字符")
    metric_types: dict[str, str] = {}
    metric_helps: dict[str, str] = {}
    sample_count = 0
    for raw_line in text.split("\n"):
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("# HELP "):
            parts = line[len("# HELP ") :].split(" ", 1)
            if len(parts) == 2:
                metric_helps[parts[0]] = parts[1]
            continue
        if line.startswith("# TYPE "):
            parts = line[len("# TYPE ") :].split(" ", 1)
            if len(parts) != 2 or parts[1] not in {"counter", "gauge", "histogram", "summary", "untyped"}:
                raise AssertionError(f"非法 Prometheus # TYPE 声明: {line}")
            metric_types[parts[0]] = parts[1]
            continue
        if line.startswith("#"):
            continue
        if not PROM_SAMPLE_RE.fullmatch(line):
            raise AssertionError(f"无法解析 Prometheus 指标行: {line}")
        sample_count += 1
    if sample_count <= 0:
        raise AssertionError("Prometheus 指标输出为空，未发现有效指标样本")
    return {
        "metricTypes": len(metric_types),
        "metricHelps": len(metric_helps),
        "sampleCount": sample_count,
    }


# ---------------------------------------------------------------------------
# SQL Migration Discovery & Schema Consistency
# ---------------------------------------------------------------------------


def discover_sql_migrations(repo_root: Path = ROOT) -> list[dict[str, str]]:
    """Discover ordered V*.sql migrations and compute deterministic UTF-8 SHA-256 digests."""
    migrations_dir = repo_root / "docs" / "database" / "migrations"
    entries: list[dict[str, str]] = []
    for path in sorted(migrations_dir.glob("V*.sql")):
        version = path.name.split("__", 1)[0]
        sha256 = hashlib.sha256(path.read_text(encoding="utf-8").encode("utf-8")).hexdigest()
        entries.append({"version": version, "file": path.name, "sha256": sha256})
    if not entries:
        raise ValueError(f"未在 {migrations_dir} 找到版本化 SQL 迁移文件")
    versions = [item["version"] for item in entries]
    if len(set(versions)) != len(versions):
        raise ValueError("迁移目录存在重复版本号")
    return entries


def verify_migration_manifest_consistency(repo_root: Path = ROOT) -> dict[str, Any]:
    """Verify docs/database/migrations matches database-manifest.json and schema.sql exists."""
    discovered = discover_sql_migrations(repo_root)
    manifest_path = repo_root / "campus-shopping-app" / "src" / "main" / "resources" / "database-manifest.json"
    schema_path = repo_root / "campus-shopping-app" / "src" / "main" / "resources" / "schema.sql"
    data_path = repo_root / "campus-shopping-app" / "src" / "main" / "resources" / "data.sql"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"缺少 database-manifest.json: {manifest_path}")
    if not schema_path.is_file():
        raise FileNotFoundError(f"缺少 schema.sql: {schema_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    expected = manifest.get("migrations", [])
    if discovered != expected:
        raise AssertionError(
            f"迁移文件与 database-manifest.json 不一致 (discovered={len(discovered)}, manifest={len(expected)})"
        )
    schema_text = schema_path.read_text(encoding="utf-8")
    for entry in discovered:
        if entry["version"] not in schema_text or entry["sha256"] not in schema_text:
            raise AssertionError(f"schema.sql 缺少迁移登记条目: {entry['version']}")
    return {
        "migrationCount": len(discovered),
        "schemaFingerprint": manifest.get("schemaFingerprint"),
        "schemaSqlPresent": True,
        "dataSqlPresent": data_path.is_file(),
    }


# ---------------------------------------------------------------------------
# Binary Auto-Detection, Command Assembly & Process Lifecycle Management
# ---------------------------------------------------------------------------


def detect_mysql_bin(explicit: Path | str | None = None) -> Path:
    """Resolve MySQL bin directory containing mysqld and (on Windows) mysql client."""
    exe = "mysqld.exe" if os.name == "nt" else "mysqld"
    cli_exe = "mysql.exe" if os.name == "nt" else "mysql"
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_bin = os.getenv("MYSQL_BIN", "").strip()
    if env_bin:
        candidates.append(Path(env_bin))
    found_in_path = shutil.which("mysqld")
    if found_in_path:
        candidates.append(Path(found_in_path).resolve().parent)
    if os.name == "nt":
        candidates.extend(
            [
                Path(r"D:\develop\mysql-8.0.31-winx64\bin"),
                Path(r"C:\Program Files\MySQL\MySQL Server 8.0\bin"),
            ]
        )
    else:
        candidates.extend([Path("/usr/sbin"), Path("/usr/bin"), Path("/usr/local/mysql/bin")])
    for directory in candidates:
        resolved = directory.resolve()
        if (resolved / exe).is_file() and ((resolved / cli_exe).is_file() or shutil.which(cli_exe)):
            return resolved
    raise FileNotFoundError(f"未检测到 {exe} 与 {cli_exe}，请通过 --mysql-bin 显式指定 MySQL bin 目录")


def detect_jar_path(explicit: Path | str | None = None, repo_root: Path = ROOT) -> Path:
    """Resolve packaged campus-shopping-app.jar."""
    candidates: list[Path] = []
    if explicit:
        raw = Path(explicit)
        candidates.append(raw if raw.is_absolute() else (repo_root / raw))
    candidates.extend(
        [
            repo_root / "var" / "engineering" / "verified-build" / "campus-shopping-app.jar",
            repo_root / "campus-shopping-app" / "target" / "campus-shopping-app.jar",
        ]
    )
    for path in candidates:
        resolved = path.resolve()
        if resolved.is_file():
            return resolved
    raise FileNotFoundError(
        "未找到已打包的 campus-shopping-app.jar，请先执行打包或通过 --jar 显式指定路径"
    )


def detect_ai_python(explicit: Path | str | None = None, repo_root: Path = ROOT) -> Path:
    """Resolve locked AI service Python interpreter (or fall back to current sys.executable)."""
    candidates: list[Path] = []
    if explicit:
        raw = Path(explicit)
        candidates.append(raw if raw.is_absolute() else (repo_root / raw))
    if os.name == "nt":
        candidates.append(repo_root / "ai-service" / ".venv" / "Scripts" / "python.exe")
    else:
        candidates.append(repo_root / "ai-service" / ".venv" / "bin" / "python")
    candidates.append(Path(sys.executable))
    for path in candidates:
        resolved = path.resolve()
        if resolved.is_file():
            return resolved
    raise FileNotFoundError("未找到可用的 AI Python 解释器，请通过 --ai-python 指定")


def build_process_specs(
    *,
    mysql_bin: Path,
    jar_path: Path,
    ai_python: Path,
    workspace: Path,
    mysql_port: int,
    ai_port: int,
    java_port: int,
    mysql_password: str,
    ai_service_key: str,
    admin_username: str,
    admin_password: str,
    repo_root: Path = ROOT,
    base_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Build deterministic, completely isolated command lines and environments for all 3 processes."""
    for label, port in (("mysql", mysql_port), ("ai", ai_port), ("java", java_port)):
        if port in FORBIDDEN_FIXED_PORTS or port <= 0:
            raise ValueError(f"禁止使用固定或非法端口: {label}={port}")
    if len({mysql_port, ai_port, java_port}) != 3:
        raise ValueError("MySQL、FastAPI 与 Java 端口必须互不相同")

    mysqld_exe = mysql_bin / ("mysqld.exe" if os.name == "nt" else "mysqld")
    cli_name = "mysql.exe" if os.name == "nt" else "mysql"
    mysql_cli_exe = mysql_bin / cli_name
    if os.name != "nt" and not mysql_cli_exe.is_file():
        which_cli = shutil.which(cli_name)
        if which_cli:
            mysql_cli_exe = Path(which_cli)
    mysql_data_dir = workspace / "mysql-data"
    mysql_err_log = workspace / "mysql.log"
    ai_data_dir = workspace / "ai-data"
    uploads_dir = workspace / "uploads"

    mysql_base_args = [
        str(mysqld_exe),
        "--no-defaults",
        f"--basedir={mysql_bin.parent}",
        f"--datadir={mysql_data_dir}",
    ]
    mysql_init_cmd = mysql_base_args + [
        "--initialize-insecure",
        f"--log-error={mysql_err_log}",
    ]
    mysql_start_cmd = mysql_base_args + [
        f"--port={mysql_port}",
        "--bind-address=127.0.0.1",
        "--mysqlx=OFF",
        "--skip-log-bin",
        f"--log-error={mysql_err_log}",
    ]

    clean_env = dict(os.environ if base_env is None else base_env)
    for key in HOST_ENV_KEYS_TO_STRIP:
        clean_env.pop(key, None)
    for key in EXTERNAL_AI_AND_REDIS_ENV_KEYS:
        clean_env[key] = ""
    clean_env["NO_PROXY"] = "127.0.0.1,localhost"
    clean_env["no_proxy"] = "127.0.0.1,localhost"

    ai_env = clean_env.copy()
    ai_env.update(
        {
            "AI_SERVICE_KEY": ai_service_key,
            "AI_DB_PATH": str(ai_data_dir / "knowledge.sqlite3"),
            "AI_MAX_CONCURRENT_REQUESTS": "8",
            "PYTHONUTF8": "1",
        }
    )
    ai_cmd = [
        str(ai_python),
        "-X",
        "utf8",
        "-m",
        "uvicorn",
        "app.main:create_app",
        "--factory",
        "--host",
        "127.0.0.1",
        "--port",
        str(ai_port),
    ]

    jdbc_url = (
        f"jdbc:mysql://127.0.0.1:{mysql_port}/{LIVE_DB_NAME}"
        "?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC&characterEncoding=utf8"
    )
    java_env = clean_env.copy()
    java_env.update(
        {
            "PORT": str(java_port),
            "DB_URL": jdbc_url,
            "DB_USERNAME": "root",
            "DB_PASSWORD": mysql_password,
            "DB_INIT_MODE": "never",
            "REDIS_ENABLED": "false",
            "AI_SERVICE_URL": f"http://127.0.0.1:{ai_port}",
            "AI_SERVICE_KEY": ai_service_key,
            "AI_PRODUCT_VECTOR_SYNC_ENABLED": "false",
            "AI_AGENT_RUNTIME_ENABLED": "false",
            "AI_AGENT_CONSUMER_READONLY_ENABLED": "false",
            "IMAGE_PROVIDER": "LOCAL",
            "BOOTSTRAP_ADMIN": "true",
            "ADMIN_USERNAME": admin_username,
            "ADMIN_PASSWORD": admin_password,
            "SESSION_COOKIE_SECURE": "false",
            "UPLOAD_DIR": str(uploads_dir),
            "CAMPUS_JOBS_ENABLED": "false",
            "CAMPUS_SECURITY_RATE_LIMIT_ENABLED": "false",
        }
    )
    java_exe = shutil.which("java") or "java"
    java_cmd = [
        java_exe,
        "-Dfile.encoding=UTF-8",
        "-jar",
        str(jar_path),
        "--spring.profiles.active=dev",
        f"--server.port={java_port}",
        "--spring.sql.init.mode=never",
        "--campus.database.validate-schema=true",
        "--campus.jobs.enabled=false",
        "--campus.security.rate-limit-enabled=false",
    ]

    return {
        "mysql": {
            "initCmd": mysql_init_cmd,
            "startCmd": mysql_start_cmd,
            "cliExe": str(mysql_cli_exe),
            "dataDir": str(mysql_data_dir),
            "logFile": str(mysql_err_log),
            "port": mysql_port,
        },
        "ai": {
            "cmd": ai_cmd,
            "cwd": str(repo_root / "ai-service"),
            "env": ai_env,
            "dataDir": str(ai_data_dir),
            "healthUrl": f"http://127.0.0.1:{ai_port}/health",
            "port": ai_port,
        },
        "java": {
            "cmd": java_cmd,
            "cwd": str(repo_root),
            "env": java_env,
            "uploadsDir": str(uploads_dir),
            "healthUrl": f"http://127.0.0.1:{java_port}/api/v1/categories",
            "baseUrl": f"http://127.0.0.1:{java_port}",
            "port": java_port,
        },
    }


def terminate_process_tree(process: subprocess.Popen[Any] | None, *, wait_timeout: float = 12.0) -> None:
    """Guarantee entire process tree termination on Windows (including venv launcher children) and POSIX."""
    if process is None:
        return
    if process.poll() is not None:
        return
    if os.name == "nt":
        # Windows 上 venv/Scripts/python.exe 会拉起底层 python.exe 子进程，仅调用 terminate() 会孤立子进程。
        # 先使用 taskkill /T /F 整树终止，再回退 terminate()/kill() 并等待句柄完全释放。
        try:
            subprocess.run(
                ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=SUBPROCESS_FLAGS,
                timeout=10,
                check=False,
            )
        except Exception:
            pass
        try:
            process.wait(timeout=wait_timeout)
            return
        except subprocess.TimeoutExpired:
            pass
        try:
            process.kill()
        except OSError:
            pass
        try:
            process.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
        return
    try:
        process.terminate()
    except OSError:
        return
    try:
        process.wait(timeout=wait_timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        process.kill()
    except OSError:
        pass
    try:
        process.wait(timeout=5.0)
    except subprocess.TimeoutExpired:
        pass


def remove_temp_workspace(workspace: Path, *, temp_parent: Path, prefix: str = "campus-live-fullstack-") -> None:
    """Safely remove only our dedicated temp workspace with Windows file-handle retry."""
    resolved_ws = workspace.resolve()
    resolved_parent = temp_parent.resolve()
    if resolved_ws.parent != resolved_parent or not resolved_ws.name.startswith(prefix):
        raise ValueError(f"拒绝清理非本脚本专属临时目录: {resolved_ws}")
    if not resolved_ws.exists():
        return
    last_error: Exception | None = None
    for attempt in range(8):
        try:
            shutil.rmtree(resolved_ws)
            return
        except OSError as exc:
            last_error = exc
            time.sleep(0.35 * (attempt + 1))
    if last_error is not None and resolved_ws.exists():
        raise last_error


def _run_mysql_cli(
    mysql_cli_exe: Path,
    *,
    port: int,
    password: str,
    sql_input: str,
    database: str | None = None,
    timeout: float = 60.0,
    extra_secrets: list[str] | tuple[str, ...] = (),
) -> str:
    """Execute SQL via official mysql CLI with --no-defaults and password strictly in MYSQL_PWD env (never argv)."""
    cmd = [
        str(mysql_cli_exe),
        "--no-defaults",
        "--protocol=TCP",
        "--host=127.0.0.1",
        f"--port={port}",
        "--user=root",
        "--default-character-set=utf8mb4",
        "--get-server-public-key",
        "--batch",
        "--raw",
        "--skip-column-names",
    ]
    if database:
        cmd.append(database)
    env = os.environ.copy()
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(key, None)
    if password:
        env["MYSQL_PWD"] = password
    else:
        env.pop("MYSQL_PWD", None)
    completed = subprocess.run(
        cmd,
        input=sql_input.encode("utf-8"),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        creationflags=SUBPROCESS_FLAGS,
        timeout=timeout,
        check=False,
    )
    if completed.returncode != 0:
        secrets_to_hide = [s for s in (password, *extra_secrets) if s]
        stderr_text = redact_text(completed.stderr.decode("utf-8", errors="replace").strip(), secrets_to_hide)
        raise RuntimeError(f"MySQL CLI 执行失败 (rc={completed.returncode}): {stderr_text[-800:]}")
    return completed.stdout.decode("utf-8", errors="replace")


def wait_for_mysql_ready(
    process: subprocess.Popen[Any],
    mysql_cli_exe: Path,
    *,
    port: int,
    log_file: Path,
    timeout: float = 90.0,
) -> None:
    """Poll ephemeral mysqld until SELECT 1 succeeds."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            tail = log_file.read_text("utf-8", errors="replace")[-1800:] if log_file.is_file() else ""
            raise RuntimeError(f"临时 MySQL 提前退出 (rc={process.returncode}): {tail}")
        try:
            out = _run_mysql_cli(mysql_cli_exe, port=port, password="", sql_input="SELECT 1;\n", timeout=3.0)
            if out.strip() == "1":
                return
        except Exception:
            time.sleep(0.5)
    raise TimeoutError(f"临时 MySQL 在 {timeout}s 内未就绪 (port={port})")


def wait_for_http_200(
    process: subprocess.Popen[Any],
    url: str,
    *,
    label: str,
    log_file: Path | None = None,
    timeout: float = 120.0,
) -> None:
    """Poll loopback HTTP health endpoint until status 200."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            tail = ""
            if log_file and log_file.is_file():
                tail = log_file.read_text("utf-8", errors="replace")[-1800:]
            raise RuntimeError(f"服务 {label} 提前退出 (rc={process.returncode}): {tail}")
        try:
            with opener.open(url, timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError, OSError):
            time.sleep(0.5)
    raise TimeoutError(f"服务 {label} 在 {timeout}s 内未响应 HTTP 200 ({url})")


def wait_for_bootstrap_admin(
    mysql_cli_exe: Path,
    *,
    port: int,
    mysql_password: str,
    java_process: subprocess.Popen[Any] | None = None,
    java_log_file: Path | None = None,
    timeout: float = 20.0,
) -> None:
    """Wait until Spring Boot AdminBootstrap ApplicationRunner commits iam_platform_role."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if java_process is not None and java_process.poll() is not None:
            tail = ""
            if java_log_file and java_log_file.is_file():
                tail = java_log_file.read_text("utf-8", errors="replace")[-1800:]
            raise RuntimeError(f"Spring Boot JVM 在 AdminBootstrap 完成前退出 (rc={java_process.returncode}): {tail}")
        try:
            out = _run_mysql_cli(
                mysql_cli_exe,
                port=port,
                password=mysql_password,
                database=LIVE_DB_NAME,
                sql_input="SELECT COUNT(*) FROM iam_platform_role;\n",
                timeout=5.0,
            ).strip()
            if out.isdigit() and int(out) >= 1:
                return
        except Exception:
            pass
        time.sleep(0.25)
    raise TimeoutError(f"AdminBootstrap 在 {timeout}s 内未完成管理员角色落库")


def initialize_isolated_mysql_schema(
    mysql_cli_exe: Path,
    *,
    port: int,
    mysql_password: str,
    repo_root: Path = ROOT,
) -> dict[str, Any]:
    """Lock down ephemeral root password, create campus_live_verify, apply official schema/data, verify history."""
    escaped_pwd = mysql_password.replace("\\", "\\\\").replace("'", "\\'")
    _run_mysql_cli(
        mysql_cli_exe,
        port=port,
        password="",
        sql_input=(
            f"ALTER USER 'root'@'localhost' IDENTIFIED BY '{escaped_pwd}';\n"
            f"CREATE DATABASE IF NOT EXISTS `{LIVE_DB_NAME}` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;\n"
        ),
        timeout=30.0,
        extra_secrets=(mysql_password,),
    )
    schema_sql = (repo_root / "campus-shopping-app" / "src" / "main" / "resources" / "schema.sql").read_text("utf-8")
    _run_mysql_cli(
        mysql_cli_exe,
        port=port,
        password=mysql_password,
        database=LIVE_DB_NAME,
        sql_input=schema_sql + "\n",
        timeout=60.0,
    )
    data_path = repo_root / "campus-shopping-app" / "src" / "main" / "resources" / "data.sql"
    if data_path.is_file():
        _run_mysql_cli(
            mysql_cli_exe,
            port=port,
            password=mysql_password,
            database=LIVE_DB_NAME,
            sql_input=data_path.read_text("utf-8") + "\n",
            timeout=30.0,
        )
    expected = discover_sql_migrations(repo_root)
    rows_raw = _run_mysql_cli(
        mysql_cli_exe,
        port=port,
        password=mysql_password,
        database=LIVE_DB_NAME,
        sql_input="SELECT version, checksum FROM sys_schema_migration ORDER BY version;\n",
        timeout=15.0,
    )
    actual_map: dict[str, str] = {}
    for line in rows_raw.splitlines():
        parts = line.strip().split("\t")
        if len(parts) == 2:
            actual_map[parts[0]] = parts[1]
    expected_map = {item["version"]: item["sha256"] for item in expected}
    if actual_map != expected_map:
        raise AssertionError(
            f"隔离库迁移校验和不匹配: actual={len(actual_map)} expected={len(expected_map)}"
        )
    version_out = _run_mysql_cli(
        mysql_cli_exe,
        port=port,
        password=mysql_password,
        database=LIVE_DB_NAME,
        sql_input="SELECT VERSION();\n",
        timeout=10.0,
    ).strip()
    return {
        "database": LIVE_DB_NAME,
        "mysqlVersion": version_out,
        "migrationsApplied": len(actual_map),
        "checksumVerified": True,
    }


# ---------------------------------------------------------------------------
# Pure-Stdlib HTTP/Cookie/CSRF/SSE Client
# ---------------------------------------------------------------------------


class LiveHttpClient:
    """Stdlib-only HTTP client with isolated CookieJar, CSRF management, and loopback proxy bypass."""

    def __init__(self, base_url: str, timeout: float = 45.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPCookieProcessor(self.jar),
        )
        self.csrf_header: str | None = None
        self.csrf_token: str | None = None

    def cookie_value(self, name: str) -> str | None:
        for cookie in self.jar:
            if cookie.name == name:
                return cookie.value
        return None

    def request_raw(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        include_csrf: bool = False,
        idempotency_key: str | None = None,
        traceparent: str | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        req_headers: dict[str, str] = {"Accept": "application/json"}
        if headers:
            req_headers.update(headers)
        if include_csrf:
            if not self.csrf_header or not self.csrf_token:
                self.fetch_csrf()
            assert self.csrf_header and self.csrf_token
            req_headers[self.csrf_header] = self.csrf_token
        if idempotency_key:
            req_headers["Idempotency-Key"] = idempotency_key
        if traceparent:
            req_headers["traceparent"] = traceparent
        payload: bytes | None = None
        if body is not None:
            req_headers.setdefault("Content-Type", "application/json")
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.base_url + path,
            data=payload,
            headers=req_headers,
            method=method,
        )
        try:
            resp = self.opener.open(req, timeout=self.timeout)
        except urllib.error.HTTPError as err:
            resp = err
        with resp:
            status = int(resp.status)
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            raw = resp.read()
        return status, resp_headers, raw

    def fetch_csrf(self) -> dict[str, Any]:
        status, _, raw = self.request_raw("GET", "/api/v1/auth/csrf")
        if status != 200:
            raise AssertionError(f"GET /api/v1/auth/csrf failed with HTTP {status}")
        payload = json.loads(raw.decode("utf-8"))
        if payload.get("code") != "0000" or not isinstance(payload.get("data"), dict):
            raise AssertionError(f"GET /api/v1/auth/csrf unexpected payload: code={payload.get('code')}")
        data = payload["data"]
        self.csrf_header = str(data["headerName"])
        self.csrf_token = str(data["token"])
        return data

    def request_json(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        include_csrf: bool | None = None,
        idempotency_key: str | None = None,
        traceparent: str | None = None,
        expected_status: int = 200,
        expected_code: str | None = "0000",
    ) -> tuple[dict[str, Any], dict[str, str]]:
        use_csrf = (method.upper() != "GET") if include_csrf is None else include_csrf
        status, resp_headers, raw = self.request_raw(
            method,
            path,
            body=body,
            headers=headers,
            include_csrf=use_csrf,
            idempotency_key=idempotency_key,
            traceparent=traceparent,
        )
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as err:
            snippet = raw.decode("utf-8", errors="replace")[:240]
            raise AssertionError(
                f"{method} {path} expected JSON (HTTP {expected_status}), got HTTP {status}: {snippet!r}"
            ) from err
        if status != expected_status:
            raise AssertionError(
                f"{method} {path} expected HTTP {expected_status}, got {status} (code={parsed.get('code')})"
            )
        if expected_code is not None and parsed.get("code") != expected_code:
            raise AssertionError(
                f"{method} {path} expected code={expected_code}, got code={parsed.get('code')} info={parsed.get('info')}"
            )
        return parsed, resp_headers

    def login(self, username: str, password: str) -> dict[str, Any]:
        self.fetch_csrf()
        before_session = self.cookie_value("JSESSIONID")
        parsed, _ = self.request_json(
            "POST",
            "/api/v1/auth/login",
            body={"username": username, "password": password},
            include_csrf=True,
        )
        after_session = self.cookie_value("JSESSIONID")
        if not after_session:
            raise AssertionError("登录后未签发 JSESSIONID 会话 Cookie")
        if before_session and before_session == after_session:
            raise AssertionError("登录后未轮换 JSESSIONID 会话标识")
        self.fetch_csrf()
        return parsed["data"]

    def register_and_login(self, username: str, password: str, display_name: str) -> dict[str, Any]:
        self.fetch_csrf()
        registered, _ = self.request_json(
            "POST",
            "/api/v1/auth/register",
            body={"username": username, "password": password, "displayName": display_name},
            include_csrf=True,
        )
        logged_in = self.login(username, password)
        if registered["data"]["userId"] != logged_in["userId"]:
            raise AssertionError("注册返回 userId 与登录返回 userId 不一致")
        return logged_in

    def post_sse(
        self,
        path: str,
        body: dict[str, Any],
        *,
        traceparent: str | None = None,
    ) -> tuple[int, dict[str, str], bytes, list[dict[str, Any]]]:
        status, headers, raw = self.request_raw(
            "POST",
            path,
            body=body,
            headers={"Accept": "text/event-stream"},
            include_csrf=True,
            traceparent=traceparent,
        )
        frames = parse_sse_frames(raw) if status == 200 and "text/event-stream" in headers.get("content-type", "").lower() else []
        return status, headers, raw, frames


# ---------------------------------------------------------------------------
# End-to-End Business, AI SSE, Observability, Perf & Browser Orchestration
# ---------------------------------------------------------------------------


def _contains_field(items: Any, field: str, expected: Any) -> bool:
    if not isinstance(items, list):
        return False
    return any(isinstance(item, dict) and item.get(field) == expected for item in items)


def run_perf_benchmark_subprocess(
    base_url: str,
    *,
    mode: str,
    perf_output: Path | None = None,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """Invoke scripts/benchmark-wave3-perf.py --live --base-url <url> and parse its JSON report."""
    requests_count = 30 if mode == "self-test" else 90
    concurrency = 4 if mode == "self-test" else 8
    cmd = [
        sys.executable,
        "-X",
        "utf8",
        "-B",
        str(ROOT / "scripts" / "benchmark-wave3-perf.py"),
        "--live",
        "--base-url",
        base_url,
        "--concurrency",
        str(concurrency),
        "--requests",
        str(requests_count),
        "--timeout",
        "10",
    ]
    if perf_output is not None:
        cmd.extend(["--output", str(perf_output)])
    perf_env = os.environ.copy()
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        perf_env.pop(key, None)
    perf_env["NO_PROXY"] = "127.0.0.1,localhost"
    perf_env["no_proxy"] = "127.0.0.1,localhost"
    perf_env["PYTHONUTF8"] = "1"
    completed = subprocess.run(
        cmd,
        cwd=ROOT,
        env=perf_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=SUBPROCESS_FLAGS,
        timeout=timeout,
        check=False,
    )
    stdout_text = completed.stdout.decode("utf-8", errors="replace").strip()
    stderr_text = completed.stderr.decode("utf-8", errors="replace").strip()
    if not stdout_text:
        raise AssertionError(
            f"benchmark-wave3-perf.py 未返回 JSON (rc={completed.returncode}): {stderr_text[-400:]}"
        )
    perf_report = json.loads(stdout_text)
    if completed.returncode != 0 or perf_report.get("status") != "PASS":
        raise AssertionError(
            f"性能 SLO 未通过 (rc={completed.returncode}): violations={perf_report.get('slo', {}).get('violations')}"
        )
    return {
        "status": perf_report["status"],
        "elapsedSec": perf_report.get("elapsedSec"),
        "httpJson": perf_report.get("metrics", {}).get("httpJson"),
        "concurrentContention": perf_report.get("metrics", {}).get("concurrentContention"),
        "slo": perf_report.get("slo"),
    }


def format_short_order_id(order_id: str | None) -> str:
    """Mirror OrderDetailCard.vue shortOrderId(raw) formatting for exact DOM assertion."""
    raw = (order_id or "").strip()
    if not raw:
        return ""
    return raw[:8].upper() if len(raw) > 12 else raw


def classify_browser_console_message(
    *,
    msg_type: str,
    text: str,
    url: str,
    logged_in: bool,
) -> tuple[str, str | None]:
    """Classify Playwright console messages; allow only pre-login anonymous /api/v1/auth/me 401 probe."""
    if msg_type != "error":
        return ("ignore", None)
    normalized_url = str(url or "")
    normalized_text = str(text or "")
    # 匿名首屏探测 /api/v1/auth/me 返回预期 401 时 Chromium 会记一条资源日志，登录前允许该单一路经，其余一律拦截。
    if (not logged_in) and normalized_url.endswith("/api/v1/auth/me") and "401" in normalized_text:
        return ("expected_anon_auth_401", None)
    detail = f"{normalized_text} ({normalized_url})" if normalized_url else normalized_text
    return ("error", detail)


def format_browser_server_error(status: int, method: str, url: str) -> str | None:
    """Flag any HTTP 5xx browser network response as a fatal server error."""
    code = int(status)
    if code >= 500:
        return f"HTTP {code} {method} {url}"
    return None


def build_browser_orders_expectations(
    *,
    expected_product_title: str,
    expected_order_id: str | None = None,
) -> dict[str, Any]:
    """Canonical DOM selectors and expected labels aligned with Orders.vue, OrderDetailCard.vue, and OrderTimelineDrawer.vue."""
    raw_order_id = (expected_order_id or "").strip()
    short_no = format_short_order_id(raw_order_id)
    encoded_order_id = urllib.parse.quote(raw_order_id, safe="-_.!~*'()") if raw_order_id else ""
    return {
        "listRoute": "/#/orders",
        "detailRouteSuffix": f"#/orders/{encoded_order_id}" if encoded_order_id else "",
        "tabsSelector": ".order-tabs.tmall-order-tabs",
        "activeTabSelector": ".order-tabs.tmall-order-tabs button.active",
        "expectedDefaultTabText": "全部",
        "gridSelector": ".orders-grid",
        "cardSelector": ".orders-grid .consumer-order-card",
        "statusSelector": ".order-card-head b",
        "shortNoSelector": ".order-short-no",
        "cardActionSelector": ".order-cta-pill",
        "expectedStatusText": "已完成",
        "expectedCardActionText": "查看详情",
        "expectedProductTitle": expected_product_title,
        "expectedShortNo": f"#{short_no}" if short_no else "",
        "detailHeroSelector": "section.pickup-hero.complete",
        "detailHeroHeadingSelector": "section.pickup-hero.complete h1",
        "detailLineSelector": ".order-detail-line",
        "reviewedPillSelector": ".reviewed-done-pill",
        "expectedReviewedText": "已评价",
    }


def run_browser_smoke(
    base_url: str,
    *,
    buyer_username: str,
    buyer_password: str,
    expected_product_title: str,
    expected_order_id: str | None = None,
) -> dict[str, Any]:
    """Optional real headless Chromium smoke check via Playwright against real Vue SPA DOM selectors (zero screenshots)."""
    try:
        from playwright.sync_api import expect, sync_playwright  # type: ignore[import-not-found]
    except ImportError as exc:
        raise RuntimeError(
            "启用了 --with-browser 但当前 Python 环境未安装 playwright；请安装 playwright 或关闭 --with-browser"
        ) from exc

    console_errors: list[str] = []
    page_errors: list[str] = []
    server_errors: list[str] = []
    expected_anon_auth_401 = 0
    logged_in = False
    launch_kwargs: dict[str, Any] = {"headless": True, "args": ["--no-sandbox"]}
    chromium_path = os.getenv("CHROMIUM_PATH", "").strip() or shutil.which("chromium")
    if chromium_path:
        launch_kwargs["executable_path"] = chromium_path

    def _on_console(msg: Any) -> None:
        nonlocal expected_anon_auth_401
        loc = msg.location or {}
        kind, detail = classify_browser_console_message(
            msg_type=str(msg.type or ""),
            text=str(msg.text or ""),
            url=str(loc.get("url") or ""),
            logged_in=logged_in,
        )
        if kind == "expected_anon_auth_401":
            expected_anon_auth_401 += 1
        elif kind == "error" and detail:
            console_errors.append(detail)

    def _on_response(resp: Any) -> None:
        err = format_browser_server_error(resp.status, resp.request.method, resp.url)
        if err:
            server_errors.append(err)

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch_kwargs)
            try:
                context = browser.new_context(viewport={"width": 1280, "height": 800}, locale="zh-CN")
                page = context.new_page()
                page.on("console", _on_console)
                page.on("pageerror", lambda err: page_errors.append(str(err)))
                page.on("response", _on_response)

                # 1. 加载首页 SPA（使用 domcontentloaded + 显式 DOM 断言，避免后台长连接卡死 networkidle）
                page.goto(base_url + "/#/", wait_until="domcontentloaded", timeout=30_000)
                expect(page.locator(".consumer-shell")).to_be_visible(timeout=15_000)
                expect(page.locator(".header-login")).to_be_visible(timeout=15_000)

                # 2. 通过真实 AuthDialog 登录并验证顶栏切换为已登录态（.account-pill）
                page.locator(".header-login").click()
                dialog = page.locator("form.login-dialog")
                expect(dialog).to_be_visible(timeout=10_000)
                dialog.locator("#login-name").fill(buyer_username)
                dialog.locator("#login-password").fill(buyer_password)
                dialog.locator('button[type="submit"]').click()
                expect(dialog).to_have_count(0, timeout=15_000)
                expect(page.locator(".account-pill")).to_be_visible(timeout=15_000)
                logged_in = True

                # 3. 核验真实首页目录商品卡渲染本次新建上架商品
                product_card = page.locator(".home-product").filter(has_text=expected_product_title)
                expect(product_card.first).to_be_visible(timeout=15_000)

                # 4. 跳转 AI 导购页（/#/ai），经真实输入框发起流式问答并核验助手回答渲染且零报错
                page.goto(base_url + "/#/ai", wait_until="domcontentloaded", timeout=30_000)
                expect(page.locator(".chat-thread")).to_be_visible(timeout=15_000)
                page.get_by_label("输入问题").fill(f"预算20元以内推荐{expected_product_title}")
                with page.expect_response(
                    lambda resp: "/api/v1/ai/chat/stream" in resp.url and resp.request.method == "POST",
                    timeout=30_000,
                ) as stream_resp:
                    page.get_by_label("发送问题").click()
                if stream_resp.value.status != 200:
                    raise AssertionError(f"Chromium AI 导购 SSE 请求返回异常状态: HTTP {stream_resp.value.status}")
                expect(page.locator(".typing-bubble")).to_have_count(0, timeout=30_000)
                expect(page.locator(".inline-error")).to_have_count(0)
                assistant_bubbles = page.locator(".chat-row.is-assistant .chat-bubble:not(.chat-streaming-bubble)")
                expect(assistant_bubbles.first).to_be_visible(timeout=15_000)
                reply_text = assistant_bubbles.last.inner_text().strip()
                if not reply_text:
                    raise AssertionError("Chromium AI 导购页未渲染非空助手回答")

                # 5. 跳转买家订单页（/#/orders），核验默认“全部”页签渲染真实 MySQL 已完成订单列表，并点击卡片跳转详情页核验商品明细与已评价徽标
                orders_spec = build_browser_orders_expectations(
                    expected_product_title=expected_product_title,
                    expected_order_id=expected_order_id,
                )
                page.goto(base_url + orders_spec["listRoute"], wait_until="domcontentloaded", timeout=30_000)
                expect(page.locator(orders_spec["tabsSelector"])).to_be_visible(timeout=15_000)
                expect(page.locator(orders_spec["activeTabSelector"])).to_have_text(
                    orders_spec["expectedDefaultTabText"], timeout=15_000
                )
                expect(page.locator(orders_spec["gridSelector"])).to_be_visible(timeout=15_000)
                order_card = page.locator(orders_spec["cardSelector"]).filter(has_text=expected_product_title)
                expect(order_card.first).to_be_visible(timeout=15_000)
                expect(order_card.first.locator(orders_spec["statusSelector"])).to_have_text(
                    orders_spec["expectedStatusText"], timeout=15_000
                )
                expect(order_card.first.locator(orders_spec["cardActionSelector"])).to_have_text(
                    orders_spec["expectedCardActionText"], timeout=15_000
                )
                if orders_spec["expectedShortNo"]:
                    expect(order_card.first.locator(orders_spec["shortNoSelector"])).to_have_text(
                        orders_spec["expectedShortNo"], timeout=15_000
                    )

                order_card.first.click()
                if orders_spec["detailRouteSuffix"]:
                    expect(page).to_have_url(
                        re.compile(re.escape(orders_spec["detailRouteSuffix"]) + r"$"), timeout=15_000
                    )
                expect(page.locator(orders_spec["detailHeroSelector"])).to_be_visible(timeout=15_000)
                expect(page.locator(orders_spec["detailHeroHeadingSelector"])).to_have_text(
                    orders_spec["expectedStatusText"], timeout=15_000
                )
                expect(
                    page.locator(orders_spec["detailLineSelector"]).filter(has_text=expected_product_title).first
                ).to_be_visible(timeout=15_000)
                reviewed_pill = page.locator(orders_spec["reviewedPillSelector"])
                expect(reviewed_pill).to_be_visible(timeout=15_000)
                expect(reviewed_pill).to_contain_text(orders_spec["expectedReviewedText"], timeout=15_000)

                if console_errors or page_errors or server_errors:
                    raise AssertionError(
                        f"Chromium 检测到未捕获错误: consoleErrors={console_errors}, pageErrors={page_errors}, serverErrors={server_errors}"
                    )
                return {
                    "status": "PASS",
                    "consoleErrors": 0,
                    "pageErrors": 0,
                    "serverErrors": 0,
                    "expectedAnonAuthProbe401": expected_anon_auth_401,
                    "loginVerified": True,
                    "productRendered": True,
                    "sseCompleted": True,
                    "guideReplyLength": len(reply_text),
                    "ordersListVerified": True,
                    "orderDetailVerified": True,
                    "completedOrderShortNo": orders_spec["expectedShortNo"],
                }
            finally:
                browser.close()
    except Exception as exc:
        safe_msg = redact_text(str(exc), [buyer_password])
        raise type(exc)(safe_msg) from None


def run_e2e_flows(
    *,
    base_url: str,
    admin_username: str,
    admin_password: str,
    mode: str,
    with_perf: bool = True,
    with_browser: bool = False,
    timeout: float = 45.0,
    perf_output: Path | None = None,
    ephemeral_secrets: list[str] | None = None,
) -> dict[str, Any]:
    """Execute complete HTTP, SSE, trade lifecycle, governance, Prometheus & perf verification."""
    checks: list[dict[str, Any]] = []
    tracked_secrets = ephemeral_secrets if ephemeral_secrets is not None else []

    def record(name: str, detail: dict[str, Any] | None = None) -> None:
        entry: dict[str, Any] = {"name": name, "status": "PASS"}
        if detail:
            entry["detail"] = detail
        checks.append(entry)

    anon = LiveHttpClient(base_url, timeout=timeout)

    # 1. Bundled Vue SPA HTML & static ui.bundle.js + strict security headers
    spa_status, spa_headers, spa_raw = anon.request_raw("GET", "/", headers={"Accept": "text/html"})
    if spa_status != 200:
        raise AssertionError(f"GET / 期望 HTTP 200，实际 {spa_status}")
    spa_html = spa_raw.decode("utf-8", errors="replace")
    if '<div id="app">' not in spa_html or "ui.bundle.js" not in spa_html:
        raise AssertionError("GET / 未返回包含 #app 与 ui.bundle.js 的 Vue SPA 入口页面")
    csp_header = spa_headers.get("content-security-policy", "")
    xcto_header = spa_headers.get("x-content-type-options", "").lower()
    if not csp_header or "default-src" not in csp_header:
        raise AssertionError(f"GET / 缺少严格 Content-Security-Policy 响应头: {csp_header!r}")
    if xcto_header != "nosniff":
        raise AssertionError(f"GET / 缺少 X-Content-Type-Options: nosniff，实际={xcto_header!r}")

    bundle_status, bundle_headers, bundle_raw = anon.request_raw(
        "GET", "/ui.bundle.js", headers={"Accept": "application/javascript"}
    )
    if bundle_status != 200 or len(bundle_raw) < 16:
        raise AssertionError(f"GET /ui.bundle.js 失败: status={bundle_status}, bytes={len(bundle_raw)}")
    if bundle_headers.get("x-content-type-options", "").lower() != "nosniff":
        raise AssertionError("GET /ui.bundle.js 缺少 X-Content-Type-Options: nosniff")
    record(
        "spa_shell_and_security_headers",
        {
            "spaBytes": len(spa_raw),
            "bundleBytes": len(bundle_raw),
            "hasCsp": True,
            "xContentTypeOptions": xcto_header,
        },
    )

    # 2. Public endpoints + W3C traceparent echo
    public_checked: dict[str, int] = {}
    for route in ("/api/v1/categories", "/api/v1/products", "/api/v1/discovery/home"):
        trace_id, parent_span, outgoing_tp = mint_traceparent()
        payload, hdrs = anon.request_json("GET", route, traceparent=outgoing_tp)
        echoed = parse_traceparent(hdrs.get("traceparent"))
        if echoed is None or echoed[0] != trace_id or echoed[1] == parent_span:
            raise AssertionError(
                f"GET {route} W3C traceparent 透传失败: sent={outgoing_tp} got={hdrs.get('traceparent')!r}"
            )
        public_checked[route] = len(payload["data"]) if isinstance(payload.get("data"), (list, dict)) else 1
    record("public_endpoints_and_traceparent", {"routes": public_checked})

    # 3. Auth (Buyer + Bootstrap Admin + Merchant Owner) & Merchant Admission -> Catalog -> Replenish -> Publish
    suffix = uuid.uuid4().hex[:8]
    buyer_user = f"live_buyer_{suffix}"
    buyer_pass = secrets.token_urlsafe(20)
    owner_user = f"live_owner_{suffix}"
    owner_pass = secrets.token_urlsafe(20)
    tracked_secrets.extend([buyer_pass, owner_pass, admin_password])

    buyer = LiveHttpClient(base_url, timeout=timeout)
    buyer_info = buyer.register_and_login(buyer_user, buyer_pass, "实时验收买家")
    if not buyer.cookie_value("JSESSIONID") or not buyer.csrf_token:
        raise AssertionError("买家登录后缺少会话 Cookie 或 CSRF 令牌")

    admin = LiveHttpClient(base_url, timeout=timeout)
    admin.login(admin_username, admin_password)
    admin_ws, _ = admin.request_json("GET", "/api/v1/workspace")
    if not admin_ws["data"].get("platformAdmin"):
        raise AssertionError("引导管理员账号缺少 platformAdmin 权限")

    owner = LiveHttpClient(base_url, timeout=timeout)
    owner_info = owner.register_and_login(owner_user, owner_pass, "实时验收商户")
    record(
        "auth_session_csrf_and_admin_bootstrap",
        {
            "buyerUserId": buyer_info["userId"],
            "ownerUserId": owner_info["userId"],
            "platformAdmin": True,
        },
    )

    app_key = f"live-app-{suffix}"
    app_res, _ = owner.request_json(
        "POST",
        "/api/v1/merchant-applications",
        idempotency_key=app_key,
        body={
            "merchantName": f"青柠实测茶饮_{suffix}",
            "category": "校园茶饮",
            "contactName": "林店长",
            "contactPhone": "13800001111",
            "storeName": f"青柠自提点_{suffix}",
            "location": "图书馆南侧一层",
        },
    )
    application_id = app_res["data"]["applicationId"]
    review_res, _ = admin.request_json(
        "POST",
        f"/api/v1/admin/merchant-applications/{application_id}/review",
        body={"approved": True, "reason": "隔离全栈实时验收通过"},
    )
    if review_res["data"].get("status") != "ACTIVE":
        raise AssertionError(f"商户审核开通状态异常: {review_res['data']}")
    merchant_id = review_res["data"]["merchantId"]

    category_code = f"livecat_{suffix}"
    admin.request_json(
        "POST",
        "/api/v1/admin/categories",
        body={"code": category_code, "name": f"实测现萃_{suffix}", "active": True},
    )
    product_title = f"冰萃高山乌龙_{suffix}"
    created_prod, _ = owner.request_json(
        "POST",
        f"/api/v1/merchants/{merchant_id}/products",
        body={
            "title": product_title,
            "description": "校园现泡冷萃高山乌龙茶，低糖解腻适合自习提神",
            "categoryCode": category_code,
            "imageUrl": "",
            "skus": [
                {"specKey": "中杯三分糖", "priceCent": 1200},
                {"specKey": "大杯无糖", "priceCent": 1600},
            ],
        },
    )
    product_id = created_prod["data"]["productId"]
    sku_medium = next(s["skuId"] for s in created_prod["data"]["skus"] if s["specKey"] == "中杯三分糖")
    sku_large = next(s["skuId"] for s in created_prod["data"]["skus"] if s["specKey"] == "大杯无糖")

    owner.request_json(
        "POST",
        f"/api/v1/merchants/{merchant_id}/stocks/{sku_medium}/replenish",
        idempotency_key=f"rep-m-{suffix}",
        body={"quantity": 20},
    )
    owner.request_json(
        "POST",
        f"/api/v1/merchants/{merchant_id}/stocks/{sku_large}/replenish",
        idempotency_key=f"rep-l-{suffix}",
        body={"quantity": 15},
    )
    owner.request_json(
        "POST",
        f"/api/v1/merchants/{merchant_id}/products/{product_id}/publish",
        body={"published": True},
    )

    products_res, _ = buyer.request_json("GET", "/api/v1/products")
    if not _contains_field(products_res["data"], "productId", product_id):
        raise AssertionError(f"已上架商品 {product_id} 未出现在 GET /api/v1/products 实时目录")
    home_res, _ = buyer.request_json("GET", "/api/v1/discovery/home")
    home_data = home_res["data"]
    for required_list_key in ("hotKeywords", "hotProducts", "recommendedProducts", "recentProducts", "favoriteProductIds"):
        if not isinstance(home_data.get(required_list_key), list):
            raise AssertionError(f"GET /api/v1/discovery/home 缺少契约列表字段 {required_list_key}: keys={list(home_data.keys())}")
    visible_on_home = any(
        _contains_field(home_data.get(section), "productId", product_id)
        for section in ("recommendedProducts", "hotProducts")
    )
    if not visible_on_home:
        raise AssertionError(f"已上架商品 {product_id} 未出现在 GET /api/v1/discovery/home (recommendedProducts/hotProducts)")
    record(
        "merchant_admission_catalog_replenish_publish",
        {
            "merchantId": merchant_id,
            "categoryCode": category_code,
            "productId": product_id,
            "skuCount": 2,
        },
    )

    # 4. Real Live Java <-> FastAPI AI Guide SSE Stream
    sse_trace_id, sse_parent_span, sse_tp = mint_traceparent()
    sse_status, sse_headers, _, sse_frames = buyer.post_sse(
        "/api/v1/ai/chat/stream",
        {"question": f"预算20元以内推荐一款{product_title}，自习提神"},
        traceparent=sse_tp,
    )
    if sse_status != 200:
        raise AssertionError(f"POST /api/v1/ai/chat/stream 期望 HTTP 200，实际 {sse_status}")
    sse_ct = sse_headers.get("content-type", "").lower()
    if "text/event-stream" not in sse_ct:
        raise AssertionError(f"SSE Content-Type 必须为 text/event-stream，实际={sse_ct!r}")
    if "gzip" in sse_headers.get("content-encoding", "").lower():
        raise AssertionError("SSE 响应禁止启用 gzip 缓冲压缩")
    sse_echoed = parse_traceparent(sse_headers.get("traceparent"))
    if sse_echoed is None or sse_echoed[0] != sse_trace_id or sse_echoed[1] == sse_parent_span:
        raise AssertionError(f"SSE traceparent 透传失败: got={sse_headers.get('traceparent')!r}")

    event_names = [frame["event"] for frame in sse_frames]
    if "failed" in event_names:
        failed_frame = next(frame for frame in sse_frames if frame["event"] == "failed")
        raise AssertionError(f"AI SSE 流返回 failed 事件: {failed_frame.get('data')}")
    for required_event in ("started", "delta", "completed"):
        if required_event not in event_names:
            raise AssertionError(f"AI SSE 流缺少必需事件 {required_event}: actual={event_names}")
    started_idx = event_names.index("started")
    first_delta_idx = event_names.index("delta")
    completed_idx = event_names.index("completed")
    if not (started_idx < first_delta_idx < completed_idx):
        raise AssertionError(f"AI SSE 事件顺序非法: {event_names}")
    delta_text = "".join(
        str(frame["data"].get("data", {}).get("text", ""))
        for frame in sse_frames
        if frame["event"] == "delta" and isinstance(frame.get("data"), dict)
    )
    completed_frame = next(frame for frame in sse_frames if frame["event"] == "completed")
    completed_envelope = completed_frame["data"]
    if not isinstance(completed_envelope, dict) or completed_envelope.get("errorCode") is not None:
        raise AssertionError(f"AI SSE completed 帧异常: {completed_envelope}")
    completed_data = completed_envelope.get("data") or {}
    completed_answer = str(completed_data.get("answer") or "")
    if not delta_text.strip() or not completed_answer.strip():
        raise AssertionError("AI SSE delta 或 completed answer 为空")
    record(
        "live_ai_guide_sse_stream",
        {
            "events": event_names,
            "deltaChunks": sum(1 for e in event_names if e == "delta"),
            "answerLength": len(completed_answer),
            "answerMode": completed_data.get("mode"),
            "hasProposalPreview": "proposal_preview" in event_names,
        },
    )

    # 5. Cart -> Checkout -> Simulated Pay -> Prepare -> Ready -> 6-digit Pickup -> Quick Verify -> Review -> Insights & Governance
    buyer.request_json("POST", "/api/v1/cart", body={"skuId": sku_medium, "quantity": 2})
    cart_res, _ = buyer.request_json("GET", "/api/v1/cart")
    if not any(row.get("skuId") == sku_medium and row.get("quantity") == 2 for row in cart_res["data"]):
        raise AssertionError("加购后购物车未包含期望 SKU 与数量")

    detail_res, _ = buyer.request_json("GET", f"/api/v1/products/{product_id}")
    quote_version = int(detail_res["data"]["version"])
    order_res, _ = buyer.request_json(
        "POST",
        "/api/v1/orders",
        idempotency_key=f"chk-live-{suffix}",
        body={
            "merchantId": merchant_id,
            "buyerRemark": "全栈实时验收订单",
            "pickupSlot": "IMMEDIATE",
            "items": [
                {
                    "skuId": sku_medium,
                    "quantity": 2,
                    "expectedPriceCent": 1200,
                    "expectedVersion": quote_version,
                }
            ],
        },
    )
    order_id = order_res["data"]["orderId"]
    if order_res["data"].get("status") != "PENDING_PAYMENT" or order_res["data"].get("totalCent") != 2400:
        raise AssertionError(f"建单状态或总价异常: {order_res['data']}")

    pay_res, _ = buyer.request_json("POST", f"/api/v1/orders/{order_id}/pay?channel=WECHAT_PAY", body=None)
    if pay_res["data"].get("status") != "PAID" or (pay_res["data"].get("pickup") or {}).get("status") != "WAIT_PREP":
        raise AssertionError(f"模拟支付后状态或备货状态异常: {pay_res['data']}")

    owner.request_json("POST", f"/api/v1/merchants/{merchant_id}/orders/{order_id}/prepare", body=None)
    owner.request_json("POST", f"/api/v1/merchants/{merchant_id}/orders/{order_id}/ready", body=None)

    pickup_res, _ = buyer.request_json("POST", f"/api/v1/orders/{order_id}/pickup-token", body=None)
    pin_code = str(pickup_res["data"].get("pinCode") or "")
    qr_payload = str(pickup_res["data"].get("qrPayload") or "")
    if not PIN_CODE_RE.fullmatch(pin_code):
        raise AssertionError(f"自提短码必须为 6 位数字，实际={pin_code!r}")
    if not qr_payload.startswith(f"CS1|{order_id}|"):
        raise AssertionError(f"自提扫码载荷前缀非法，实际={qr_payload!r}")

    verify_res, _ = owner.request_json(
        "POST",
        f"/api/v1/merchants/{merchant_id}/pickups/quick-verify",
        body={"token": pin_code},
    )
    if verify_res["data"].get("status") != "COMPLETED" or (verify_res["data"].get("pickup") or {}).get("status") != "COMPLETED":
        raise AssertionError(f"快捷核销后订单或履约状态非 COMPLETED: {verify_res['data']}")

    review_submit, _ = buyer.request_json(
        "POST",
        f"/api/v1/orders/{order_id}/reviews",
        body={"rating": 5, "tags": "茶香浓郁,极速核销", "content": "6位核销码秒提，真实全栈链路流畅！"},
    )
    if not review_submit["data"] or review_submit["data"][0].get("rating") != 5:
        raise AssertionError(f"买家评价提交结果异常: {review_submit['data']}")

    insights_res, _ = owner.request_json("GET", f"/api/v1/merchants/{merchant_id}/insights?days=7")
    insights = insights_res["data"]
    if (
        insights.get("merchantId") != merchant_id
        or int(insights.get("totalOrders", 0)) < 1
        or int(insights.get("completedOrders", 0)) < 1
        or int(insights.get("completedAmountCent", 0)) < 2400
    ):
        raise AssertionError(f"商户经营洞察数据与真实成交不符: {insights}")

    gov_res, _ = admin.request_json("GET", "/api/v1/admin/governance/overview?days=7")
    gov = gov_res["data"]
    if (
        int(gov.get("totalMerchants", 0)) < 1
        or int(gov.get("activeMerchants", 0)) < 1
        or int(gov.get("publishedProducts", 0)) < 1
        or not gov.get("healthLevel")
    ):
        raise AssertionError(f"平台治理总览数据与真实运行态不符: {gov}")
    record(
        "commerce_trade_pickup_review_insights_governance",
        {
            "orderId": order_id,
            "totalCent": 2400,
            "completedOrders": insights["completedOrders"],
            "completedAmountCent": insights["completedAmountCent"],
            "governanceHealthLevel": gov["healthLevel"],
            "activeMerchants": gov["activeMerchants"],
        },
    )

    # 6. Admin Prometheus 0.0.4 Metrics Endpoint (incl. non-admin 403 fail-closed guard)
    denied_prom_status, _, _ = buyer.request_raw(
        "GET",
        "/api/v1/admin/observability/metrics",
        headers={"Accept": "text/plain"},
    )
    if denied_prom_status != 403:
        raise AssertionError(f"普通买家访问 /api/v1/admin/observability/metrics 期望 HTTP 403，实际 {denied_prom_status}")

    prom_status, prom_headers, prom_raw = admin.request_raw(
        "GET",
        "/api/v1/admin/observability/metrics",
        headers={"Accept": "text/plain"},
    )
    if prom_status != 200:
        raise AssertionError(f"GET /api/v1/admin/observability/metrics 期望 HTTP 200，实际 {prom_status}")
    prom_ct = prom_headers.get("content-type", "").lower()
    if "text/plain" not in prom_ct:
        raise AssertionError(f"Prometheus Content-Type 异常: {prom_ct!r}")
    if "no-store" not in prom_headers.get("cache-control", "").lower():
        raise AssertionError(f"Prometheus 响应缺少 Cache-Control: no-store，实际={prom_headers.get('cache-control')!r}")
    prom_summary = validate_prometheus_text(prom_raw.decode("utf-8"))
    prom_summary["nonAdminRejected403"] = True
    record("admin_prometheus_metrics_0_0_4", prom_summary)

    # 7. Optional Performance Benchmark (--with-perf)
    perf_summary: dict[str, Any] | None = None
    if with_perf:
        perf_summary = run_perf_benchmark_subprocess(base_url, mode=mode, perf_output=perf_output)
        record(
            "wave3_perf_benchmark_slo",
            {
                "status": perf_summary["status"],
                "achievedRps": perf_summary["httpJson"]["achievedRps"],
                "p50Ms": perf_summary["httpJson"]["p50Ms"],
                "p95Ms": perf_summary["httpJson"]["p95Ms"],
                "p99Ms": perf_summary["httpJson"]["p99Ms"],
            },
        )

    # 8. Optional Browser Smoke (--with-browser)
    browser_summary: dict[str, Any] | None = None
    if with_browser:
        browser_summary = run_browser_smoke(
            base_url,
            buyer_username=buyer_user,
            buyer_password=buyer_pass,
            expected_product_title=product_title,
            expected_order_id=order_id,
        )
        record("playwright_chromium_smoke", browser_summary)

    return {
        "checks": checks,
        "performance": perf_summary,
        "browser": browser_summary,
    }


# ---------------------------------------------------------------------------
# In-Process Loopback Full-Stack Stub Server (for --self-test & unit tests)
# ---------------------------------------------------------------------------


class _LoopbackFullStackState:
    """Thread-safe deterministic state simulating the 3-process live stack for --self-test."""

    def __init__(self, admin_username: str, admin_password: str) -> None:
        self.lock = threading.Lock()
        self.admin_username = admin_username
        self.admin_password = admin_password
        self.users: dict[str, dict[str, Any]] = {
            admin_username: {
                "userId": "u-admin-1",
                "username": admin_username,
                "password": admin_password,
                "displayName": "平台管理员",
                "platformAdmin": True,
            }
        }
        self.sessions: dict[str, dict[str, Any]] = {}
        self.categories: list[dict[str, Any]] = [
            {"code": "stationery", "name": "文具图书", "active": True},
            {"code": "food", "name": "食品饮料", "active": True},
        ]
        self.applications: dict[str, dict[str, Any]] = {}
        self.merchants: dict[str, dict[str, Any]] = {}
        self.products: dict[str, dict[str, Any]] = {}
        self.stocks: dict[str, dict[str, Any]] = {}
        self.carts: dict[str, dict[str, int]] = {}
        self.orders: dict[str, dict[str, Any]] = {}
        self.pickups_by_pin: dict[str, str] = {}
        self.reviews: dict[str, list[dict[str, Any]]] = {}
        self.request_count = 0


def start_loopback_stub_server(admin_username: str, admin_password: str) -> tuple[ThreadingHTTPServer, threading.Thread]:
    """Start an ephemeral 127.0.0.1:0 loopback stub emulating the full Campus Shopping contract."""
    state = _LoopbackFullStackState(admin_username, admin_password)

    class StubHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _cookie_sid(self) -> str | None:
            raw = self.headers.get("Cookie", "")
            for chunk in raw.split(";"):
                chunk = chunk.strip()
                if chunk.startswith("JSESSIONID="):
                    return chunk.split("=", 1)[1].strip()
            return None

        def _ensure_session(self) -> tuple[str, dict[str, Any], bool]:
            sid = self._cookie_sid()
            with state.lock:
                if sid and sid in state.sessions:
                    return sid, state.sessions[sid], False
                new_sid = "S" + secrets.token_hex(12)
                sess = {"user": None, "csrf": secrets.token_urlsafe(18)}
                state.sessions[new_sid] = sess
                return new_sid, sess, True

        def _send_bytes(
            self,
            status: int,
            content_type: str,
            body: bytes,
            *,
            extra_headers: dict[str, str] | None = None,
            set_sid: str | None = None,
        ) -> None:
            _, _, tp = mint_traceparent(self.headers.get("traceparent"))
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("traceparent", tp)
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'",
            )
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            if set_sid:
                self.send_header("Set-Cookie", f"JSESSIONID={set_sid}; Path=/; HttpOnly; SameSite=Lax")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, v)
            self.end_headers()
            self.wfile.write(body)

        def _send_json(
            self,
            status: int,
            code: str,
            data: Any,
            *,
            info: str = "成功",
            set_sid: str | None = None,
        ) -> None:
            raw = json.dumps({"code": code, "info": info, "data": data}, ensure_ascii=False).encode("utf-8")
            self._send_bytes(status, "application/json; charset=utf-8", raw, set_sid=set_sid)

        def _drain_body(self) -> bytes:
            length = int(self.headers.get("Content-Length", "0") or "0")
            if length > 0:
                return self.rfile.read(length)
            return b""

        def _read_json(self) -> dict[str, Any]:
            if not self._current_body:
                return {}
            return json.loads(self._current_body.decode("utf-8"))

        def _check_csrf(self, sess: dict[str, Any]) -> bool:
            token = self.headers.get("X-CSRF-TOKEN", "")
            return bool(token and secrets.compare_digest(token, sess["csrf"]))

        def _dispatch(self, method: str) -> None:
            raw_body = self._drain_body()
            self._current_body = raw_body
            with state.lock:
                state.request_count += 1
            parsed = urllib.parse.urlsplit(self.path)
            path = parsed.path

            if method == "GET" and path in ("/", "/index.html"):
                html = (
                    '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8" /></head>'
                    '<body><div id="app"></div><script src="./ui.bundle.js"></script></body></html>'
                ).encode("utf-8")
                self._send_bytes(200, "text/html; charset=utf-8", html)
                return

            if method == "GET" and path == "/ui.bundle.js":
                js = b"window.__CAMPUS_UI_BUNDLE__ = { version: 'wave5-self-test' };\n"
                self._send_bytes(200, "application/javascript; charset=utf-8", js)
                return

            sid, sess, created = self._ensure_session()
            set_sid = sid if created else None

            if method == "GET" and path == "/api/v1/auth/csrf":
                self._send_json(
                    200,
                    "0000",
                    {"headerName": "X-CSRF-TOKEN", "token": sess["csrf"]},
                    set_sid=set_sid,
                )
                return

            if method == "GET" and path == "/api/v1/categories":
                with state.lock:
                    cats = list(state.categories)
                self._send_json(200, "0000", cats, set_sid=set_sid)
                return

            if method == "GET" and path == "/api/v1/products":
                with state.lock:
                    published = [p for p in state.products.values() if p["status"] == "PUBLISHED"]
                self._send_json(200, "0000", published, set_sid=set_sid)
                return

            if method == "GET" and path == "/api/v1/discovery/home":
                with state.lock:
                    published = [p for p in state.products.values() if p["status"] == "PUBLISHED"]
                self._send_json(
                    200,
                    "0000",
                    {
                        "hotKeywords": [],
                        "hotProducts": published,
                        "recommendedProducts": published,
                        "recentProducts": [],
                        "favoriteProductIds": [],
                    },
                    set_sid=set_sid,
                )
                return

            if method == "GET" and path.startswith("/api/v1/products/") and path.count("/") == 4:
                pid = path.rsplit("/", 1)[1]
                with state.lock:
                    prod = state.products.get(pid)
                if not prod:
                    self._send_json(200, "C0001", None, info="商品不存在")
                    return
                self._send_json(200, "0000", prod, set_sid=set_sid)
                return

            if method != "GET":
                if not self._check_csrf(sess):
                    self._send_json(403, "A0005", None, info="CSRF 校验失败")
                    return

            if method == "POST" and path == "/api/v1/auth/register":
                body = self._read_json()
                username = str(body["username"])
                with state.lock:
                    if username in state.users:
                        self._send_json(200, "A0001", None, info="用户名已存在")
                        return
                    uid = "u-" + uuid.uuid4().hex[:8]
                    user = {
                        "userId": uid,
                        "username": username,
                        "password": str(body["password"]),
                        "displayName": str(body.get("displayName") or username),
                        "platformAdmin": False,
                    }
                    state.users[username] = user
                self._send_json(
                    200,
                    "0000",
                    {"userId": user["userId"]},
                    set_sid=set_sid,
                )
                return

            if method == "POST" and path == "/api/v1/auth/login":
                body = self._read_json()
                username = str(body["username"])
                password = str(body["password"])
                with state.lock:
                    user = state.users.get(username)
                    if not user or not secrets.compare_digest(user["password"], password):
                        self._send_json(200, "A0002", None, info="用户名或密码错误")
                        return
                    state.sessions.pop(sid, None)
                    rotated_sid = "S" + secrets.token_hex(12)
                    state.sessions[rotated_sid] = {"user": user, "csrf": secrets.token_urlsafe(18)}
                self._send_json(
                    200,
                    "0000",
                    {
                        "userId": user["userId"],
                        "username": username,
                        "displayName": user["displayName"],
                        "status": "ACTIVE",
                    },
                    set_sid=rotated_sid,
                )
                return

            user = sess.get("user")
            if user is None:
                self._send_json(401, "A0004", None, info="未登录")
                return

            if method == "GET" and path == "/api/v1/workspace":
                self._send_json(
                    200,
                    "0000",
                    {
                        "platformAdmin": bool(user.get("platformAdmin")),
                        "merchantPermissions": {},
                        "memberships": [],
                        "merchants": [],
                    },
                )
                return

            if method == "POST" and path == "/api/v1/merchant-applications":
                body = self._read_json()
                app_id = "app-" + uuid.uuid4().hex[:8]
                with state.lock:
                    state.applications[app_id] = {
                        "applicationId": app_id,
                        "applicantUserId": user["userId"],
                        "merchantName": body["merchantName"],
                        "status": "SUBMITTED",
                    }
                self._send_json(200, "0000", {"applicationId": app_id, "status": "SUBMITTED"})
                return

            m_review = re.fullmatch(r"/api/v1/admin/merchant-applications/([^/]+)/review", path)
            if method == "POST" and m_review:
                if not user.get("platformAdmin"):
                    self._send_json(200, "A0006", None, info="无管理员权限")
                    return
                app_id = m_review.group(1)
                with state.lock:
                    app_rec = state.applications[app_id]
                    mid = "m-" + uuid.uuid4().hex[:8]
                    app_rec["status"] = "APPROVED"
                    state.merchants[mid] = {
                        "merchantId": mid,
                        "ownerUserId": app_rec["applicantUserId"],
                        "name": app_rec["merchantName"],
                        "status": "ACTIVE",
                    }
                self._send_json(200, "0000", {"merchantId": mid, "status": "ACTIVE"})
                return

            if method == "POST" and path == "/api/v1/admin/categories":
                if not user.get("platformAdmin"):
                    self._send_json(200, "A0006", None, info="无管理员权限")
                    return
                body = self._read_json()
                with state.lock:
                    state.categories.append(
                        {"code": body["code"], "name": body["name"], "active": bool(body.get("active", True))}
                    )
                self._send_json(200, "0000", None)
                return

            m_prod_create = re.fullmatch(r"/api/v1/merchants/([^/]+)/products", path)
            if method == "POST" and m_prod_create:
                mid = m_prod_create.group(1)
                body = self._read_json()
                pid = "p-" + uuid.uuid4().hex[:8]
                skus = []
                with state.lock:
                    for raw_sku in body["skus"]:
                        sku_id = "sku-" + uuid.uuid4().hex[:8]
                        sku_obj = {
                            "skuId": sku_id,
                            "specKey": raw_sku["specKey"],
                            "priceCent": int(raw_sku["priceCent"]),
                            "quoteVersion": 0,
                            "status": "ACTIVE",
                            "available": 0,
                        }
                        skus.append(sku_obj)
                        state.stocks[sku_id] = {"skuId": sku_id, "productId": pid, "onHand": 0, "reserved": 0, "available": 0}
                    prod = {
                        "productId": pid,
                        "merchantId": mid,
                        "title": body["title"],
                        "description": body.get("description", ""),
                        "categoryCode": body["categoryCode"],
                        "imageUrl": body.get("imageUrl", ""),
                        "images": [],
                        "status": "DRAFT",
                        "version": 0,
                        "skus": skus,
                    }
                    state.products[pid] = prod
                self._send_json(200, "0000", prod)
                return

            m_replenish = re.fullmatch(r"/api/v1/merchants/([^/]+)/stocks/([^/]+)/replenish", path)
            if method == "POST" and m_replenish:
                sku_id = m_replenish.group(2)
                qty = int(self._read_json()["quantity"])
                with state.lock:
                    stock = state.stocks[sku_id]
                    stock["onHand"] += qty
                    stock["available"] += qty
                    prod = state.products[stock["productId"]]
                    for sku in prod["skus"]:
                        if sku["skuId"] == sku_id:
                            sku["available"] = stock["available"]
                self._send_json(200, "0000", None)
                return

            m_publish = re.fullmatch(r"/api/v1/merchants/([^/]+)/products/([^/]+)/publish", path)
            if method == "POST" and m_publish:
                pid = m_publish.group(2)
                body = self._read_json()
                with state.lock:
                    prod = state.products[pid]
                    prod["status"] = "PUBLISHED" if body.get("published") else "DRAFT"
                    prod["version"] += 1
                    for sku in prod["skus"]:
                        sku["quoteVersion"] = prod["version"]
                self._send_json(200, "0000", None)
                return

            if method == "POST" and path == "/api/v1/ai/chat/stream":
                body = self._read_json()
                conv_id = "conv-" + uuid.uuid4().hex[:8]
                answer_chunks = ["为您推荐实测现萃乌龙茶，", "低糖清爽、支持6位码快捷自提！"]
                full_answer = "".join(answer_chunks)
                sse_lines: list[str] = []

                def add_frame(ev_name: str, payload_obj: dict[str, Any]) -> None:
                    sse_lines.append(f"event:{ev_name}")
                    sse_lines.append("data:" + json.dumps(payload_obj, ensure_ascii=False))
                    sse_lines.append("")

                add_frame("started", {"conversationId": conv_id, "mode": "FULL_RESPONSE", "data": None, "errorCode": None})
                for chunk in answer_chunks:
                    add_frame("delta", {"conversationId": conv_id, "mode": "STREAMING", "data": {"text": chunk}, "errorCode": None})
                add_frame(
                    "completed",
                    {
                        "conversationId": conv_id,
                        "mode": "FULL_RESPONSE",
                        "data": {
                            "conversationId": conv_id,
                            "answer": full_answer,
                            "mode": "LOCAL_RETRIEVAL_DEMO",
                            "retrievalMode": "LOCAL_CHAR_NGRAM_DEMO",
                            "warning": "",
                            "citations": [],
                            "proposal": None,
                            "latencyMs": 12,
                        },
                        "errorCode": None,
                    },
                )
                raw_sse = ("\n".join(sse_lines) + "\n").encode("utf-8")
                self._send_bytes(
                    200,
                    "text/event-stream; charset=utf-8",
                    raw_sse,
                    extra_headers={"Cache-Control": "no-cache"},
                )
                return

            if method == "POST" and path == "/api/v1/cart":
                body = self._read_json()
                with state.lock:
                    user_cart = state.carts.setdefault(user["userId"], {})
                    sku_id = body["skuId"]
                    user_cart[sku_id] = user_cart.get(sku_id, 0) + int(body["quantity"])
                self._send_json(200, "0000", None)
                return

            if method == "GET" and path == "/api/v1/cart":
                with state.lock:
                    user_cart = state.carts.get(user["userId"], {})
                    rows = [{"skuId": k, "quantity": v} for k, v in user_cart.items()]
                self._send_json(200, "0000", rows)
                return

            if method == "POST" and path == "/api/v1/orders":
                body = self._read_json()
                oid = "ord-" + uuid.uuid4().hex[:8]
                total_cent = sum(int(i["expectedPriceCent"]) * int(i["quantity"]) for i in body["items"])
                with state.lock:
                    order = {
                        "orderId": oid,
                        "merchantId": body["merchantId"],
                        "buyerId": user["userId"],
                        "status": "PENDING_PAYMENT",
                        "totalCent": total_cent,
                        "items": body["items"],
                        "pickup": {"status": "INIT"},
                    }
                    state.orders[oid] = order
                    state.carts[user["userId"]] = {}
                self._send_json(200, "0000", order)
                return

            m_pay = re.fullmatch(r"/api/v1/orders/([^/]+)/pay", path)
            if method == "POST" and m_pay:
                oid = m_pay.group(1)
                with state.lock:
                    order = state.orders[oid]
                    order["status"] = "PAID"
                    order["pickup"] = {"status": "WAIT_PREP"}
                self._send_json(200, "0000", order)
                return

            m_prep = re.fullmatch(r"/api/v1/merchants/([^/]+)/orders/([^/]+)/(prepare|ready)", path)
            if method == "POST" and m_prep:
                oid, action = m_prep.group(2), m_prep.group(3)
                with state.lock:
                    order = state.orders[oid]
                    order["pickup"]["status"] = "PREPARING" if action == "prepare" else "READY"
                self._send_json(200, "0000", None)
                return

            m_token = re.fullmatch(r"/api/v1/orders/([^/]+)/pickup-token", path)
            if method == "POST" and m_token:
                oid = m_token.group(1)
                pin = f"{secrets.randbelow(900000) + 100000:06d}"
                with state.lock:
                    state.pickups_by_pin[pin] = oid
                self._send_json(
                    200,
                    "0000",
                    {
                        "pinCode": pin,
                        "pickupCode": "A001",
                        "qrPayload": f"CS1|{oid}|{pin}",
                        "token": pin,
                        "expiresAt": datetime.now(timezone.utc).isoformat(),
                    },
                )
                return

            m_qverify = re.fullmatch(r"/api/v1/merchants/([^/]+)/pickups/quick-verify", path)
            if method == "POST" and m_qverify:
                pin = str(self._read_json()["token"])
                with state.lock:
                    oid = state.pickups_by_pin[pin]
                    order = state.orders[oid]
                    order["status"] = "COMPLETED"
                    order["pickup"]["status"] = "COMPLETED"
                self._send_json(200, "0000", order)
                return

            m_rev = re.fullmatch(r"/api/v1/orders/([^/]+)/reviews", path)
            if method == "POST" and m_rev:
                oid = m_rev.group(1)
                body = self._read_json()
                with state.lock:
                    order = state.orders.get(oid, {})
                    first_sku = (order.get("items") or [{}])[0].get("skuId")
                    prod_id = state.stocks.get(first_sku, {}).get("productId", "")
                    review = {
                        "id": "rev-" + uuid.uuid4().hex[:8],
                        "productId": prod_id,
                        "buyerDisplayName": user["displayName"],
                        "rating": int(body["rating"]),
                        "tags": str(body.get("tags") or ""),
                        "content": str(body.get("content") or ""),
                        "createdAt": datetime.now(timezone.utc).isoformat(),
                    }
                    state.reviews.setdefault(oid, []).append(review)
                self._send_json(200, "0000", [review])
                return

            m_ins = re.fullmatch(r"/api/v1/merchants/([^/]+)/insights", path)
            if method == "GET" and m_ins:
                mid = m_ins.group(1)
                with state.lock:
                    m_orders = [o for o in state.orders.values() if o["merchantId"] == mid]
                    completed = [o for o in m_orders if o["status"] == "COMPLETED"]
                    paid = [o for o in m_orders if o["status"] in ("PAID", "COMPLETED")]
                    amount = sum(int(o["totalCent"]) for o in completed)
                self._send_json(
                    200,
                    "0000",
                    {
                        "merchantId": mid,
                        "windowDays": 7,
                        "totalOrders": len(m_orders),
                        "paidOrders": len(paid),
                        "completedOrders": len(completed),
                        "completedAmountCent": amount,
                    },
                )
                return

            if method == "GET" and path == "/api/v1/admin/governance/overview":
                if not user.get("platformAdmin"):
                    self._send_json(200, "A0006", None, info="无管理员权限")
                    return
                with state.lock:
                    total_m = len(state.merchants)
                    active_m = sum(1 for m in state.merchants.values() if m["status"] == "ACTIVE")
                    pub_p = sum(1 for p in state.products.values() if p["status"] == "PUBLISHED")
                self._send_json(
                    200,
                    "0000",
                    {
                        "windowDays": 7,
                        "healthLevel": "HEALTHY",
                        "totalMerchants": total_m,
                        "activeMerchants": active_m,
                        "publishedProducts": pub_p,
                        "riskAlerts": [],
                    },
                )
                return

            if method == "GET" and path == "/api/v1/admin/observability/metrics":
                if not user.get("platformAdmin"):
                    self._send_bytes(
                        403,
                        "text/plain; charset=utf-8",
                        b"",
                        extra_headers={"Cache-Control": "no-store"},
                    )
                    return
                with state.lock:
                    total_reqs = state.request_count
                prom = (
                    "# HELP campus_http_requests_total Total HTTP requests partitioned by method, normalized route, and status class.\n"
                    "# TYPE campus_http_requests_total counter\n"
                    f'campus_http_requests_total{{method="GET",route="/api/v1/products",status_class="2xx"}} {total_reqs}\n'
                    "# HELP campus_uptime_seconds Application JVM uptime in seconds.\n"
                    "# TYPE campus_uptime_seconds gauge\n"
                    "campus_uptime_seconds 1\n"
                ).encode("utf-8")
                self._send_bytes(
                    200,
                    "text/plain; version=0.0.4; charset=utf-8",
                    prom,
                    extra_headers={"Cache-Control": "no-store"},
                )
                return

            self._send_json(404, "G0001", None, info="Route not found")

        def do_GET(self) -> None:
            self._dispatch("GET")

        def do_POST(self) -> None:
            self._dispatch("POST")

    class _FastThreadingServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    server = _FastThreadingServer(("127.0.0.1", 0), StubHandler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return server, thread


# ---------------------------------------------------------------------------
# Mode Runners: --self-test & --live
# ---------------------------------------------------------------------------


def run_self_test(
    *,
    output: Path | None = None,
    with_perf: bool = True,
    timeout: float = 30.0,
) -> tuple[int, dict[str, Any]]:
    """Fast (<5s) stdlib-only self-test with zero external binaries required."""
    t0 = time.perf_counter()
    target_path = resolve_safe_output(output, "live-fullstack-report.json")
    admin_user = "self_test_admin"
    admin_pass = secrets.token_urlsafe(24)
    ai_key = secrets.token_urlsafe(32)
    mysql_pass = secrets.token_urlsafe(24)
    ephemeral_secrets = [admin_pass, ai_key, mysql_pass]

    unit_checks: list[dict[str, Any]] = []

    # 1. Port allocator check
    ports = allocate_distinct_ports(3)
    if len(set(ports)) != 3 or any(p in FORBIDDEN_FIXED_PORTS for p in ports):
        raise AssertionError(f"端口分配违反隔离要求: {ports}")
    unit_checks.append({"name": "ephemeral_port_allocation", "status": "PASS", "detail": {"ports": ports}})

    # 2. Output path jail check
    for bad_path in (
        ROOT / "docs" / "testing" / "evidence" / "forbidden.json",
        ROOT / "scripts" / "forbidden.json",
        Path("../escape-report.json"),
    ):
        try:
            resolve_safe_output(bad_path)
        except ValueError:
            pass
        else:
            raise AssertionError(f"路径沙箱未拦截越权输出路径: {bad_path}")
    unit_checks.append({"name": "output_path_jail", "status": "PASS"})

    # 3. Secret redaction check
    sample_dirty = {
        "adminPassword": admin_pass,
        "nested": [{"note": f"key={ai_key} Bearer sk-secret-token-12345"}],
        "aiServiceKey": ai_key,
    }
    redacted = redact_secrets(sample_dirty, ephemeral_secrets)
    redacted_json = json.dumps(redacted, ensure_ascii=False)
    assert_no_secrets_leaked(redacted_json, ephemeral_secrets)
    if "sk-secret-token-12345" in redacted_json:
        raise AssertionError("凭据脱敏未覆盖 sk- 样式密钥")
    unit_checks.append({"name": "secret_redaction_guard", "status": "PASS"})

    # 4. Migration manifest consistency
    mig_summary = verify_migration_manifest_consistency(ROOT)
    unit_checks.append({"name": "sql_migration_manifest_consistency", "status": "PASS", "detail": mig_summary})

    # 5. Process command & isolated env assembly
    temp_root = Path(tempfile.gettempdir()).resolve()
    fake_ws = temp_root / "campus-live-fullstack-dryrun"
    specs = build_process_specs(
        mysql_bin=Path("/opt/mysql/bin"),
        jar_path=ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar",
        ai_python=Path(sys.executable),
        workspace=fake_ws,
        mysql_port=ports[0],
        ai_port=ports[1],
        java_port=ports[2],
        mysql_password=mysql_pass,
        ai_service_key=ai_key,
        admin_username=admin_user,
        admin_password=admin_pass,
    )
    if "--initialize-insecure" not in specs["mysql"]["initCmd"]:
        raise AssertionError("MySQL 初始化命令缺少 --initialize-insecure")
    if specs["java"]["env"]["REDIS_ENABLED"] != "false" or specs["java"]["env"]["DB_INIT_MODE"] != "never":
        raise AssertionError("Java 隔离环境变量配置错误")
    if specs["java"]["env"]["AI_SERVICE_URL"] != f"http://127.0.0.1:{ports[1]}":
        raise AssertionError("Java AI_SERVICE_URL 未指向临时 FastAPI 端口")
    if specs["ai"]["env"].get("LLM_API_KEY") != "" or specs["ai"]["env"].get("QDRANT_URL") != "":
        raise AssertionError("FastAPI 未清空外部模型/向量环境变量")
    unit_checks.append({"name": "process_command_and_env_assembly", "status": "PASS"})

    # 6. Full E2E + SSE + Prometheus + Perf against loopback stub server
    server, thread = start_loopback_stub_server(admin_user, admin_pass)
    try:
        stub_port = int(server.server_address[1])
        base_url = f"http://127.0.0.1:{stub_port}"
        perf_out = target_path.with_name(f"{target_path.stem}-perf.json")
        flow_result = run_e2e_flows(
            base_url=base_url,
            admin_username=admin_user,
            admin_password=admin_pass,
            mode="self-test",
            with_perf=with_perf,
            with_browser=False,
            timeout=timeout,
            perf_output=perf_out,
            ephemeral_secrets=ephemeral_secrets,
        )
    except Exception as exc:
        safe_msg = redact_text(str(exc), ephemeral_secrets)
        raise type(exc)(safe_msg) from None
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)

    all_checks = unit_checks + flow_result["checks"]
    report: dict[str, Any] = {
        "status": "PASS",
        "mode": "self-test",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "elapsedSec": round(time.perf_counter() - t0, 3),
        "existingDatabaseUsed": False,
        "externalLlmUsed": False,
        "ephemeralPorts": {"mysql": ports[0], "ai": ports[1], "java": ports[2]},
        "checksPassed": len(all_checks),
        "checks": all_checks,
        "performance": flow_result["performance"],
        "browser": flow_result["browser"],
    }
    safe_report = redact_secrets(report, ephemeral_secrets)
    serialized = json.dumps(safe_report, ensure_ascii=False, indent=2) + "\n"
    assert_no_secrets_leaked(serialized, ephemeral_secrets)
    target_path.parent.mkdir(parents=True, exist_ok=True)
    target_path.write_text(serialized, encoding="utf-8")
    return 0, safe_report


def run_live(
    *,
    mysql_bin: Path | str | None,
    jar_path: Path | str | None,
    ai_python: Path | str | None,
    output: Path | None,
    with_perf: bool = True,
    with_browser: bool = False,
    timeout: float = 45.0,
    startup_timeout: float = 120.0,
) -> tuple[int, dict[str, Any]]:
    """Spin up 3 isolated real processes (MySQL 8 + FastAPI + Spring Boot) and verify live E2E."""
    t0 = time.perf_counter()
    target_path = resolve_safe_output(output, "live-fullstack-report.json")
    resolved_mysql_bin = detect_mysql_bin(mysql_bin)
    resolved_jar = detect_jar_path(jar_path, ROOT)
    resolved_ai_python = detect_ai_python(ai_python, ROOT)

    mig_consistency = verify_migration_manifest_consistency(ROOT)
    mysql_port, ai_port, java_port = allocate_distinct_ports(3)
    mysql_password = secrets.token_urlsafe(24)
    ai_service_key = secrets.token_urlsafe(32)
    admin_username = f"live_admin_{uuid.uuid4().hex[:6]}"
    admin_password = secrets.token_urlsafe(24)
    ephemeral_secrets = [mysql_password, ai_service_key, admin_password]

    temp_parent = Path(tempfile.gettempdir()).resolve()
    workspace = Path(tempfile.mkdtemp(prefix="campus-live-fullstack-", dir=temp_parent)).resolve()
    specs = build_process_specs(
        mysql_bin=resolved_mysql_bin,
        jar_path=resolved_jar,
        ai_python=resolved_ai_python,
        workspace=workspace,
        mysql_port=mysql_port,
        ai_port=ai_port,
        java_port=java_port,
        mysql_password=mysql_password,
        ai_service_key=ai_service_key,
        admin_username=admin_username,
        admin_password=admin_password,
    )

    mysql_proc: subprocess.Popen[Any] | None = None
    ai_proc: subprocess.Popen[Any] | None = None
    java_proc: subprocess.Popen[Any] | None = None
    open_logs: list[Any] = []
    report: dict[str, Any] = {
        "status": "FAIL",
        "mode": "live",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "existingDatabaseUsed": False,
        "externalLlmUsed": False,
        "ephemeralPorts": {"mysql": mysql_port, "ai": ai_port, "java": java_port},
        "migrationManifest": mig_consistency,
        "temporaryWorkspaceCleaned": False,
        "checks": [],
    }
    exit_code = 1
    try:
        (workspace / "ai-data").mkdir(parents=True, exist_ok=True)
        (workspace / "uploads").mkdir(parents=True, exist_ok=True)
        mysql_cli_exe = Path(specs["mysql"]["cliExe"])
        mysql_log_path = Path(specs["mysql"]["logFile"])

        # Step 1: Initialize & start brand-new temporary MySQL 8 instance
        init_res = subprocess.run(
            specs["mysql"]["initCmd"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=SUBPROCESS_FLAGS,
            timeout=90,
            check=False,
        )
        if init_res.returncode != 0:
            tail = mysql_log_path.read_text("utf-8", errors="replace")[-1800:] if mysql_log_path.is_file() else ""
            raise RuntimeError(f"MySQL --initialize-insecure 失败 (rc={init_res.returncode}): {tail}")
        mysql_proc = subprocess.Popen(
            specs["mysql"]["startCmd"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=SUBPROCESS_FLAGS,
        )
        wait_for_mysql_ready(
            mysql_proc,
            mysql_cli_exe,
            port=mysql_port,
            log_file=mysql_log_path,
            timeout=min(startup_timeout, 90.0),
        )
        mysql_info = initialize_isolated_mysql_schema(
            mysql_cli_exe,
            port=mysql_port,
            mysql_password=mysql_password,
            repo_root=ROOT,
        )
        report["mysql"] = mysql_info

        # Step 2: Start isolated FastAPI AI service (local deterministic provider)
        ai_log_path = workspace / "ai-service.log"
        ai_log_fh = ai_log_path.open("wb")
        open_logs.append(ai_log_fh)
        ai_proc = subprocess.Popen(
            specs["ai"]["cmd"],
            cwd=specs["ai"]["cwd"],
            env=specs["ai"]["env"],
            stdout=ai_log_fh,
            stderr=subprocess.STDOUT,
            creationflags=SUBPROCESS_FLAGS,
        )
        wait_for_http_200(
            ai_proc,
            specs["ai"]["healthUrl"],
            label="FastAPI AI Service",
            log_file=ai_log_path,
            timeout=startup_timeout,
        )

        # Step 3: Start isolated Spring Boot JVM
        java_log_path = workspace / "java-app.log"
        java_log_fh = java_log_path.open("wb")
        open_logs.append(java_log_fh)
        java_proc = subprocess.Popen(
            specs["java"]["cmd"],
            cwd=specs["java"]["cwd"],
            env=specs["java"]["env"],
            stdout=java_log_fh,
            stderr=subprocess.STDOUT,
            creationflags=SUBPROCESS_FLAGS,
        )
        wait_for_http_200(
            java_proc,
            specs["java"]["healthUrl"],
            label="Spring Boot JVM",
            log_file=java_log_path,
            timeout=startup_timeout,
        )
        wait_for_bootstrap_admin(
            mysql_cli_exe,
            port=mysql_port,
            mysql_password=mysql_password,
            java_process=java_proc,
            java_log_file=java_log_path,
            timeout=20.0,
        )

        # Step 4: Execute real end-to-end business, AI SSE, observability, perf & optional browser flows
        perf_out = target_path.with_name(f"{target_path.stem}-perf.json")
        flow_result = run_e2e_flows(
            base_url=specs["java"]["baseUrl"],
            admin_username=admin_username,
            admin_password=admin_password,
            mode="live",
            with_perf=with_perf,
            with_browser=with_browser,
            timeout=timeout,
            perf_output=perf_out,
            ephemeral_secrets=ephemeral_secrets,
        )
        report["checks"] = flow_result["checks"]
        report["checksPassed"] = len(flow_result["checks"])
        report["performance"] = flow_result["performance"]
        report["browser"] = flow_result["browser"]
        report["status"] = "PASS"
        exit_code = 0
    except Exception as exc:
        report["status"] = "FAIL"
        report["failure"] = redact_text(f"{type(exc).__name__}: {exc}", ephemeral_secrets)
        exit_code = 1
    finally:
        terminate_process_tree(java_proc)
        terminate_process_tree(ai_proc)
        if mysql_proc is not None and mysql_proc.poll() is None:
            for candidate_pwd in (mysql_password, ""):
                try:
                    _run_mysql_cli(
                        Path(specs["mysql"]["cliExe"]),
                        port=mysql_port,
                        password=candidate_pwd,
                        sql_input="SHUTDOWN;\n",
                        timeout=10.0,
                        extra_secrets=(mysql_password,),
                    )
                    break
                except Exception:
                    continue
            try:
                mysql_proc.wait(timeout=15.0)
            except subprocess.TimeoutExpired:
                terminate_process_tree(mysql_proc, wait_timeout=10.0)
        for fh in open_logs:
            try:
                fh.close()
            except Exception:
                pass
        try:
            remove_temp_workspace(workspace, temp_parent=temp_parent)
            report["temporaryWorkspaceCleaned"] = True
        except Exception as cleanup_err:
            report["temporaryWorkspaceCleaned"] = False
            report["cleanupWarning"] = redact_text(str(cleanup_err), ephemeral_secrets)

        report["elapsedSec"] = round(time.perf_counter() - t0, 3)
        safe_report = redact_secrets(report, ephemeral_secrets)
        serialized = json.dumps(safe_report, ensure_ascii=False, indent=2) + "\n"
        assert_no_secrets_leaked(serialized, ephemeral_secrets)
        target_path.parent.mkdir(parents=True, exist_ok=True)
        target_path.write_text(serialized, encoding="utf-8")
        report = safe_report

    return exit_code, report


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Wave 5 Isolated 3-Process Live Full-Stack E2E & Performance Orchestrator (stdlib-only)"
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--self-test",
        action="store_true",
        help="Run fast (<5s) stdlib-only self-verification against an in-process loopback stub",
    )
    mode.add_argument(
        "--live",
        action="store_true",
        help="Spin up isolated ephemeral MySQL + FastAPI + Spring Boot processes and run real E2E proof",
    )
    parser.add_argument(
        "--mysql-bin",
        type=Path,
        default=None,
        help="Directory containing mysqld/mysql binaries (auto-detected if omitted)",
    )
    parser.add_argument(
        "--jar",
        type=Path,
        default=None,
        help="Path to packaged campus-shopping-app.jar (auto-detected if omitted)",
    )
    parser.add_argument(
        "--ai-python",
        type=Path,
        default=None,
        help="Path to locked AI service Python interpreter (defaults to ai-service/.venv)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help="JSON report output path (strictly confined to var/verify/ or system temp dir)",
    )
    parser.add_argument(
        "--with-perf",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Run scripts/benchmark-wave3-perf.py --live against the target server (default: True)",
    )
    parser.add_argument(
        "--with-browser",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="Run headless Chromium Playwright smoke check against the live SPA (default: False)",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=45.0,
        help="Per-request HTTP timeout in seconds (default: 45)",
    )
    parser.add_argument(
        "--startup-timeout",
        type=float,
        default=120.0,
        help="Max wait time in seconds for each live process to become healthy (default: 120)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)

    if args.self_test:
        exit_code, report = run_self_test(
            output=args.output,
            with_perf=bool(args.with_perf),
            timeout=float(args.timeout),
        )
    else:
        exit_code, report = run_live(
            mysql_bin=args.mysql_bin,
            jar_path=args.jar,
            ai_python=args.ai_python,
            output=args.output,
            with_perf=bool(args.with_perf),
            with_browser=bool(args.with_browser),
            timeout=float(args.timeout),
            startup_timeout=float(args.startup_timeout),
        )

    print(json.dumps(report, ensure_ascii=False, indent=2))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
