#!/usr/bin/env python3
"""构建并验收实际交付镜像，使用独立 Compose 项目、随机凭据/端口及临时卷。"""
import argparse
from collections.abc import Mapping
import json
import os
import re
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
from urllib.parse import quote
import uuid

from evidence import evidence_path

ROOT = Path(__file__).resolve().parents[1]

SENSITIVE_KEY_WORDS = ('PASSWORD', 'KEY', 'TOKEN', 'SECRET', 'CREDENTIAL')
DEFAULT_MAX_DIAGNOSTIC_LINES = 120
MAX_DIAGNOSTIC_LINE_CHARS = 300
MAX_REPORTED_HTTP_FAILURES = 25
DIAGNOSTIC_KEYWORDS_RE = re.compile(
    r'(?i)(?:ERROR|Exception|Traceback|knowledge|/v1/index|知识索引|read-?only|\b50[03]\b)'
)
URL_CREDENTIAL_RE = re.compile(r'([a-zA-Z][a-zA-Z0-9+.-]{1,15}://[^/\s@:]{1,64}:)([^/\s@]+)(@)')
AUTH_HEADER_RE = re.compile(r'(?i)(Authorization\s*:\s*(?:Bearer|Basic)\s+)([^\s"\',;]+)')
SERVICE_KEY_HEADER_RE = re.compile(r'(?i)(X-AI-Service-Key\s*[:=]\s*)([^\s"\',;]+)')
ENV_SECRET_ASSIGN_RE = re.compile(
    r'(?i)\b(REDISCLI_AUTH|MYSQL_PWD|DB_PASSWORD|MYSQL_ROOT_PASSWORD|ADMIN_PASSWORD|'
    r'AI_SERVICE_KEY|QDRANT_API_KEY|REDIS_SECURITY_PASSWORD|REDIS_CACHE_PASSWORD|'
    r'REDIS_PASSWORD|AI_MYSQL_RO_PASSWORD|AI_REDIS_PASSWORD|LLM_API_KEY|EMBEDDING_API_KEY|MILVUS_TOKEN)(\s*[:=]\s*)([^\s"\',;]+)'
)
INTERNAL_DOC_SECRET_RE = re.compile(r'内部采购口令_[A-Za-z0-9_-]+')
BASE64_PAYLOAD_RE = re.compile(r'("base64"\s*:\s*")([^"]+)(")', re.IGNORECASE)


def redact_container_logs(logs: str | None, secrets_map: Mapping[str, str] | None) -> str:
    """对容器日志与错误摘要执行全量凭据及文档密文脱敏，绝不回显随机密码、密钥或文档载荷。"""
    if not logs:
        return ''
    redacted = str(logs)
    secret_values: set[str] = set()
    if secrets_map:
        for name, value in secrets_map.items():
            if not isinstance(value, str) or not value:
                continue
            upper_name = str(name).upper()
            if any(word in upper_name for word in SENSITIVE_KEY_WORDS):
                secret_values.add(value)
                encoded = quote(value, safe='')
                if encoded and encoded != value:
                    secret_values.add(encoded)
    for secret in sorted(secret_values, key=len, reverse=True):
        redacted = redacted.replace(secret, '[REDACTED]')
    redacted = URL_CREDENTIAL_RE.sub(r'\1[REDACTED]\3', redacted)
    redacted = AUTH_HEADER_RE.sub(r'\1[REDACTED]', redacted)
    redacted = SERVICE_KEY_HEADER_RE.sub(r'\1[REDACTED]', redacted)
    redacted = ENV_SECRET_ASSIGN_RE.sub(r'\1\2[REDACTED]', redacted)
    redacted = INTERNAL_DOC_SECRET_RE.sub('[REDACTED]', redacted)
    redacted = BASE64_PAYLOAD_RE.sub(r'\1[REDACTED]\3', redacted)
    return redacted


def _truncate_line(line: str, limit: int = MAX_DIAGNOSTIC_LINE_CHARS) -> str:
    single = line.replace('\r', ' ').replace('\n', ' ').strip()
    if len(single) <= limit:
        return single
    return single[: max(1, limit - 14)] + '...[truncated]'


def extract_failure_diagnostics(
    redacted_logs: str | None,
    http_report_path: Path | str | None,
    *,
    max_lines: int = DEFAULT_MAX_DIAGNOSTIC_LINES,
    secrets_map: Mapping[str, str] | None = None,
) -> str:
    """从已脱敏容器日志与 container-http.json 提取关键故障诊断摘要（严格限长 <= 120 行）。"""
    limit = max(1, min(int(max_lines), DEFAULT_MAX_DIAGNOSTIC_LINES))
    safe_logs = redact_container_logs(redacted_logs or '', secrets_map)

    def scrub_field(value: object) -> str:
        return _truncate_line(redact_container_logs(str(value), secrets_map))

    header_lines: list[str] = ['=== Container acceptance failure diagnostics (redacted) ===']
    report_file = Path(http_report_path) if http_report_path is not None else None
    if report_file is not None and report_file.is_file():
        try:
            payload = json.loads(report_file.read_text(encoding='utf-8'))
        except (OSError, ValueError) as exc:
            header_lines.append(f'[http-report] unreadable ({type(exc).__name__})')
        else:
            status = payload.get('status', 'UNKNOWN') if isinstance(payload, dict) else 'UNKNOWN'
            checks = payload.get('checks', []) if isinstance(payload, dict) and isinstance(payload.get('checks'), list) else []
            header_lines.append(f'[http-report] status={scrub_field(status)} checks={len(checks)}')
            top_error = payload.get('error') if isinstance(payload, dict) else None
            if top_error:
                header_lines.append(f'[http-report] error={scrub_field(top_error)}')
            failed_entries = [
                item for item in checks
                if isinstance(item, dict) and str(item.get('status', '')).upper() in {'FAIL', 'FAILED', 'ERROR'}
            ]
            for item in failed_entries[:MAX_REPORTED_HTTP_FAILURES]:
                label = item.get('check') or item.get('name') or item.get('request') or 'unnamed-check'
                reason = item.get('reason') or item.get('error') or item.get('message')
                if not reason:
                    details = []
                    if item.get('http') is not None:
                        details.append(f"http={item.get('http')}")
                    if item.get('businessCode') is not None:
                        details.append(f"code={item.get('businessCode')}")
                    reason = ' '.join(details) if details else str(item.get('status', 'FAIL'))
                header_lines.append(f'[http-fail] {scrub_field(label)}: {scrub_field(reason)}')
            if len(failed_entries) > MAX_REPORTED_HTTP_FAILURES:
                header_lines.append(f'[http-fail] ... ({len(failed_entries) - MAX_REPORTED_HTTP_FAILURES} more failed checks omitted)')
            if not failed_entries and checks:
                last_item = checks[-1]
                if isinstance(last_item, dict):
                    last_label = last_item.get('check') or last_item.get('name') or last_item.get('request') or 'unknown'
                    header_lines.append(f'[http-last-pass] {scrub_field(last_label)}')
    elif report_file is not None:
        header_lines.append('[http-report] not generated before failure')

    remaining = max(0, limit - len(header_lines))
    log_section: list[str] = []
    if remaining > 0 and safe_logs:
        raw_lines = safe_logs.splitlines()
        matched_indices = [idx for idx, line in enumerate(raw_lines) if DIAGNOSTIC_KEYWORDS_RE.search(line)]
        selected_lines: list[str] = []
        if matched_indices:
            ranges: list[list[int]] = []
            for idx in matched_indices:
                start = max(0, idx - 1)
                end = min(len(raw_lines) - 1, idx + 2)
                if ranges and start <= ranges[-1][1] + 1:
                    ranges[-1][1] = max(ranges[-1][1], end)
                else:
                    ranges.append([start, end])
            for block_idx, (start, end) in enumerate(ranges):
                if block_idx > 0:
                    selected_lines.append('---')
                for line_no in range(start, end + 1):
                    text = _truncate_line(raw_lines[line_no])
                    if text:
                        selected_lines.append(f'L{line_no + 1}: {text}')
            if selected_lines and remaining > 1:
                log_section.append('[container-logs] recent matching diagnostic context:')
                log_section.extend(selected_lines[-(remaining - 1):])
            elif selected_lines:
                log_section.extend(selected_lines[-remaining:])
        else:
            non_empty = [f'L{idx + 1}: {_truncate_line(line)}' for idx, line in enumerate(raw_lines) if line.strip()]
            if non_empty and remaining > 1:
                tail_budget = min(20, remaining - 1)
                log_section.append('[container-logs] no error keyword matched; recent log tail:')
                log_section.extend(non_empty[-tail_budget:])
            elif non_empty:
                log_section.extend(non_empty[-remaining:])

    output = (header_lines + log_section)[:limit]
    return '\n'.join(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=evidence_path('engineering', 'containers.json'))
    args = parser.parse_args()
    project = 'campus-check-' + uuid.uuid4().hex[:12]
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    report_path = args.output
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report = {'status': 'FAIL', 'testType': 'ISOLATED_REAL_DELIVERY_IMAGES', 'existingDatabaseUsed': False}
    try:
        ready = subprocess.run(['docker', 'info'], capture_output=True, timeout=20).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        ready = False
    if not ready:
        report.update(status='NOT_RUN', reason='Docker Engine unavailable')
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
        raise SystemExit('Docker Engine unavailable; delivery image acceptance NOT_RUN')
    env = os.environ.copy()
    # 不继承开发机上的付费供应商、数据库或管理员配置。
    compose_keys = set(re.findall(r'\$\{([A-Z_]+)', (ROOT/'compose.yml').read_text('utf-8')))
    for name in tuple(env):
        if name in compose_keys or name.startswith(('LLM_', 'EMBEDDING_', 'MILVUS_', 'QDRANT_', 'DB_', 'ADMIN_', 'AI_SERVICE_', 'COMPOSE_', 'REDIS_', 'AI_MYSQL_RO_')):
            env.pop(name)
    with tempfile.TemporaryDirectory(prefix='campus-container-check-') as directory:
        config = Path(directory)/'compose.env'
        values = {'REDIS_PASSWORD': secrets.token_hex(24), 'APP_PORT': str(port), 'DB_PASSWORD': secrets.token_hex(24),
                  'MYSQL_ROOT_PASSWORD': secrets.token_hex(24), 'AI_MYSQL_RO_PASSWORD': secrets.token_hex(24),
                  'AI_MYSQL_RO_SSL_MODE': 'DISABLED', 'AI_SERVICE_KEY': secrets.token_hex(32),
                  'ADMIN_USERNAME': 'container_admin', 'ADMIN_PASSWORD': secrets.token_hex(24),
                  'BOOTSTRAP_ADMIN': 'true', 'SESSION_COOKIE_SECURE': 'false',
                  'VECTOR_BACKEND': 'exact', 'VECTOR_SYNC_ENABLED': 'true'}
        config.write_text(''.join(f'{key}={value}\n' for key,value in values.items()), encoding='utf-8')
        command = ['docker', 'compose', '--project-name', project, '--env-file', str(config), '-f', str(ROOT/'compose.yml'), '-f', str(ROOT/'compose.local.yml')]
        http_report_path = report_path.parent/'container-http.json'
        failed_exc = None
        try:
            subprocess.run(command+['up', '--build', '--wait', '--wait-timeout', '240'], cwd=ROOT, env=env, check=True)
            ro_password = values['AI_MYSQL_RO_PASSWORD']
            ro_sql = (
                f"CREATE USER IF NOT EXISTS 'campus_ai_ro'@'%' IDENTIFIED BY '{ro_password}'; "
                f"ALTER USER 'campus_ai_ro'@'%' IDENTIFIED BY '{ro_password}'; "
                "REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'campus_ai_ro'@'%'; "
                "GRANT SELECT ON campus_shopping.ai_product_vector TO 'campus_ai_ro'@'%'; "
                "GRANT SELECT ON campus_shopping.ai_knowledge_chunk TO 'campus_ai_ro'@'%'; "
                "GRANT SELECT ON campus_shopping.ai_vector_index_meta TO 'campus_ai_ro'@'%'; "
                "FLUSH PRIVILEGES;\n"
            )
            subprocess.run(
                command + ['exec', '-T', 'mysql', 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot'],
                cwd=ROOT, env=env, input=ro_sql, text=True, check=True,
            )
            subprocess.run([sys.executable, '-X', 'utf8', str(ROOT/'scripts/smoke-full.py'),
                            '--base-url', f'http://127.0.0.1:{port}', '--env-file', str(config),
                            '--output', str(http_report_path), '--check-contract'],
                           cwd=ROOT, env=env, check=True)
            image_jar = report_path.parent/'image-application.jar'
            subprocess.run(command+['cp', 'app:/app/app.jar', str(image_jar.resolve())], cwd=ROOT, env=env, check=True)
            subprocess.run([sys.executable, str(ROOT/'scripts/generate-sbom.py'), '--jar', str(image_jar.resolve()),
                            '--output', str((report_path.parent/'image-application.cdx.json').resolve())], cwd=ROOT, env=env, check=True)
            image_jar.unlink()
            http = json.loads(http_report_path.read_text('utf-8'))
            report.update(status=http['status'], httpChecks=len(http['checks']))
        except subprocess.CalledProcessError as exc:
            failed_exc = exc
            raise
        finally:
            logs = subprocess.run(command+['logs', '--no-color'], cwd=ROOT, env=env,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding='utf-8', errors='replace').stdout
            redacted_logs = redact_container_logs(logs, values)
            (report_path.parent/'containers.log').write_text(redacted_logs, encoding='utf-8')
            if failed_exc is not None:
                diagnostics = extract_failure_diagnostics(redacted_logs, http_report_path, secrets_map=values)
                print(diagnostics, file=sys.stderr, flush=True)
            # 只清理本次随机项目的临时卷。
            try:
                subprocess.run(command+['down', '--volumes', '--remove-orphans'], cwd=ROOT, env=env, check=True)
            finally:
                report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')


if __name__ == '__main__':main()
