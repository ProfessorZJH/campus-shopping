#!/usr/bin/env python3
"""Zero-dependency Load & Chaos SLO Verification Harness for Campus Shopping Platform.

Uses only the Python standard library to run concurrent mixed HTTP workloads,
validate W3C traceparent correlation headers, compute P50/P95/P99 latency percentiles,
assert SLO thresholds, and verify chaos failure/degradation behavior.

By default, reports are written only under var/verify/ (never docs/testing/evidence/).
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from http.cookiejar import CookieJar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import random
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / 'var/verify/load-chaos-report.json'
SELF_TEST_OUTPUT = ROOT / 'var/verify/load-chaos-self-test.json'
TRACEPARENT_RE = re.compile(r'^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$')
ZERO_TRACE = '00000000000000000000000000000000'
ZERO_SPAN = '0000000000000000'


@dataclass(frozen=True)
class WorkloadTarget:
    scenario: str
    method: str
    url: str
    weight: int = 1


@dataclass
class SampleResult:
    scenario: str
    status: int
    latency_ms: float
    ok: bool
    traceparent_valid: bool
    request_id_present: bool
    error: str | None = None


def mint_traceparent() -> str:
    trace_id = secrets.token_hex(16)
    while trace_id == ZERO_TRACE:
        trace_id = secrets.token_hex(16)
    span_id = secrets.token_hex(8)
    while span_id == ZERO_SPAN:
        span_id = secrets.token_hex(8)
    return f'00-{trace_id}-{span_id}-01'


def is_valid_traceparent(value: str | None) -> bool:
    if not value or not TRACEPARENT_RE.match(value.strip()):
        return False
    parts = value.strip().split('-')
    return parts[1] != ZERO_TRACE and parts[2] != ZERO_SPAN


def percentile(sorted_values: list[float], q: float) -> float:
    if not sorted_values:
        return 0.0
    idx = max(0, min(len(sorted_values) - 1, math.ceil(q * len(sorted_values)) - 1))
    return round(sorted_values[idx], 3)


def build_targets(scenarios: list[str], base_url: str, ai_base_url: str) -> list[WorkloadTarget]:
    base = base_url.rstrip('/')
    ai_base = ai_base_url.rstrip('/')
    catalog = {
        'public-catalog': [
            WorkloadTarget('public-catalog', 'GET', f'{base}/api/v1/products/page?page=1&size=20', weight=3),
            WorkloadTarget('public-catalog', 'GET', f'{base}/api/v1/categories', weight=1),
        ],
        'discovery-home': [
            WorkloadTarget('discovery-home', 'GET', f'{base}/api/v1/discovery/home', weight=2),
        ],
        'ai-health': [
            WorkloadTarget('ai-health', 'GET', f'{ai_base}/health', weight=1),
        ],
        'observability-snapshot': [
            WorkloadTarget('observability-snapshot', 'GET', f'{base}/api/v1/admin/observability/snapshot', weight=1),
        ],
    }
    resolved: list[WorkloadTarget] = []
    expanded: list[str] = []
    for item in scenarios:
        token = item.strip()
        if not token:
            continue
        if token == 'mixed':
            expanded.extend(['public-catalog', 'discovery-home'])
        elif token in catalog:
            expanded.append(token)
        else:
            raise ValueError(f'Unknown scenario: {token}')
    if not expanded:
        expanded = ['public-catalog', 'discovery-home']
    for name in dict.fromkeys(expanded):
        resolved.extend(catalog[name])
    return resolved


def login_admin_cookie(base_url: str, username: str, password: str, timeout: float) -> str:
    jar = CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    base = base_url.rstrip('/')
    with opener.open(urllib.request.Request(f'{base}/api/v1/auth/csrf', method='GET'), timeout=timeout) as resp:
        csrf_body = json.loads(resp.read().decode('utf-8'))
    csrf_data = csrf_body.get('data') or {}
    header_name = csrf_data.get('headerName', 'X-CSRF-TOKEN')
    token = csrf_data.get('token', '')
    payload = json.dumps({'username': username, 'password': password}).encode('utf-8')
    req = urllib.request.Request(
        f'{base}/api/v1/auth/login',
        data=payload,
        method='POST',
        headers={'Content-Type': 'application/json', header_name: token},
    )
    with opener.open(req, timeout=timeout) as resp:
        login_body = json.loads(resp.read().decode('utf-8'))
    if login_body.get('code') != '0000':
        raise RuntimeError(f"Admin login failed with business code {login_body.get('code')}")
    return '; '.join(f'{c.name}={c.value}' for c in jar)


def execute_single(
    target: WorkloadTarget,
    timeout: float,
    cookie_header: str | None,
    chaos_mode: str,
) -> SampleResult:
    headers = {'Accept': 'application/json'}
    if cookie_header:
        headers['Cookie'] = cookie_header
    if chaos_mode == 'traceparent-fuzz' and random.random() < 0.35:
        headers['traceparent'] = 'malformed-traceparent-value'
    else:
        headers['traceparent'] = mint_traceparent()

    effective_timeout = timeout
    if chaos_mode == 'upstream-timeout':
        effective_timeout = min(timeout, 0.05)

    req = urllib.request.Request(target.url, method=target.method, headers=headers)
    start = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=effective_timeout) as resp:
            _ = resp.read()
            latency_ms = (time.perf_counter() - start) * 1000.0
            status = resp.status
            tp = resp.headers.get('traceparent')
            req_id = resp.headers.get('X-Request-ID')
            ok = 200 <= status < 300
            return SampleResult(
                scenario=target.scenario,
                status=status,
                latency_ms=latency_ms,
                ok=ok,
                traceparent_valid=is_valid_traceparent(tp),
                request_id_present=bool(req_id),
            )
    except urllib.error.HTTPError as exc:
        latency_ms = (time.perf_counter() - start) * 1000.0
        tp = exc.headers.get('traceparent') if exc.headers else None
        req_id = exc.headers.get('X-Request-ID') if exc.headers else None
        return SampleResult(
            scenario=target.scenario,
            status=exc.code,
            latency_ms=latency_ms,
            ok=False,
            traceparent_valid=is_valid_traceparent(tp),
            request_id_present=bool(req_id),
            error=f'HTTPError:{exc.code}',
        )
    except Exception as exc:
        latency_ms = (time.perf_counter() - start) * 1000.0
        return SampleResult(
            scenario=target.scenario,
            status=0,
            latency_ms=latency_ms,
            ok=False,
            traceparent_valid=False,
            request_id_present=False,
            error=type(exc).__name__,
        )


def summarize_samples(samples: list[SampleResult], elapsed_sec: float) -> dict:
    total = len(samples)
    latencies = sorted(s.latency_ms for s in samples)
    success = sum(1 for s in samples if s.ok)
    errors = total - success
    error_rate = round(errors / total, 4) if total else 0.0
    tp_valid = sum(1 for s in samples if s.traceparent_valid)
    req_id_present = sum(1 for s in samples if s.request_id_present)
    status_counts: dict[str, int] = {}
    for s in samples:
        key = str(s.status)
        status_counts[key] = status_counts.get(key, 0) + 1
    return {
        'totalRequests': total,
        'successCount': success,
        'errorCount': errors,
        'errorRate': error_rate,
        'achievedRps': round(total / max(elapsed_sec, 0.001), 2),
        'meanMs': round(sum(latencies) / total, 3) if total else 0.0,
        'p50Ms': percentile(latencies, 0.50),
        'p95Ms': percentile(latencies, 0.95),
        'p99Ms': percentile(latencies, 0.99),
        'maxMs': round(latencies[-1], 3) if latencies else 0.0,
        'statusCounts': dict(sorted(status_counts.items())),
        'traceparentValidRate': round(tp_valid / total, 4) if total else 0.0,
        'requestIdPresentRate': round(req_id_present / total, 4) if total else 0.0,
    }


def evaluate_slo(summary: dict, p95_limit: float, p99_limit: float, max_error_rate: float, verify_traceparent: bool) -> dict:
    violations: list[str] = []
    if summary['totalRequests'] == 0:
        violations.append('no requests executed')
    if summary['p95Ms'] > p95_limit:
        violations.append(f"p95Ms={summary['p95Ms']} exceeded threshold {p95_limit}")
    if summary['p99Ms'] > p99_limit:
        violations.append(f"p99Ms={summary['p99Ms']} exceeded threshold {p99_limit}")
    if summary['errorRate'] > max_error_rate:
        violations.append(f"errorRate={summary['errorRate']} exceeded threshold {max_error_rate}")
    if verify_traceparent and summary['traceparentValidRate'] < 1.0:
        violations.append(f"traceparentValidRate={summary['traceparentValidRate']} < 1.0")
    return {
        'p95MsThreshold': p95_limit,
        'p99MsThreshold': p99_limit,
        'maxErrorRateThreshold': max_error_rate,
        'verifyTraceparent': verify_traceparent,
        'passed': not violations,
        'violations': violations,
    }


def run_benchmark(
    targets: list[WorkloadTarget],
    concurrency: int,
    duration_sec: float,
    target_rps: float,
    timeout: float,
    cookie_header: str | None,
    chaos_mode: str,
    slo_p95_ms: float,
    slo_p99_ms: float,
    slo_max_error_rate: float,
    verify_traceparent: bool,
) -> dict:
    weighted_pool: list[WorkloadTarget] = []
    for t in targets:
        weighted_pool.extend([t] * max(1, t.weight))

    samples: list[SampleResult] = []
    samples_lock = threading.Lock()
    rate_lock = threading.Lock()
    next_slot = [time.perf_counter()]
    interval = (1.0 / target_rps) if target_rps > 0 else 0.0
    deadline = time.perf_counter() + duration_sec
    started = time.perf_counter()

    def worker() -> None:
        rng = random.Random(secrets.randbits(32))
        while True:
            now = time.perf_counter()
            if now >= deadline:
                break
            if interval > 0.0:
                with rate_lock:
                    scheduled = max(now, next_slot[0])
                    next_slot[0] = scheduled + interval
                sleep_for = scheduled - now
                if sleep_for > 0:
                    if scheduled >= deadline:
                        break
                    time.sleep(min(sleep_for, max(0.0, deadline - time.perf_counter())))
            elif chaos_mode == 'burst-spike' and rng.random() < 0.05:
                time.sleep(0.01)

            target = rng.choice(weighted_pool)
            sample = execute_single(target, timeout, cookie_header, chaos_mode)
            with samples_lock:
                samples.append(sample)

    with ThreadPoolExecutor(max_workers=concurrency) as pool:
        futures = [pool.submit(worker) for _ in range(concurrency)]
        for f in futures:
            f.result()

    elapsed = time.perf_counter() - started
    summary = summarize_samples(samples, elapsed)
    per_scenario: dict[str, dict] = {}
    for name in sorted({t.scenario for t in targets}):
        group = [s for s in samples if s.scenario == name]
        per_scenario[name] = summarize_samples(group, elapsed)
    slo = evaluate_slo(summary, slo_p95_ms, slo_p99_ms, slo_max_error_rate, verify_traceparent)

    return {
        'timestamp': datetime.now(timezone.utc).isoformat(),
        'concurrency': concurrency,
        'durationSec': round(elapsed, 3),
        'targetRps': target_rps,
        'chaosMode': chaos_mode,
        'scenarios': sorted({t.scenario for t in targets}),
        'summary': summary,
        'perScenario': per_scenario,
        'slo': slo,
    }


def run_self_test(output_path: Path) -> int:
    """Spawn a local stdlib HTTP server to verify load, tracing, and SLO breach detection."""
    fault_state = {'fail_rate': 0.0, 'extra_delay_sec': 0.0}

    class StubHandler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, format: str, *args) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            if fault_state['extra_delay_sec'] > 0:
                time.sleep(fault_state['extra_delay_sec'])
            incoming = self.headers.get('traceparent')
            if is_valid_traceparent(incoming):
                parts = incoming.strip().split('-')
                out_tp = f'00-{parts[1]}-{secrets.token_hex(8)}-{parts[3]}'
            else:
                out_tp = mint_traceparent()
            req_id = secrets.token_hex(16)

            if fault_state['fail_rate'] > 0 and random.random() < fault_state['fail_rate']:
                body = json.dumps({'code': '0001', 'info': 'injected chaos 503', 'data': None}).encode('utf-8')
                self.send_response(503)
            else:
                body = json.dumps({'code': '0000', 'info': '成功', 'data': {'path': self.path}}).encode('utf-8')
                self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Request-ID', req_id)
            self.send_header('traceparent', out_tp)
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(('127.0.0.1', 0), StubHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base_url = f'http://127.0.0.1:{port}'
        targets = build_targets(['public-catalog', 'discovery-home', 'ai-health', 'observability-snapshot'], base_url, base_url)

        nominal = run_benchmark(
            targets=targets,
            concurrency=6,
            duration_sec=1.2,
            target_rps=0.0,
            timeout=2.0,
            cookie_header=None,
            chaos_mode='traceparent-fuzz',
            slo_p95_ms=250.0,
            slo_p99_ms=500.0,
            slo_max_error_rate=0.0,
            verify_traceparent=True,
        )
        assert nominal['slo']['passed'], f"Nominal self-test failed: {nominal['slo']}"
        assert nominal['summary']['totalRequests'] >= 20, f"Too few self-test requests: {nominal['summary']}"
        assert nominal['summary']['traceparentValidRate'] == 1.0, 'Traceparent validation must succeed even under fuzzing'

        fault_state['fail_rate'] = 0.5
        fault_state['extra_delay_sec'] = 0.015
        chaos = run_benchmark(
            targets=targets[:1],
            concurrency=4,
            duration_sec=0.6,
            target_rps=0.0,
            timeout=2.0,
            cookie_header=None,
            chaos_mode='none',
            slo_p95_ms=10.0,
            slo_p99_ms=20.0,
            slo_max_error_rate=0.05,
            verify_traceparent=True,
        )
        assert not chaos['slo']['passed'], 'Chaos SLO breach test must detect failure'
        assert chaos['slo']['violations'], 'Chaos SLO breach must report concrete violations'

        report = {
            'status': 'PASS',
            'kind': 'LOAD_CHAOS_HARNESS_SELF_TEST',
            'timestamp': datetime.now(timezone.utc).isoformat(),
            'nominalRun': nominal,
            'chaosBreachDetectionRun': chaos,
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(
            f"[PASS] Self-test passed: nominal={nominal['summary']['totalRequests']} reqs "
            f"(p95={nominal['summary']['p95Ms']}ms, p99={nominal['summary']['p99Ms']}ms, "
            f"rps={nominal['summary']['achievedRps']}), chaos breach detected ({len(chaos['slo']['violations'])} violations). "
            f"Report: {output_path}"
        )
        return 0
    finally:
        server.shutdown()
        server.server_close()


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description='Campus Shopping Load & Chaos SLO Verification Harness')
    parser.add_argument('--base-url', default='http://127.0.0.1:8091', help='Java app base URL')
    parser.add_argument('--ai-base-url', default='http://127.0.0.1:8100', help='Python AI service base URL')
    parser.add_argument(
        '--scenario',
        default='mixed',
        help='Comma-separated scenarios: public-catalog, discovery-home, ai-health, observability-snapshot, mixed',
    )
    parser.add_argument('--concurrency', type=int, default=8, help='Concurrent worker threads (1..128)')
    parser.add_argument('--duration', type=float, default=10.0, help='Test duration in seconds')
    parser.add_argument('--rps', type=float, default=0.0, help='Target global RPS (0 = unthrottled)')
    parser.add_argument('--timeout', type=float, default=5.0, help='Per-request timeout seconds')
    parser.add_argument('--cookie', default='', help='Optional Cookie header for authenticated endpoints')
    parser.add_argument('--admin-username', default='', help='Optional admin username to login via CSRF+Session')
    parser.add_argument('--admin-password', default='', help='Optional admin password (prefer env/local prompt)')
    parser.add_argument(
        '--chaos-mode',
        choices=['none', 'traceparent-fuzz', 'burst-spike', 'upstream-timeout'],
        default='none',
        help='Optional chaos perturbation profile',
    )
    parser.add_argument('--slo-p95-ms', type=float, default=500.0, help='SLO P95 latency threshold in ms')
    parser.add_argument('--slo-p99-ms', type=float, default=1200.0, help='SLO P99 latency threshold in ms')
    parser.add_argument('--slo-max-error-rate', type=float, default=0.01, help='SLO maximum error rate (0.0..1.0)')
    parser.add_argument('--verify-traceparent', action='store_true', help='Require 100%% valid W3C traceparent response headers')
    parser.add_argument('--dry-run', action='store_true', help='Print execution plan without sending HTTP requests')
    parser.add_argument('--self-test', action='store_true', help='Run isolated local HTTP server self-test')
    parser.add_argument('--output', type=Path, default=None, help='JSON report output path (defaults under var/verify/)')
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.self_test:
        return run_self_test(args.output or SELF_TEST_OUTPUT)

    if args.concurrency < 1 or args.concurrency > 128:
        print('[FAIL] --concurrency must be between 1 and 128', file=sys.stderr)
        return 1
    if args.duration <= 0:
        print('[FAIL] --duration must be > 0', file=sys.stderr)
        return 1

    scenarios = [s.strip() for s in args.scenario.split(',') if s.strip()]
    targets = build_targets(scenarios, args.base_url, args.ai_base_url)

    if args.dry_run:
        plan = {
            'mode': 'DRY_RUN',
            'baseUrl': args.base_url,
            'aiBaseUrl': args.ai_base_url,
            'concurrency': args.concurrency,
            'durationSec': args.duration,
            'targetRps': args.rps,
            'chaosMode': args.chaos_mode,
            'targets': [{'scenario': t.scenario, 'method': t.method, 'url': t.url, 'weight': t.weight} for t in targets],
            'slo': {
                'p95MsThreshold': args.slo_p95_ms,
                'p99MsThreshold': args.slo_p99_ms,
                'maxErrorRateThreshold': args.slo_max_error_rate,
                'verifyTraceparent': args.verify_traceparent,
            },
            'output': str(args.output or DEFAULT_OUTPUT),
        }
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        return 0

    cookie_header = args.cookie.strip() or None
    if not cookie_header and args.admin_username and args.admin_password:
        cookie_header = login_admin_cookie(args.base_url, args.admin_username, args.admin_password, args.timeout)

    report = run_benchmark(
        targets=targets,
        concurrency=args.concurrency,
        duration_sec=args.duration,
        target_rps=args.rps,
        timeout=args.timeout,
        cookie_header=cookie_header,
        chaos_mode=args.chaos_mode,
        slo_p95_ms=args.slo_p95_ms,
        slo_p99_ms=args.slo_p99_ms,
        slo_max_error_rate=args.slo_max_error_rate,
        verify_traceparent=args.verify_traceparent,
    )
    out = args.output or DEFAULT_OUTPUT
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report['slo']['passed'] else 2


if __name__ == '__main__':
    raise SystemExit(main())
