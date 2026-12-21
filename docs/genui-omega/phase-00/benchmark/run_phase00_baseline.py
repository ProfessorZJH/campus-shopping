#!/usr/bin/env python3
"""Project GenUI Ω · Phase 00 可复现真实全链路基线评测脚本。

运行架构（零业务库污染、零 Mock 模型）：
1. 启动全新临时隔离 MySQL 8.0 实例（随机回环端口，严禁连接现有 3306）。
2. 初始化完整 schema.sql，通过真实 HTTP 接口灌入 4 家校内门店、22 款发布商品（42+ SKU）、公开/内部知识文档与买家账号。
3. 启动真实 Python FastAPI（VECTOR_BACKEND=exact）与真实 Java Spring Boot（campus-shopping-app.jar）。
4. 通过真实 SSE POST /api/v1/ai/chat/stream 执行 36 项校园导购任务（覆盖全部 10 类场景 + 真实提案确认加购 + 真实建单 + 个人订单查询 + 历史持久化回读）。
5. 额外执行 6 态可观测性验证（真实成功、GenUI 解析、供应商失败降级、用户主动取消、历史回读一致性）。
6. 输出脱敏 JSON 原始指标（零 API Key、零 Cookie、零敏感日志）。

用法：
  python docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider deepseek
  python docs/genui-omega/phase-00/benchmark/run_phase00_baseline.py --provider gemini --subset 8
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

import httpx
import pymysql

ROOT = Path(__file__).resolve().parents[4]
BENCH_DIR = Path(__file__).resolve().parent
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))
from phase00_evaluator import COMPONENT_AUTHORITY_SPEC, evaluate_task, verify_authoritative_facts
FLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def load_env_file(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for raw in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
                v = v[1:-1]
            values[k] = v
    return values


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def find_mysqld() -> Path:
    candidates = [
        shutil.which("mysqld"),
        r"D:\develop\mysql-8.0.31-winx64\bin\mysqld.exe",
        r"C:\Program Files\MySQL\MySQL Server 8.0\bin\mysqld.exe",
    ]
    for c in candidates:
        if c and Path(c).exists():
            return Path(c)
    raise RuntimeError("未找到本机 mysqld 二进制文件")


def wait_tcp(port: int, proc: subprocess.Popen, timeout: float = 45.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"进程提前退出 exit={proc.returncode}")
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return
        except OSError:
            time.sleep(0.25)
    raise TimeoutError(f"等待端口 {port} 超时")


def wait_http(url: str, proc: subprocess.Popen, timeout: float = 90.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"服务启动失败 url={url} exit={proc.returncode}")
        try:
            with httpx.Client(timeout=3.0, trust_env=False) as cli:
                resp = cli.get(url)
                if resp.status_code < 500:
                    return
        except Exception:
            pass
        time.sleep(0.4)
    raise TimeoutError(f"等待服务就绪超时: {url}")


def execute_sql_script(cursor, content: str) -> None:
    sql = "\n".join(line for line in content.splitlines() if not line.lstrip().startswith("--"))
    for stmt in sql.split(";"):
        if stmt.strip():
            cursor.execute(stmt)
            while cursor.nextset():
                pass


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    k = (len(s) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(float(s[int(k)]), 1)
    return round(float(s[f] * (c - k) + s[c] * (k - f)), 1)


def summarize_series(values: list[float]) -> dict[str, float | int | None]:
    if not values:
        return {"count": 0, "min": None, "mean": None, "p50": None, "p95": None, "p99": None, "max": None}
    return {
        "count": len(values),
        "min": round(min(values), 1),
        "mean": round(sum(values) / len(values), 1),
        "p50": percentile(values, 50),
        "p95": percentile(values, 95),
        "p99": percentile(values, 99),
        "max": round(max(values), 1),
    }


def stop_proc(proc: subprocess.Popen | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
    else:
        proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


class BuyerSession:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.client = httpx.Client(base_url=self.base_url, timeout=110.0, trust_env=False)
        self.csrf_header = "X-CSRF-TOKEN"
        self.csrf_token = ""

    def close(self) -> None:
        self.client.close()

    def refresh_csrf(self) -> None:
        r = self.client.get("/api/v1/auth/csrf")
        r.raise_for_status()
        data = r.json()["data"]
        self.csrf_header = data["headerName"]
        self.csrf_token = data["token"]

    def post_json(self, path: str, body: dict, *, idempotency_key: str | None = None) -> dict:
        if not self.csrf_token:
            self.refresh_csrf()
        headers = {self.csrf_header: self.csrf_token}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        r = self.client.post(path, json=body, headers=headers)
        if r.status_code == 403:
            self.refresh_csrf()
            headers[self.csrf_header] = self.csrf_token
            r = self.client.post(path, json=body, headers=headers)
        r.raise_for_status()
        return r.json()

    def get_json(self, path: str) -> dict:
        r = self.client.get(path)
        r.raise_for_status()
        return r.json()

    def register_and_login(self, username: str, password: str, display_name: str) -> None:
        self.refresh_csrf()
        self.post_json("/api/v1/auth/register", {"username": username, "password": password, "displayName": display_name})
        self.post_json("/api/v1/auth/login", {"username": username, "password": password})
        self.refresh_csrf()

    def stream_chat(
        self,
        question: str,
        *,
        conversation_id: str | None = None,
        ui_state: dict | None = None,
        cancel_after_first_event: bool = False,
    ) -> dict:
        if not self.csrf_token:
            self.refresh_csrf()
        payload: dict = {"question": question}
        if conversation_id:
            payload["conversationId"] = conversation_id
        if ui_state:
            payload["uiState"] = ui_state
        headers = {self.csrf_header: self.csrf_token, "Accept": "text/event-stream"}

        t0 = time.perf_counter()
        ttft_ms: float | None = None
        first_ui_ms: float | None = None
        first_ui_block_ms: float | None = None
        first_preview_ms: float | None = None
        completed_ms: float | None = None
        events: list[str] = []
        reset_reasons: list[str] = []
        dropped_stream_blocks = 0
        completed_data: dict | None = None
        terminal_event: str | None = None
        error_code: str | None = None
        conv_id: str | None = conversation_id
        cancel_triggered = False

        with self.client.stream("POST", "/api/v1/ai/chat/stream", json=payload, headers=headers) as resp:
            http_status = resp.status_code
            if http_status >= 400:
                body_text = resp.read().decode("utf-8", errors="replace")[:300]
                return {
                    "httpStatus": http_status,
                    "error": f"HTTP_{http_status}",
                    "bodyPreview": body_text,
                    "totalMs": round((time.perf_counter() - t0) * 1000.0, 1),
                }
            cur_event = ""
            data_lines: list[str] = []
            for raw_line in resp.iter_lines():
                line = raw_line.rstrip("\r")
                if not line:
                    if cur_event and data_lines:
                        raw_json = "\n".join(data_lines)
                        try:
                            env = json.loads(raw_json)
                        except json.JSONDecodeError:
                            env = {}
                        now_ms = round((time.perf_counter() - t0) * 1000.0, 1)
                        events.append(cur_event)
                        if env.get("conversationId"):
                            conv_id = env["conversationId"]
                        ev_data = env.get("data") if isinstance(env.get("data"), dict) else {}

                        if cancel_after_first_event and not cancel_triggered and conv_id and cur_event in ("started", "stage"):
                            cancel_triggered = True
                            def _fire_cancel(cid: str) -> None:
                                try:
                                    self.post_json(f"/api/v1/ai/conversations/{cid}/turn/cancel", {})
                                except Exception:
                                    pass
                            threading.Thread(target=_fire_cancel, args=(conv_id,), daemon=True).start()

                        if cur_event in ("delta", "block_delta"):
                            txt = ev_data.get("text") if isinstance(ev_data, dict) else ""
                            if txt and ttft_ms is None:
                                ttft_ms = now_ms
                        elif cur_event == "proposal_preview":
                            if first_preview_ms is None:
                                first_preview_ms = now_ms
                            if first_ui_ms is None:
                                first_ui_ms = now_ms
                        elif cur_event == "ui_block":
                            if first_ui_block_ms is None:
                                first_ui_block_ms = now_ms
                            if first_ui_ms is None:
                                first_ui_ms = now_ms
                        elif cur_event == "block_end":
                            if ev_data.get("status") == "dropped":
                                dropped_stream_blocks += 1
                        elif cur_event == "reset":
                            reset_reasons.append(str(ev_data.get("reason") or "RESET"))
                        elif cur_event == "completed":
                            terminal_event = "completed"
                            completed_ms = now_ms
                            completed_data = ev_data
                        elif cur_event == "cancelled":
                            terminal_event = "cancelled"
                            completed_ms = now_ms
                            error_code = env.get("errorCode")
                        elif cur_event in ("error", "failed"):
                            terminal_event = cur_event
                            completed_ms = now_ms
                            error_code = env.get("errorCode")
                    cur_event = ""
                    data_lines = []
                    continue
                if line.startswith("event:"):
                    cur_event = line[6:].strip()
                elif line.startswith("data:"):
                    val = line[5:]
                    data_lines.append(val[1:] if val.startswith(" ") else val)

        total_ms = completed_ms if completed_ms is not None else round((time.perf_counter() - t0) * 1000.0, 1)
        return {
            "httpStatus": http_status,
            "conversationId": conv_id,
            "terminalEvent": terminal_event,
            "errorCode": error_code,
            "ttftMs": ttft_ms,
            "firstPreviewMs": first_preview_ms,
            "firstUiBlockMs": first_ui_block_ms,
            "firstUiMs": first_ui_ms,
            "totalMs": total_ms,
            "eventCount": len(events),
            "eventTypes": sorted(set(events)),
            "resetReasons": reset_reasons,
            "droppedStreamBlocks": dropped_stream_blocks,
            "completed": completed_data,
        }


def fetch_authoritative_catalog(conn) -> dict[str, dict]:
    sku_map: dict[str, dict] = {}
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT s.id, s.product_id, p.merchant_id, m.name, COALESCE(st.name, ''), m.status,
                   p.title, p.description, p.category_code, s.spec_key, s.price_cent,
                   s.status, p.status, COALESCE(i.on_hand - i.reserved, 0) AS available,
                   COALESCE(CAST(p.attributes_json AS CHAR), '')
            FROM cat_sku s
            JOIN cat_product p ON p.id = s.product_id
            JOIN mer_merchant m ON m.id = p.merchant_id
            LEFT JOIN mer_store st ON st.merchant_id = p.merchant_id
            LEFT JOIN inv_stock_balance i ON i.sku_id = s.id
            """
        )
        for row in cur.fetchall():
            sku_map[row[0]] = {
                "skuId": row[0],
                "productId": row[1],
                "merchantId": row[2],
                "merchantName": row[3] or "",
                "storeName": row[4] or "",
                "merchantStatus": row[5] or "ACTIVE",
                "title": row[6] or "",
                "description": row[7] or "",
                "categoryCode": row[8] or "",
                "specKey": row[9] or "",
                "priceCent": int(row[10]),
                "skuStatus": row[11],
                "productStatus": row[12],
                "available": int(row[13]),
                "attributesText": row[14] or "",
            }
    return sku_map


def fetch_public_document_ids(conn) -> set[str]:
    doc_ids: set[str] = set()
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT d.id
            FROM ai_document d
            JOIN ai_knowledge_base b ON b.id = d.base_id
            WHERE b.visibility = 'PUBLIC'
            """
        )
        for row in cur.fetchall():
            if row and row[0]:
                doc_ids.add(str(row[0]))
    return doc_ids


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", choices=["deepseek", "gemini"], default="deepseek")
    parser.add_argument("--model", default="", help="覆盖模型名称（默认 deepseek-chat 或 gemini-3.5-flash-lite）")
    parser.add_argument("--subset", type=int, default=0, help="仅运行前 N 项代表性任务（0 表示运行全部 36 项）")
    parser.add_argument("--env-file", default=str(ROOT / ".env"))
    parser.add_argument("--output", default="")
    args = parser.parse_args()

    env_file = load_env_file(Path(args.env_file))
    if args.provider == "deepseek":
        llm_url = env_file.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
        llm_key = env_file.get("LLM_API_KEY", "")
        llm_model = args.model or env_file.get("LLM_MODEL", "deepseek-chat")
        llm_proxy = env_file.get("LLM_PROXY", "")
    else:
        llm_url = env_file.get("EMBEDDING_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai")
        llm_key = env_file.get("GEMINI_API_KEY", "") or env_file.get("EMBEDDING_API_KEY", "")
        llm_model = args.model or "gemini-3.5-flash-lite"
        llm_proxy = env_file.get("LLM_PROXY", "") or env_file.get("EMBEDDING_PROXY", "")

    if not llm_key:
        print(f"ERROR: 缺少 {args.provider} 真实 API Key，拒绝使用 Mock 冒充真实验收。", file=sys.stderr)
        return 2

    jar_path = ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar"
    if not jar_path.exists():
        print(f"ERROR: 未找到可执行 JAR：{jar_path}，请先执行 mvnw package。", file=sys.stderr)
        return 2

    tasks = json.loads((BENCH_DIR / "tasks_36.json").read_text(encoding="utf-8"))
    if args.subset > 0:
        # 挑选覆盖不同场景的代表性子集（单品、对比、预算、同店多条件、换款、组合、无结果、加购）
        pick_ids = ["T01", "T05", "T09", "T13", "T20", "T24", "T31", "T34"][: args.subset]
        tasks = [t for t in tasks if t["id"] in pick_ids]

    out_path = Path(args.output) if args.output else (
        BENCH_DIR / (f"results_{args.provider}_{len(tasks)}_v2.json")
    )

    mysqld = find_mysqld()
    workspace = Path(tempfile.mkdtemp(prefix=f"campus-p00-{args.provider}-"))
    mysql_data = workspace / "mysql-data"
    mysql_port = free_port()
    ai_port = free_port()
    java_port = free_port()
    ai_service_key = "p00-bench-service-key-" + secrets.token_hex(16)
    admin_user = "p00_admin"
    admin_pwd = "P00Admin!" + secrets.token_hex(8)

    procs: list[subprocess.Popen] = []
    log_files = []
    db_conn = None
    buyer: BuyerSession | None = None

    try:
        # 1. Boot isolated temporary MySQL 8.0
        print(f"[1/5] Booting isolated MySQL 8.0 on 127.0.0.1:{mysql_port} ...", flush=True)
        init_cmd = [str(mysqld), "--initialize-insecure", f"--datadir={mysql_data}"]
        subprocess.run(init_cmd, check=True, capture_output=True, creationflags=FLAGS)
        mysql_log = (workspace / "mysqld.log").open("wb")
        log_files.append(mysql_log)
        mysql_proc = subprocess.Popen(
            [
                str(mysqld),
                f"--datadir={mysql_data}",
                f"--port={mysql_port}",
                "--bind-address=127.0.0.1",
                "--mysqlx=0",
                "--default-authentication-plugin=mysql_native_password",
            ],
            stdout=mysql_log,
            stderr=subprocess.STDOUT,
            creationflags=FLAGS,
        )
        procs.append(mysql_proc)
        wait_tcp(mysql_port, mysql_proc, timeout=45.0)

        db_conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", charset="utf8mb4", autocommit=True)
        schema_sql = (ROOT / "campus-shopping-app" / "src" / "main" / "resources" / "schema.sql").read_text(encoding="utf-8")
        with db_conn.cursor() as cur:
            cur.execute("CREATE DATABASE campus_p00_bench CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci")
            cur.execute("USE campus_p00_bench")
            execute_sql_script(cur, schema_sql)
            # Create read-only projection user for Python VECTOR_BACKEND=exact
            ro_pwd = "ro_" + secrets.token_hex(10)
            cur.execute(f"CREATE USER 'campus_ai_ro'@'127.0.0.1' IDENTIFIED BY '{ro_pwd}'")
            cur.execute("GRANT SELECT ON campus_p00_bench.ai_product_vector TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("GRANT SELECT ON campus_p00_bench.ai_knowledge_chunk TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("GRANT SELECT ON campus_p00_bench.ai_vector_index_meta TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("FLUSH PRIVILEGES")

        # 2. Boot real Python FastAPI with real LLM provider
        print(f"[2/5] Booting real Python FastAPI on 127.0.0.1:{ai_port} (provider={args.provider}, model={llm_model}) ...", flush=True)
        ai_env = os.environ.copy()
        ai_env.update(
            AI_SERVICE_KEY=ai_service_key,
            VECTOR_BACKEND="exact",
            REDIS_ENABLED="false",
            REDIS_ADDRESS="",
            AI_REDIS_URL="",
            LLM_BASE_URL=llm_url,
            LLM_API_KEY=llm_key,
            LLM_MODEL=llm_model,
            LLM_PROXY=llm_proxy,
            LLM_TIMEOUT_SECONDS="60",
            EMBEDDING_BASE_URL="",
            EMBEDDING_API_KEY="",
            EMBEDDING_MODEL="",
            MILVUS_URI="",
            MILVUS_TOKEN="",
            AI_MYSQL_RO_HOST="127.0.0.1",
            AI_MYSQL_RO_PORT=str(mysql_port),
            AI_MYSQL_RO_DB="campus_p00_bench",
            AI_MYSQL_RO_USER="campus_ai_ro",
            AI_MYSQL_RO_PASSWORD=ro_pwd,
            AI_MYSQL_RO_SSL_MODE="DISABLED",
        )
        ai_log = (workspace / "ai-service.log").open("wb")
        log_files.append(ai_log)
        ai_proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-m", "uvicorn", "app.main:create_app", "--factory", "--host", "127.0.0.1", "--port", str(ai_port)],
            cwd=ROOT / "ai-service",
            env=ai_env,
            stdout=ai_log,
            stderr=subprocess.STDOUT,
            creationflags=FLAGS,
        )
        procs.append(ai_proc)
        wait_http(f"http://127.0.0.1:{ai_port}/health", ai_proc, timeout=45.0)

        # 3. Boot real Java Spring Boot connected to isolated MySQL + real FastAPI
        print(f"[3/5] Booting real Java Spring Boot on 127.0.0.1:{java_port} ...", flush=True)
        java_env = os.environ.copy()
        java_env.update(
            APP_PORT=str(java_port),
            DB_URL=f"jdbc:mysql://127.0.0.1:{mysql_port}/campus_p00_bench?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC&characterEncoding=utf8",
            DB_USERNAME="root",
            DB_PASSWORD="",
            DB_INIT_MODE="never",
            AI_SERVICE_URL=f"http://127.0.0.1:{ai_port}",
            AI_SERVICE_KEY=ai_service_key,
            REDIS_ENABLED="false",
            REDIS_ADDRESS="",
            REDIS_SECURITY_ADDRESS="",
            CAMPUS_SECURITY_RATE_LIMIT_ENABLED="false",
            BOOTSTRAP_ADMIN="true",
            ADMIN_USERNAME=admin_user,
            ADMIN_PASSWORD=admin_pwd,
            SESSION_COOKIE_SECURE="false",
            IMAGE_PROVIDER="LOCAL",
            UPLOAD_DIR=str(workspace / "uploads"),
            VECTOR_SYNC_ENABLED="false",
        )
        java_log = (workspace / "java-app.log").open("wb")
        log_files.append(java_log)
        java_proc = subprocess.Popen(
            [
                shutil.which("java") or "java",
                "-jar",
                str(jar_path),
                "--spring.profiles.active=dev",
                "--server.address=127.0.0.1",
                f"--server.port={java_port}",
                "--campus.security.rate-limit-enabled=false",
                "--campus.bootstrap.enabled=true",
                f"--campus.bootstrap.username={admin_user}",
                f"--campus.bootstrap.password={admin_pwd}",
            ],
            cwd=ROOT,
            env=java_env,
            stdout=java_log,
            stderr=subprocess.STDOUT,
            creationflags=FLAGS,
        )
        procs.append(java_proc)
        base_url = f"http://127.0.0.1:{java_port}"
        wait_http(f"{base_url}/api/v1/categories", java_proc, timeout=90.0)
        for _ in range(40):
            with db_conn.cursor() as cur:
                cur.execute("SELECT COUNT(*) FROM campus_p00_bench.iam_platform_role")
                if cur.fetchone()[0] >= 1:
                    break
            time.sleep(0.25)

        # 4. Seed realistic campus showcase data via real HTTP APIs
        print("[4/5] Seeding 4 campus stores, 22 products (42+ SKUs), knowledge docs, and buyer via real HTTP ...", flush=True)
        spec = importlib.util.spec_from_file_location("seed_campus_showcase", ROOT / "scripts" / "seed-campus-showcase.py")
        seed_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(seed_mod)
        # Wave 4 (ADR-027) returns HTTP 201/204 for resource creation/no-content endpoints; adapt seed_showcase's legacy default status=200.
        orig_seed_call = seed_mod.smoke_mod.Client.call
        def _wave4_seed_call(self, method, path, body=None, key=None, code="0000", status=200):
            eff_status = (200, 201, 204) if status == 200 else status
            return orig_seed_call(self, method, path, body=body, key=key, code=code, status=eff_status)
        seed_mod.smoke_mod.Client.call = _wave4_seed_call
        seed_summary = seed_mod.seed_showcase(base_url, admin_user, admin_pwd)
        auth_catalog = fetch_authoritative_catalog(db_conn)
        allowed_public_doc_ids = fetch_public_document_ids(db_conn)
        published_skus = [
            v for v in auth_catalog.values()
            if v["skuStatus"] == "ACTIVE" and v["productStatus"] == "PUBLISHED" and v["merchantStatus"] == "ACTIVE"
        ]
        print(f"      Seeded {len(published_skus)} active published SKUs across 4 stores ({len(allowed_public_doc_ids)} public docs).", flush=True)

        buyer = BuyerSession(base_url)
        buyer.register_and_login(f"p00_buyer_{secrets.token_hex(4)}", "BenchPass!" + secrets.token_hex(6), "Phase00 评测买家")

        # 5. Execute all tasks sequentially through real SSE endpoint
        print(f"[5/5] Executing {len(tasks)} real end-to-end tasks against {args.provider} ({llm_model}) ...", flush=True)
        task_results: list[dict] = []
        all_llm_ttft: list[float] = []
        all_llm_first_preview: list[float] = []
        all_llm_first_ui_block: list[float] = []
        all_llm_first_ui_event: list[float] = []
        all_llm_total: list[float] = []
        cold_totals: list[float] = []
        warm_totals: list[float] = []
        commerce_action_ms: list[float] = []

        # P1-04 complete call & usage counters
        total_llm_calls = 0
        total_primary_llm_calls = 0
        total_aux_llm_calls = 0
        total_upstream_http_reqs = 0
        total_retries = 0
        total_succeeded_calls = 0
        total_failed_calls = 0
        total_usage_missing_calls = 0
        total_prompt_tokens = 0
        total_completion_tokens = 0
        total_reasoning_tokens = 0
        total_tokens_sum = 0
        any_reasoning_tokens = False
        usage_status_counts: dict[str, int] = {}

        # P1-01 five separated metric counters
        protocol_ok_tasks = 0
        real_llm_expected_turns = 0
        real_llm_succeeded_turns = 0
        genui_ok_turns = 0
        genui_partial_turns = 0
        genui_fallback_turns = 0
        genui_llm_turns = 0
        business_ok_tasks = 0
        completed_tasks = 0
        authoritative_ok_tasks = 0
        failure_category_counts: dict[str, int] = {}

        # P1-02 authoritative fact counters
        checked_skus_sum = 0
        valid_skus_sum = 0
        tradable_skus_sum = 0
        price_mismatch_sum = 0
        stock_mismatch_sum = 0
        quantity_violation_sum = 0
        status_violation_sum = 0
        aggregate_mismatch_sum = 0
        unknown_component_sum = 0
        citation_violation_sum = 0

        fallback_turns = 0
        error_turns = 0
        history_roundtrip_verified = 0

        for idx, task in enumerate(tasks, 1):
            conv_id: str | None = None
            last_proposal: dict | None = None
            turn_records: list[dict] = []
            turn_completed_payloads: list[dict | None] = []

            for t_idx, turn in enumerate(task["turns"]):
                ui_state = None
                if turn.get("useCanvasQty") and isinstance(last_proposal, dict) and last_proposal.get("items"):
                    qty = int(turn["useCanvasQty"])
                    sids = [it["skuId"] for it in last_proposal["items"][:2]]
                    ui_state = {
                        "selectedSkuIds": sids,
                        "itemQuantities": {sid: qty for sid in sids},
                        "activeCanvasTab": "proposal",
                    }
                res = buyer.stream_chat(turn["question"], conversation_id=conv_id, ui_state=ui_state)
                if res.get("conversationId"):
                    conv_id = res["conversationId"]
                comp = res.get("completed") if isinstance(res.get("completed"), dict) else {}
                turn_completed_payloads.append(comp if comp else None)
                diag = comp.get("diagnostics") if isinstance(comp.get("diagnostics"), dict) else {}
                mode = comp.get("mode")
                ans_source = diag.get("answerSource")
                parse_status = diag.get("genUiParseStatus")
                last_proposal = comp.get("proposal") if isinstance(comp.get("proposal"), dict) else last_proposal

                auth_check = verify_authoritative_facts(comp, auth_catalog, allowed_public_doc_ids=allowed_public_doc_ids)
                checked_skus_sum += auth_check["checkedSkus"]
                valid_skus_sum += auth_check["validSkus"]
                tradable_skus_sum += auth_check["tradableSkus"]
                price_mismatch_sum += auth_check["priceMismatches"]
                stock_mismatch_sum += auth_check["stockMismatches"]
                quantity_violation_sum += auth_check["quantityViolations"]
                status_violation_sum += auth_check["statusViolations"]
                aggregate_mismatch_sum += auth_check["aggregateMismatches"]
                unknown_component_sum += auth_check["unknownComponentViolations"]
                citation_violation_sum += auth_check["citationViolations"]

                if res.get("terminalEvent") != "completed":
                    error_turns += 1
                if mode == "LOCAL_FALLBACK" or ans_source == "LOCAL_FALLBACK":
                    fallback_turns += 1

                calls = int(diag.get("llmCalls") or 0)
                p_calls = int(diag.get("primaryLlmCalls") if diag.get("primaryLlmCalls") is not None else calls)
                a_calls = int(diag.get("auxLlmCalls") or 0)
                total_llm_calls += calls
                total_primary_llm_calls += p_calls
                total_aux_llm_calls += a_calls
                total_upstream_http_reqs += int(diag.get("upstreamHttpRequests") if diag.get("upstreamHttpRequests") is not None else calls)
                total_retries += int(diag.get("retryCount") or 0)
                total_succeeded_calls += int(diag.get("succeededCalls") if diag.get("succeededCalls") is not None else (calls if mode == "LLM" else 0))
                total_failed_calls += int(diag.get("failedCalls") or 0)
                total_usage_missing_calls += int(diag.get("usageMissingCalls") or 0)
                u_status = str(diag.get("usageStatus") or "NOT_APPLICABLE")
                usage_status_counts[u_status] = usage_status_counts.get(u_status, 0) + 1
                if diag.get("promptTokens") is not None:
                    total_prompt_tokens += int(diag["promptTokens"])
                if diag.get("completionTokens") is not None:
                    total_completion_tokens += int(diag["completionTokens"])
                if diag.get("reasoningTokens") is not None:
                    any_reasoning_tokens = True
                    total_reasoning_tokens += int(diag["reasoningTokens"])
                if diag.get("totalTokens") is not None:
                    total_tokens_sum += int(diag["totalTokens"])

                if task.get("expectLlm") and turn.get("expectLlm", True):
                    real_llm_expected_turns += 1
                    if mode == "LLM" and ans_source in ("REAL_LLM", "REAL_LLM_PARSE_FALLBACK") and p_calls >= 1:
                        real_llm_succeeded_turns += 1
                        genui_llm_turns += 1
                        if parse_status == "OK":
                            genui_ok_turns += 1
                        elif parse_status == "PARTIAL_DROPPED":
                            genui_partial_turns += 1
                        elif parse_status == "FALLBACK_BLOCKS":
                            genui_fallback_turns += 1
                        if res.get("ttftMs") is not None:
                            all_llm_ttft.append(float(res["ttftMs"]))
                        if res.get("firstPreviewMs") is not None:
                            all_llm_first_preview.append(float(res["firstPreviewMs"]))
                        if res.get("firstUiBlockMs") is not None:
                            all_llm_first_ui_block.append(float(res["firstUiBlockMs"]))
                        if res.get("firstUiMs") is not None:
                            all_llm_first_ui_event.append(float(res["firstUiMs"]))
                        all_llm_total.append(float(res["totalMs"]))
                        if task.get("cold") and t_idx == 0:
                            cold_totals.append(float(res["totalMs"]))
                        else:
                            warm_totals.append(float(res["totalMs"]))

                turn_records.append(
                    {
                        "turnIndex": t_idx,
                        "question": turn["question"],
                        "terminalEvent": res.get("terminalEvent"),
                        "timeToFirstTextDeltaMs": res.get("ttftMs"),
                        "timeToFirstPreviewEventMs": res.get("firstPreviewMs"),
                        "timeToFirstGenUiBlockMs": res.get("firstUiBlockMs"),
                        "firstUiEventMs": res.get("firstUiMs"),
                        "fullResponseMs": res.get("totalMs"),
                        "mode": mode,
                        "warning": comp.get("warning") or "",
                        "diagnostics": diag,
                        "resetReasons": res.get("resetReasons"),
                        "droppedStreamBlocks": res.get("droppedStreamBlocks"),
                        "proposalItemCount": len((comp.get("proposal") or {}).get("items") or []),
                        "proposalTotalCent": sum(
                            int(i.get("priceCent", 0)) * int(i.get("quantity", 1))
                            for i in ((comp.get("proposal") or {}).get("items") or [])
                        ),
                        "blockComponents": [
                            b.get("component") for b in (comp.get("blocks") or []) if b.get("kind") == "ui"
                        ],
                        "authCheck": auth_check,
                    }
                )

            # Real commerce action verification (proposal confirm -> cart -> optional checkout)
            commerce_meta = None
            commerce_ok = True
            if task.get("confirmToCart"):
                if isinstance(last_proposal, dict) and last_proposal.get("id") and last_proposal.get("items"):
                    try:
                        t_c0 = time.perf_counter()
                        sku_ids = [it["skuId"] for it in last_proposal["items"]]
                        buyer.post_json(
                            f"/api/v1/ai/proposals/{last_proposal['id']}/confirm",
                            {"selectedSkuIds": sku_ids},
                        )
                        confirm_ms = round((time.perf_counter() - t_c0) * 1000.0, 1)
                        commerce_action_ms.append(confirm_ms)
                        cart_resp = buyer.get_json("/api/v1/cart")
                        cart_items = cart_resp.get("data") or []
                        cart_skus = {c["skuId"] for c in cart_items}
                        if not set(sku_ids).issubset(cart_skus):
                            commerce_ok = False
                        commerce_meta = {"proposalId": last_proposal["id"], "confirmMs": confirm_ms, "cartItemCount": len(cart_items)}
                        if task.get("createOrder"):
                            first_item = next((c for c in cart_items if c["skuId"] in set(sku_ids)), None)
                            if first_item is not None:
                                merchant_id = first_item["merchantId"]
                                checkout_items = [
                                    {
                                        "skuId": c["skuId"],
                                        "quantity": int(c["quantity"]),
                                        "expectedPriceCent": int(c["priceCent"]),
                                        "expectedVersion": int(c["quoteVersion"]),
                                    }
                                    for c in cart_items
                                    if c["merchantId"] == merchant_id and c["skuId"] in set(sku_ids)
                                ]
                                t_o0 = time.perf_counter()
                                order_resp = buyer.post_json(
                                    "/api/v1/orders",
                                    {
                                        "merchantId": merchant_id,
                                        "items": checkout_items,
                                        "buyerRemark": "Phase 00.1 benchmark checkout",
                                    },
                                    idempotency_key=uuid.uuid4().hex,
                                )
                                order_ms = round((time.perf_counter() - t_o0) * 1000.0, 1)
                                commerce_action_ms.append(order_ms)
                                created_order = order_resp.get("data")
                                commerce_meta["orderMs"] = order_ms
                                commerce_meta["orderId"] = created_order.get("orderId") if isinstance(created_order, dict) else None
                                if not commerce_meta["orderId"]:
                                    commerce_ok = False
                            else:
                                commerce_ok = False
                    except Exception as c_exc:
                        commerce_ok = False
                        commerce_meta = {"error": type(c_exc).__name__, "detail": str(c_exc)[:200]}
                else:
                    commerce_ok = False
                    commerce_meta = {"error": "NO_PROPOSAL_TO_CONFIRM"}

            ev = evaluate_task(
                task,
                turn_completed_payloads,
                turn_records,
                auth_catalog,
                commerce_ok=commerce_ok,
                allowed_public_doc_ids=allowed_public_doc_ids,
            )
            # Refresh authoritative catalog snapshot AFTER evaluating current task (so order stock reservation applies to subsequent tasks)
            if task.get("createOrder") and commerce_ok:
                auth_catalog = fetch_authoritative_catalog(db_conn)
            if ev["protocolOk"]:
                protocol_ok_tasks += 1
            if ev["authoritativeOk"]:
                authoritative_ok_tasks += 1
            if ev["businessOk"]:
                business_ok_tasks += 1
            if ev["endToEndOk"]:
                completed_tasks += 1
            elif ev["failureCategory"]:
                fc = ev["failureCategory"]
                failure_category_counts[fc] = failure_category_counts.get(fc, 0) + 1

            # Verify history diagnostics roundtrip on MySQL persistence
            last_turn = turn_records[-1]
            history_checked = False
            if conv_id and (idx % 5 == 1 or task["category"] in ("commerce_action", "no_result_fallback")):
                hist_resp = buyer.get_json(f"/api/v1/ai/conversations/{conv_id}/messages")
                hist_msgs = hist_resp.get("data") or []
                assistant_hist = [m for m in hist_msgs if m.get("role") == "assistant"]
                if assistant_hist and isinstance(assistant_hist[-1].get("diagnostics"), dict):
                    h_diag = assistant_hist[-1]["diagnostics"]
                    if h_diag.get("answerSource") == last_turn["diagnostics"].get("answerSource"):
                        history_checked = True
                        history_roundtrip_verified += 1

            print(
                f"  [{idx:02d}/{len(tasks):02d}] {task['id']} ({task['category']}) "
                f"e2e={ev['endToEndOk']} biz={ev['businessOk']} auth={ev['authoritativeOk']} "
                f"src={last_turn['diagnostics'].get('answerSource')} parse={last_turn['diagnostics'].get('genUiParseStatus')} "
                f"ttft={last_turn['timeToFirstTextDeltaMs']}ms total={last_turn['fullResponseMs']}ms "
                f"tok={last_turn['diagnostics'].get('totalTokens')} calls={last_turn['diagnostics'].get('primaryLlmCalls')}+{last_turn['diagnostics'].get('auxLlmCalls')} "
                f"{('FAIL=' + str(ev['failureCategory'])) if not ev['endToEndOk'] else ''}",
                flush=True,
            )
            task_results.append(
                {
                    "id": task["id"],
                    "category": task["category"],
                    "cold": bool(task.get("cold")),
                    "passed": ev["endToEndOk"],
                    "evaluation": {
                        "protocolOk": ev["protocolOk"],
                        "realLlmOk": ev["realLlmOk"],
                        "authoritativeOk": ev["authoritativeOk"],
                        "businessOk": ev["businessOk"],
                        "endToEndOk": ev["endToEndOk"],
                        "modeFailures": ev["modeFailures"],
                        "businessFailures": ev["businessFailures"],
                        "failureCategory": ev["failureCategory"],
                        "failureDetail": ev["failureDetail"],
                    },
                    "historyDiagnosticsPersisted": history_checked,
                    "commerceAction": commerce_meta,
                    "turns": turn_records,
                }
            )

        # 6. Extra 6-State Live Verification Probes (Cancellation + Invalid Key Provider Fallback)
        print("Running 6-state live probes (User Cancel + Bad-Key Provider Fallback) ...", flush=True)
        cancel_res = buyer.stream_chat(
            "帮我详细对比无糖乌龙茶、冷泡茉莉绿茶、冰萃美式黑咖啡和生椰燕麦拿铁四款饮品的口感和适用场景",
            cancel_after_first_event=True,
        )
        bad_ai_port = free_port()
        bad_ai_env = ai_env.copy()
        bad_ai_env["LLM_API_KEY"] = "sk-invalid-phase00-probe-key-000000"
        bad_log = (workspace / "ai-badkey.log").open("wb")
        log_files.append(bad_log)
        bad_proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-m", "uvicorn", "app.main:create_app", "--factory", "--host", "127.0.0.1", "--port", str(bad_ai_port)],
            cwd=ROOT / "ai-service",
            env=bad_ai_env,
            stdout=bad_log,
            stderr=subprocess.STDOUT,
            creationflags=FLAGS,
        )
        procs.append(bad_proc)
        wait_http(f"http://127.0.0.1:{bad_ai_port}/health", bad_proc, timeout=30.0)
        with httpx.Client(base_url=f"http://127.0.0.1:{bad_ai_port}", timeout=30.0, trust_env=False, headers={"X-Service-Key": ai_service_key}) as bcli:
            bad_resp = bcli.post(
                "/v1/query",
                json={
                    "question": "推荐一瓶无糖乌龙茶",
                    "allowedDocumentIds": [],
                    "externalDocumentIds": [],
                    "offers": [
                        {
                            "skuId": published_skus[0]["skuId"],
                            "merchantId": published_skus[0]["merchantId"],
                            "title": published_skus[0]["title"],
                            "specKey": published_skus[0]["specKey"],
                            "description": "无糖乌龙茶",
                            "priceCent": published_skus[0]["priceCent"],
                            "available": published_skus[0]["available"],
                        }
                    ],
                    "history": [],
                    "streamBlocks": True,
                },
            )
            bad_probe = bad_resp.json()

        total_turns = sum(len(r["turns"]) for r in task_results)
        report = {
            "schemaVersion": "phase-00.1-v2",
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "scope": "Real isolated MySQL 8.0 + Real Java Spring Boot + Real Python FastAPI + Real Remote LLM Provider (Zero Mock LLM; Phase 00.1 semantic + schema-aware authoritative evaluator)",
            "environment": {
                "os": platform.platform(),
                "python": platform.python_version(),
                "cpu": platform.processor(),
                "provider": args.provider,
                "configuredModel": llm_model,
                "providerHost": httpx.URL(llm_url).host,
                "proxyUsed": bool(llm_proxy),
                "vectorBackend": "exact",
                "redisEnabled": False,
                "redisNote": "Isolated local benchmark disables Redis because no local redis-server binary is installed; Redis shared-state/security paths are separately verified by unit/CI suites.",
                "candidateSkuCount": len(published_skus),
                "merchantCount": 4,
                "publicDocCount": len(allowed_public_doc_ids),
                "taskCount": len(tasks),
                "turnCount": total_turns,
            },
            "statisticalCaveat": (
                f"Sample size N={len(all_llm_total)} real LLM turns (cold={len(cold_totals)}, warm={len(warm_totals)}). "
                "P95/P99 on small samples (N<100) are empirical order statistics sensitive to single network/provider tail spikes and should not be extrapolated as large-scale production SLA. "
                "SSE arrival latencies measure backend/network transport only; browser DOM render and interactive timings are measured separately in results_browser_interactions.json."
            ),
            "componentAuthoritySpec": COMPONENT_AUTHORITY_SPEC,
            "summary": {
                # P1-01 Five Strictly Separated Metrics
                "protocolExecutionSuccessRate": round(protocol_ok_tasks / max(1, len(tasks)), 4),
                "protocolOkTasks": protocol_ok_tasks,
                "realLlmCallSuccessRate": round(real_llm_succeeded_turns / max(1, real_llm_expected_turns), 4),
                "realLlmSucceededTurns": real_llm_succeeded_turns,
                "realLlmExpectedTurns": real_llm_expected_turns,
                "genUiGenerationSuccessRate": round(genui_ok_turns / max(1, genui_llm_turns), 4),
                "genUiOkTurns": genui_ok_turns,
                "genUiPartialDroppedTurns": genui_partial_turns,
                "genUiFallbackBlocksTurns": genui_fallback_turns,
                "genUiLlmTurns": genui_llm_turns,
                "businessRequirementSatisfactionRate": round(business_ok_tasks / max(1, len(tasks)), 4),
                "businessOkTasks": business_ok_tasks,
                "endToEndTaskCompletionRate": round(completed_tasks / max(1, len(tasks)), 4),
                "completedTasks": completed_tasks,
                "totalTasks": len(tasks),
                "totalTurns": total_turns,
                "failureCategoryCounts": failure_category_counts,
                # P1-04 Complete Model Call & Usage Accounting
                "llmCallAccounting": {
                    "primaryLlmCalls": total_primary_llm_calls,
                    "auxLlmCalls": total_aux_llm_calls,
                    "totalLogicalLlmCalls": total_llm_calls,
                    "upstreamHttpRequests": total_upstream_http_reqs,
                    "retryCount": total_retries,
                    "succeededCalls": total_succeeded_calls,
                    "failedCalls": total_failed_calls,
                    "usageMissingCalls": total_usage_missing_calls,
                    "usageStatusCounts": usage_status_counts,
                },
                "tokens": {
                    "promptTotal": total_prompt_tokens,
                    "completionTotal": total_completion_tokens,
                    "reasoningTotal": total_reasoning_tokens if any_reasoning_tokens else None,
                    "total": total_tokens_sum,
                    "meanPerLogicalCall": round(total_tokens_sum / max(1, total_succeeded_calls - total_usage_missing_calls), 1)
                    if (total_succeeded_calls - total_usage_missing_calls) > 0
                    else None,
                    "usageSource": "PROVIDER_USAGE" if total_tokens_sum > 0 else "UNKNOWN",
                },
                # P1-02 Authoritative Fact Closed-Loop
                "authoritativeFacts": {
                    "authoritativeOkTasks": authoritative_ok_tasks,
                    "checkedSkus": checked_skus_sum,
                    "validSkus": valid_skus_sum,
                    "tradableSkus": tradable_skus_sum,
                    "productReferenceValidityRate": round(valid_skus_sum / max(1, checked_skus_sum), 4),
                    "productTradabilityRate": round(tradable_skus_sum / max(1, checked_skus_sum), 4),
                    "priceMismatches": price_mismatch_sum,
                    "stockMismatches": stock_mismatch_sum,
                    "quantityViolations": quantity_violation_sum,
                    "statusViolations": status_violation_sum,
                    "aggregateMismatches": aggregate_mismatch_sum,
                    "unknownComponentViolations": unknown_component_sum,
                    "citationViolations": citation_violation_sum,
                },
                "fallbackRate": round(fallback_turns / max(1, total_turns), 4),
                "fallbackTurns": fallback_turns,
                "errorRate": round(error_turns / max(1, total_turns), 4),
                "errorTurns": error_turns,
                "historyDiagnosticsRoundtripVerified": history_roundtrip_verified,
                # P1-03 Accurately Named SSE Transport Latencies (Browser DOM render measured separately)
                "sseTransportLatencyMs": {
                    "timeToFirstTextDelta": summarize_series(all_llm_ttft),
                    "timeToFirstPreviewEvent": summarize_series(all_llm_first_preview),
                    "timeToFirstGenUiBlock": summarize_series(all_llm_first_ui_block),
                    "timeToFirstUiEvent_legacyFirstValidUi": summarize_series(all_llm_first_ui_event),
                    "fullResponseLatency": summarize_series(all_llm_total),
                    "coldFullResponseLatency": summarize_series(cold_totals),
                    "warmFullResponseLatency": summarize_series(warm_totals),
                    "commerceActionApiLatency": summarize_series(commerce_action_ms),
                },
            },
            "sixStateProbes": {
                "userCancelProbe": {
                    "terminalEvent": cancel_res.get("terminalEvent"),
                    "errorCode": cancel_res.get("errorCode"),
                    "totalMs": cancel_res.get("totalMs"),
                },
                "invalidKeyProviderFailureProbe": {
                    "mode": bad_probe.get("mode"),
                    "warning": bad_probe.get("warning"),
                    "diagnostics": bad_probe.get("diagnostics"),
                },
            },
            "tasks": task_results,
        }

        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"\nBenchmark finished! Saved sanitized report to {out_path}", flush=True)
        print(json.dumps(report["summary"], ensure_ascii=False, indent=2), flush=True)
        return 0
    finally:
        if buyer is not None:
            buyer.close()
        if db_conn is not None:
            try:
                db_conn.close()
            except Exception:
                pass
        for p in reversed(procs):
            stop_proc(p)
        for lf in log_files:
            try:
                lf.close()
            except Exception:
                pass
        shutil.rmtree(workspace, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
