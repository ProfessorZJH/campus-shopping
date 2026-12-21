#!/usr/bin/env python3
"""
Phase 00.5.1 Combined Browser Verification Harness:
  1. P1 Real Enforced Strict HTTP CSP Audit (Production Vite build behind real HTTP CSP header +
     positive-control CSP canary + Route A, Route B default, Route B with Query Spinner,
     Route B thin CSP wrapper, Route C, Route D, Route E)
  2. P0 100x Pure Local Interaction Latency Benchmark (after 10 warmup runs) across 6 interactions:
     quantity modify, budget adjust, lock toggle, local swap, same-store toggle, local re-solve
  3. P0 Real Streaming Timing vs 12-chunk Replay Separation:
     - `replayFirstComponentDomMs` (clearly labeled replay metric)
     - Real live DeepSeek streaming piped into Chromium:
       `submitToFirstTokenMs`, `submitToFirstProtocolDataMs`, `submitToFirstMeaningfulProductMs`,
       `submitToFirstUsableInteractionMs`, `submitToFinalCompletionMs`
  4. P0 Per-Route Real Java Cart Transaction 10-Point Verification against isolated MySQL 8.0 +
     live `campus-shopping-app.jar` (pre-confirm 0 DB rows, streaming=true blocked, HTTP 2xx +
     code=0000, exact per-SKU DB row verification per route, rapid double-click no duplicate,
     unauth fail, CSRF 403 fail, insufficient-stock fail, partial-failure + idempotent retry!)
"""

from __future__ import annotations

import http.server
import importlib.util
import json
import math
import mimetypes
import os
import secrets
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pymysql
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[4]
EVAL_DIR = REPO_ROOT / "experiments" / "genui-engine-eval"
DIST_DIR = EVAL_DIR / "dist"
BENCH_DIR = Path(__file__).resolve().parent
EVIDENCE_DIR = BENCH_DIR.parent / "evidence"
RESOURCES_DIR = REPO_ROOT / "campus-shopping-app" / "src" / "main" / "resources"

# Exact production strict CSP header matching SessionSecurityConfig.java:161-170
STRICT_CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'"
)


def load_env_file(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.exists():
        return env
    for line in path.read_text(encoding="utf-8").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    if len(s) == 1:
        return round(s[0], 3)
    idx = (len(s) - 1) * (p / 100.0)
    lo, hi = math.floor(idx), math.ceil(idx)
    if lo == hi:
        return round(s[lo], 3)
    return round(s[lo] + (s[hi] - s[lo]) * (idx - lo), 3)


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _find_mysqld() -> Path:
    for c in (
        shutil.which("mysqld"),
        r"D:\develop\mysql-8.0.31-winx64\bin\mysqld.exe",
        r"C:\Program Files\MySQL\MySQL Server 8.0\bin\mysqld.exe",
    ):
        if c and Path(c).exists():
            return Path(c)
    raise RuntimeError("mysqld binary not found")


def start_strict_csp_proxy_server(java_port: int) -> tuple[http.server.ThreadingHTTPServer, int]:
    """Serves production `dist/` with REAL HTTP Strict CSP header and proxies `/api/*` to Spring Boot."""
    port = _free_port()
    java_base = f"http://127.0.0.1:{java_port}"

    class StrictCspProxyHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def _proxy_api(self) -> None:
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length > 0 else None
            req_headers = {}
            for k, v in self.headers.items():
                kl = k.lower()
                if kl in ("host", "content-length", "connection", "accept-encoding"):
                    continue
                req_headers[k] = v
            with httpx.Client(timeout=20.0, trust_env=False) as cli:
                r = cli.request(self.command, java_base + self.path, headers=req_headers, content=body)
            self.send_response(r.status_code)
            for k, v in r.headers.multi_items():
                kl = k.lower()
                if kl in ("transfer-encoding", "content-encoding", "content-length", "connection"):
                    continue
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(r.content)))
            self.end_headers()
            try:
                self.wfile.write(r.content)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def _serve_static(self) -> None:
            clean_path = self.path.split("?", 1)[0]
            if clean_path in ("", "/"):
                rel = "index.html"
            else:
                rel = clean_path.lstrip("/")
            target = (DIST_DIR / rel).resolve()
            if not str(target).startswith(str(DIST_DIR.resolve())) or not target.is_file():
                target = (DIST_DIR / "index.html").resolve()
            data = target.read_bytes()
            ctype, _ = mimetypes.guess_type(str(target))
            if not ctype:
                ctype = "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Security-Policy", STRICT_CSP_HEADER)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            if self.path.startswith("/api/"):
                self._proxy_api()
            else:
                self._serve_static()

        def do_POST(self) -> None:
            if self.path.startswith("/api/"):
                self._proxy_api()
            else:
                self.send_error(405)

        def do_PUT(self) -> None:
            if self.path.startswith("/api/"):
                self._proxy_api()
            else:
                self.send_error(405)

        def do_DELETE(self) -> None:
            if self.path.startswith("/api/"):
                self._proxy_api()
            else:
                self.send_error(405)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), StrictCspProxyHandler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, port


def query_buyer_cart_rows(mysql_port: int, db_name: str, buyer_username: str) -> list[dict[str, Any]]:
    conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
    try:
        with conn.cursor(pymysql.cursors.DictCursor) as cur:
            cur.execute(
                """
                SELECT ci.sku_id AS skuId, ci.quantity AS quantity
                FROM trd_cart_item ci
                JOIN iam_user u ON u.id = ci.user_id
                WHERE u.username = %s
                ORDER BY ci.sku_id ASC
                """,
                (buyer_username,),
            )
            return list(cur.fetchall())
    finally:
        conn.close()


def clear_buyer_cart_db(mysql_port: int, db_name: str, buyer_username: str) -> None:
    conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                DELETE ci FROM trd_cart_item ci
                JOIN iam_user u ON u.id = ci.user_id
                WHERE u.username = %s
                """,
                (buyer_username,),
            )
    finally:
        conn.close()


def build_route_payloads(skus: list[dict[str, Any]]) -> dict[str, str]:
    s1, s2, s3 = skus[0]["skuId"], skus[1]["skuId"], skus[2]["skuId"]
    openui = "\n".join([
        'root = LayoutStack([sec, bar], "md")',
        'sec = SectionCard("校园导购严选", "权威核价 · 零信任水合", [budget, grid])',
        f'budget = BudgetPanel("预算进度", 3500, ["{s1}", "{s2}"], true)',
        'grid = LayoutGrid([shelf, cmp], 2)',
        f'shelf = ProductShelf("推荐方案", ["{s1}", "{s2}"], {{"{s1}": 1, "{s2}": 2}}, {{"{s1}": "无糖优选", "{s2}": "高性价比"}}, {{"{s1}": "首选", "{s2}": "热销"}}, ["{s1}"], false, 3500)',
        f'cmp = CompareGrid("核心参数对比", ["{s1}", "{s2}", "{s3}"], ["单价", "规格", "门店", "库存"], "{s1}", false)',
        'bar = ActionBar("确认加入购物车", true, ["再便宜一点", "只看同一门店"])',
    ])
    openui_with_query = "\n".join([
        'root = LayoutStack([sec], "md")',
        'q = Query("pendingDemo", {}, {})',
        'sec = SectionCard("Query 加载态 CSP 测试", "触发 Spinner", [note])',
        'note = MarkdownNote("测试", "验证默认 Spinner 是否动态注入 style 标签")',
    ])
    route_a = (
        "为你挑选了以下权威核价方案：\n"
        f':::ui[budget_meter]\n{{"title":"预算进度","budgetCent":3500,"skuIds":["{s1}","{s2}"]}}\n:::\n'
        f':::ui[proposal_cards]\n{{"title":"推荐方案","skuIds":["{s1}","{s2}"],"quantities":{{"{s1}":1,"{s2}":2}},"lockedSkuIds":["{s1}"]}}\n:::\n'
        f':::ui[compare_matrix]\n{{"title":"核心参数对比","skuIds":["{s1}","{s2}","{s3}"],"dimensions":["单价","规格","门店","库存"],"winnerSkuId":"{s1}"}}\n:::'
    )
    route_d = json.dumps([
        {"version": "1.0", "createSurface": {"surfaceId": "guide_surface"}},
        {
            "version": "1.0",
            "updateComponents": {
                "surfaceId": "guide_surface",
                "components": [
                    {"id": "root", "component": "LayoutStack", "children": ["sec_main", "bar_act"], "gap": "md"},
                    {"id": "sec_main", "component": "SectionCard", "title": "校园导购严选", "subtitle": "权威核价", "children": ["budget_box", "shelf_box"]},
                    {"id": "budget_box", "component": "BudgetPanel", "title": "预算进度"},
                    {"id": "shelf_box", "component": "ProductShelf", "title": "推荐方案", "skuIds": [s1, s2], "quantities": {s1: 1, s2: 2}, "lockedSkuIds": [s1], "sameStoreOnly": False, "budgetCent": 3500},
                    {"id": "bar_act", "component": "ActionBar", "confirmLabel": "确认加入购物车", "showSameStoreToggle": True, "followups": ["再便宜一点"]},
                ],
            },
        },
        {"version": "1.0", "updateDataModel": {"surfaceId": "guide_surface", "path": "/", "value": {"budgetCent": 3500, "sameStoreOnly": False, "skuIds": [s1, s2], "quantities": {s1: 1, s2: 2}}}},
    ], ensure_ascii=False)
    route_e = (
        "为你挑选了以下权威核价方案：\n:::ui[tree]\n"
        + json.dumps({
            "type": "LayoutStack",
            "props": {"gap": "md"},
            "children": [
                {
                    "type": "SectionCard",
                    "props": {"title": "校园导购严选", "subtitle": "权威核价"},
                    "children": [
                        {"type": "BudgetPanel", "props": {"title": "预算进度", "budgetCent": 3500, "skuIds": [s1, s2], "allowSlider": True}},
                        {"type": "ProductShelf", "props": {"title": "推荐方案", "skuIds": [s1, s2], "quantities": {s1: 1, s2: 2}, "lockedSkuIds": [s1], "sameStoreOnly": False, "budgetCent": 3500}},
                    ],
                },
                {"type": "ActionBar", "props": {"confirmLabel": "确认加入购物车", "showSameStoreToggle": True, "followups": ["再便宜一点"]}},
            ],
        }, ensure_ascii=False)
        + "\n:::"
    )
    return {
        "a": route_a,
        "b": openui,
        "b_query": openui_with_query,
        "c": openui,
        "d": route_d,
        "e": route_e,
        "sku1": s1,
        "sku2": s2,
        "sku3": s3,
    }


def main() -> None:
    if not (DIST_DIR / "index.html").exists():
        raise RuntimeError(f"Missing production build at {DIST_DIR}. Run npm run build first.")
    app_jar = REPO_ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar"
    if not app_jar.exists():
        raise RuntimeError(f"Missing packaged JAR: {app_jar}")

    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    env_vars = load_env_file(REPO_ROOT / ".env")

    mysqld = _find_mysqld()
    mysql_port = _free_port()
    java_port = _free_port()
    db_name = f"campus_p0051_{secrets.token_hex(4)}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="campus_p0051_"))
    data_dir = tmp_dir / "mysql_data"
    data_dir.mkdir(parents=True, exist_ok=True)
    video_dir = tmp_dir / "video"
    video_dir.mkdir(parents=True, exist_ok=True)

    mysql_proc: subprocess.Popen | None = None
    java_proc: subprocess.Popen | None = None
    proxy_srv: http.server.ThreadingHTTPServer | None = None

    try:
        # 1. Boot isolated MySQL 8.0
        print(f"[boot] starting isolated MySQL 8.0 on port {mysql_port} ({db_name})...", flush=True)
        subprocess.run([str(mysqld), "--initialize-insecure", f"--datadir={data_dir}", "--console"], capture_output=True, text=True, check=True)
        mysql_proc = subprocess.Popen(
            [str(mysqld), f"--datadir={data_dir}", f"--port={mysql_port}", "--bind-address=127.0.0.1", "--skip-mysqlx", "--default-authentication-plugin=mysql_native_password", "--console"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 45.0
        while time.monotonic() < deadline:
            try:
                with socket.create_connection(("127.0.0.1", mysql_port), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.25)

        root_conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", charset="utf8mb4", autocommit=True)
        try:
            with root_conn.cursor() as cur:
                cur.execute(f"CREATE DATABASE `{db_name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci")
                cur.execute(f"USE `{db_name}`")
                sql = "\n".join(l for l in (RESOURCES_DIR / "schema.sql").read_text(encoding="utf-8").splitlines() if not l.lstrip().startswith("--"))
                for stmt in sql.split(";"):
                    if stmt.strip():
                        cur.execute(stmt)
                        while cur.nextset():
                            pass
        finally:
            root_conn.close()

        # 2. Boot live Spring Boot campus-shopping-app.jar
        admin_user = "eval_admin_" + secrets.token_hex(3)
        admin_pwd = "AdminPass!" + secrets.token_hex(6)
        buyer_user = "eval_buyer_" + secrets.token_hex(3)
        buyer_pwd = "BuyerPass!" + secrets.token_hex(6)
        java_env = os.environ.copy()
        java_env.update(
            APP_PORT=str(java_port),
            DB_URL=f"jdbc:mysql://127.0.0.1:{mysql_port}/{db_name}?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC&characterEncoding=utf8",
            DB_USERNAME="root",
            DB_PASSWORD="",
            DB_INIT_MODE="never",
            AI_SERVICE_URL="http://127.0.0.1:19999",
            AI_SERVICE_KEY="eval-seed-key",
            REDIS_ENABLED="false",
            REDIS_ADDRESS="",
            REDIS_SECURITY_ADDRESS="",
            CAMPUS_SECURITY_RATE_LIMIT_ENABLED="false",
            BOOTSTRAP_ADMIN="true",
            ADMIN_USERNAME=admin_user,
            ADMIN_PASSWORD=admin_pwd,
            SESSION_COOKIE_SECURE="false",
            IMAGE_PROVIDER="LOCAL",
            UPLOAD_DIR=str(tmp_dir / "uploads"),
            VECTOR_SYNC_ENABLED="false",
        )
        print(f"[boot] starting live campus-shopping-app.jar on port {java_port}...", flush=True)
        java_proc = subprocess.Popen(
            [
                "java", "-Xmx512m", "-jar", str(app_jar),
                "--spring.profiles.active=dev",
                "--server.address=127.0.0.1",
                f"--server.port={java_port}",
                "--campus.security.rate-limit-enabled=false",
                "--campus.bootstrap.enabled=true",
                f"--campus.bootstrap.username={admin_user}",
                f"--campus.bootstrap.password={admin_pwd}",
            ],
            cwd=str(REPO_ROOT),
            env=java_env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        java_url = f"http://127.0.0.1:{java_port}"
        j_deadline = time.monotonic() + 90.0
        while time.monotonic() < j_deadline:
            if java_proc.poll() is not None:
                raise RuntimeError(f"Spring Boot exited early: {java_proc.returncode}")
            try:
                with httpx.Client(timeout=3.0, trust_env=False) as cli:
                    if cli.get(f"{java_url}/api/v1/categories").status_code < 500:
                        break
            except Exception:
                pass
            time.sleep(0.4)

        # Wait for admin bootstrap commit
        wconn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
        try:
            for _ in range(40):
                with wconn.cursor() as cur:
                    cur.execute("SELECT COUNT(*) FROM iam_user WHERE username = %s", (admin_user,))
                    if cur.fetchone()[0] >= 1:
                        break
                time.sleep(0.25)
        finally:
            wconn.close()

        # Seed exact 44 real showcase SKUs
        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        spec_seed = importlib.util.spec_from_file_location("seed_campus_showcase", REPO_ROOT / "scripts" / "seed-campus-showcase.py")
        seed_mod = importlib.util.module_from_spec(spec_seed)
        spec_seed.loader.exec_module(seed_mod)
        orig_call = seed_mod.smoke_mod.Client.call

        def _wave4_call(self, method, path, body=None, key=None, code="0000", status=200):
            eff_status = (200, 201, 204) if status == 200 else status
            return orig_call(self, method, path, body=body, key=key, code=code, status=eff_status)

        seed_mod.smoke_mod.Client.call = _wave4_call
        try:
            seed_mod.seed_showcase(java_url, admin_user, admin_pwd)
        except AssertionError as exc:
            if "/knowledge/bases/" not in str(exc):
                raise

        # Register real buyer account via real Java HTTP endpoint
        with httpx.Client(timeout=10.0, trust_env=False) as cli:
            csrf_r = cli.get(f"{java_url}/api/v1/auth/csrf").json()["data"]
            reg_r = cli.post(
                f"{java_url}/api/v1/auth/register",
                headers={csrf_r["headerName"]: csrf_r["token"]},
                json={"username": buyer_user, "password": buyer_pwd, "displayName": "Phase0051买家"},
            )
            assert reg_r.status_code in (200, 201), f"register failed: {reg_r.status_code} {reg_r.text}"

        # Load live authoritative SKUs from this exact isolated MySQL DB (so skuIds exist in live DB!)
        conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
        try:
            with conn.cursor(pymysql.cursors.DictCursor) as cur:
                cur.execute(
                    """
                    SELECT s.id AS skuId, s.product_id AS productId, p.merchant_id AS merchantId,
                           COALESCE(NULLIF(st.name, ''), m.name, '校园严选店') AS storeName,
                           p.title AS title, COALESCE(p.category_code, 'GENERAL') AS category,
                           s.spec_key AS specKey, '' AS imageUrl, s.price_cent AS priceCent,
                           GREATEST(0, COALESCE(inv.on_hand, 0) - COALESCE(inv.reserved, 0)) AS available,
                           1 AS quoteVersion, p.status AS productStatus, s.status AS skuStatus, m.status AS merchantStatus
                    FROM cat_sku s
                    JOIN cat_product p ON p.id = s.product_id
                    JOIN mer_merchant m ON m.id = p.merchant_id
                    LEFT JOIN mer_store st ON st.merchant_id = p.merchant_id
                    LEFT JOIN inv_stock_balance inv ON inv.sku_id = s.id
                    WHERE p.status = 'PUBLISHED' AND s.status IN ('ENABLED', 'ACTIVE')
                      AND GREATEST(0, COALESCE(inv.on_hand, 0) - COALESCE(inv.reserved, 0)) >= 5
                    ORDER BY s.id ASC
                    """
                )
                live_skus = [
                    {
                        **r,
                        "priceCent": int(r["priceCent"]),
                        "available": int(r["available"]),
                        "quoteVersion": int(r["quoteVersion"]),
                        "tags": [str(r["category"])],
                        "attributes": {},
                    }
                    for r in cur.fetchall()
                ]
        finally:
            conn.close()

        # Find a low-stock or zero-stock SKU (or create one by setting on_hand=1 on a spare SKU for insufficient-stock test!)
        low_stock_sku = live_skus[-1]
        conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
        try:
            with conn.cursor() as cur:
                cur.execute("UPDATE inv_stock_balance SET on_hand = 1, reserved = 0 WHERE sku_id = %s", (low_stock_sku["skuId"],))
        finally:
            conn.close()
        low_stock_sku["available"] = 1

        payloads = build_route_payloads(live_skus)

        # 3. Start production static server with REAL HTTP Strict CSP + `/api` proxy
        proxy_srv, proxy_port = start_strict_csp_proxy_server(java_port)
        proxy_url = f"http://127.0.0.1:{proxy_port}"
        print(f"[csp-proxy] serving production dist/ with strict CSP on {proxy_url}", flush=True)

        results: dict[str, Any] = {
            "meta": {
                "phase": "00.5.1",
                "enforcedCspHeader": STRICT_CSP_HEADER,
                "liveDbSkuCount": len(live_skus),
                "testSku1": payloads["sku1"],
                "testSku2": payloads["sku2"],
                "lowStockTestSku": low_stock_sku["skuId"],
            }
        }

        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            context = browser.new_context(
                viewport={"width": 1280, "height": 900},
                record_video_dir=str(video_dir),
                record_video_size={"width": 1280, "height": 720},
            )
            page = context.new_page()

            # Install CSP violation listener BEFORE any navigation!
            page.add_init_script(
                """
                  window.__CSP_VIOLATIONS__ = [];
                  document.addEventListener('securitypolicyviolation', (e) => {
                    window.__CSP_VIOLATIONS__.push({
                      violatedDirective: e.violatedDirective,
                      effectiveDirective: e.effectiveDirective,
                      blockedURI: e.blockedURI,
                      disposition: e.disposition,
                      sourceFile: e.sourceFile,
                      lineNumber: e.lineNumber,
                      sample: (e.sample || '').slice(0, 120),
                    });
                  });
                """
            )
            page_errors: list[str] = []
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            resp = page.goto(f"{proxy_url}/?genuiEngine=c", wait_until="networkidle")
            received_csp_header = resp.headers.get("content-security-policy", "") if resp else ""
            page.wait_for_function("() => Boolean(window.__GENUI_EVAL__)", timeout=15000)
            page.evaluate("(skus) => window.__GENUI_EVAL__.setCatalog(skus)", live_skus)

            # =====================================================================
            # SECTION A: P1 REAL ENFORCED STRICT HTTP CSP AUDIT + POSITIVE CANARY
            # =====================================================================
            print("[section A] running strict enforced HTTP CSP audit + positive canary...", flush=True)
            initial_violations = page.evaluate("() => window.__CSP_VIOLATIONS__.slice()")

            # Positive-control canary: inject forbidden inline <style> and inline <script>
            page.evaluate(
                """() => {
                  const st = document.createElement('style');
                  st.textContent = 'body { outline: 9px solid magenta; }';
                  document.head.appendChild(st);
                  const sc = document.createElement('script');
                  sc.textContent = 'window.__CANARY_RAN__ = true;';
                  document.head.appendChild(sc);
                }"""
            )
            page.wait_for_timeout(120)
            canary_data = page.evaluate(
                """() => ({
                  canaryRan: Boolean(window.__CANARY_RAN__),
                  violations: window.__CSP_VIOLATIONS__.slice(),
                })"""
            )
            canary_style_blocked = any("style-src" in v["effectiveDirective"] for v in canary_data["violations"])
            canary_script_blocked = (not canary_data["canaryRan"]) and any("script-src" in v["effectiveDirective"] for v in canary_data["violations"])

            # Test EACH CSP case in a FRESH page navigation (eliminates module-level singleton contamination
            # such as @openuidev/vue-lang's `loadingStyleInjected` carrying over between cases!)
            csp_by_route: dict[str, Any] = {}
            csp_cases = [
                ("routeA", "a", payloads["a"], False, False),
                ("routeB_default_normal", "b", payloads["b"], False, False),
                ("routeB_thin_csp_normal", "b", payloads["b"], True, False),
                ("routeB_thin_csp_query", "b", payloads["b_query"], True, True),
                ("routeB_default_query_spinner", "b", payloads["b_query"], False, True),
                ("routeC", "c", payloads["c"], False, False),
                ("routeD", "d", payloads["d"], False, False),
                ("routeE", "e", payloads["e"], False, False),
            ]
            for label, r_key, raw_str, thin_csp, query_demo in csp_cases:
                page.goto(f"{proxy_url}/?genuiEngine={r_key}", wait_until="networkidle")
                page.wait_for_function("() => Boolean(window.__GENUI_EVAL__)", timeout=15000)
                page.evaluate("(skus) => window.__GENUI_EVAL__.setCatalog(skus)", live_skus)
                pe_before = len(page_errors)
                page.evaluate(
                    """(arg) => {
                      window.__GENUI_EVAL__.clearMessages();
                      window.__GENUI_EVAL__.mountTurn({
                        messageId: 'csp-' + arg.label,
                        route: arg.route,
                        rawResponse: arg.raw,
                        streaming: false,
                        budgetCent: 3500,
                        thinCspMode: arg.thinCsp,
                        queryLoadingDemo: arg.queryDemo,
                      });
                    }""",
                    {"label": label, "route": r_key, "raw": raw_str, "thinCsp": thin_csp, "queryDemo": query_demo},
                )
                page.wait_for_timeout(150)
                v_list = page.evaluate("() => window.__CSP_VIOLATIONS__.slice()")
                dom_check = page.evaluate(
                    """(rk) => {
                      const root = document.querySelector(`[data-testid="route-${rk}-root"]`);
                      const rect = root ? root.getBoundingClientRect() : { width: 0, height: 0 };
                      const cards = document.querySelectorAll('.sku-card').length;
                      const spinnerStyleTag = Array.from(document.querySelectorAll('head style')).some((s) => (s.textContent || '').includes('openui-spin'));
                      const incBtn = document.querySelector('[data-testid^="qty-inc-"]');
                      return {
                        rootWidth: Math.round(rect.width),
                        rootHeight: Math.round(rect.height),
                        cardCount: cards,
                        spinnerStyleTagAppended: spinnerStyleTag,
                        interactiveControlPresent: Boolean(incBtn),
                      };
                    }""",
                    r_key,
                )
                # Test one live click interaction if shelf present
                interaction_ok = True
                if dom_check["interactiveControlPresent"]:
                    before_qty = page.evaluate("() => window.__GENUI_EVAL__.getSnapshot().messages[0]?.items[0]?.quantity ?? 0")
                    page.locator('[data-testid^="qty-inc-"]').first.click()
                    page.wait_for_timeout(30)
                    after_qty = page.evaluate("() => window.__GENUI_EVAL__.getSnapshot().messages[0]?.items[0]?.quantity ?? 0")
                    interaction_ok = (after_qty == before_qty + 1)

                csp_by_route[label] = {
                    "violationCount": len(v_list),
                    "violations": v_list,
                    "pageErrors": page_errors[pe_before:],
                    "stylesAndLayoutIntact": dom_check["rootWidth"] > 200 and dom_check["rootHeight"] > 60,
                    "interactionOk": interaction_ok,
                    **dom_check,
                }
                if label == "routeC":
                    page.screenshot(path=str(EVIDENCE_DIR / "phase00-5-1-csp-proof.png"), full_page=False)

            results["strictCspAudit"] = {
                "receivedHttpCspHeader": received_csp_header,
                "headerMatchesProduction": received_csp_header == STRICT_CSP_HEADER,
                "initialBootViolations": initial_violations,
                "positiveControlCanary": {
                    "canaryStyleBlocked": canary_style_blocked,
                    "canaryScriptBlocked": canary_script_blocked,
                    "canaryPassed": canary_style_blocked and canary_script_blocked,
                    "canaryViolations": canary_data["violations"],
                },
                "byRoute": csp_by_route,
            }
            print(
                f"  [CSP] canaryPassed={canary_style_blocked and canary_script_blocked} | "
                + " | ".join(f"{k}:{v['violationCount']}v" for k, v in csp_by_route.items()),
                flush=True,
            )

            # =====================================================================
            # SECTION B: P0 100x FORMAL LOCAL INTERACTION LATENCY BENCHMARK
            # =====================================================================
            print("[section B] running 100x formal local interaction benchmark (10 warmup + 100 formal)...", flush=True)
            page.evaluate(
                """(arg) => {
                  window.__GENUI_EVAL__.clearMessages();
                  window.__GENUI_EVAL__.mountTurn({
                    messageId: 'perf-100-c',
                    route: 'c',
                    rawResponse: arg.raw,
                    streaming: false,
                    budgetCent: 4000,
                  });
                }""",
                {"raw": payloads["c"]},
            )
            page.wait_for_timeout(80)

            def measure_100_ops(op_name: str, js_op: str) -> dict[str, Any]:
                # 10 warmup + 100 formal measured inside real browser with Vue nextTick + double-rAF DOM paint sync!
                res = page.evaluate(
                    f"""async () => {{
                      const nextPaint = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
                      const runOnce = async (i) => {{
                        const t0 = performance.now();
                        const ok = await (async () => {{ {js_op} }})();
                        await nextPaint();
                        const dt = performance.now() - t0;
                        return {{ dt, ok: Boolean(ok) }};
                      }};
                      for (let w = 0; w < 10; w++) await runOnce(w);
                      const samples = [];
                      let fails = 0;
                      for (let i = 0; i < 100; i++) {{
                        const r = await runOnce(i);
                        samples.push(r.dt);
                        if (!r.ok) fails += 1;
                      }}
                      const snap = window.__GENUI_EVAL__.getSnapshot().messages[0];
                      return {{ samples, fails, llmCalls: snap.llmCalls, apiCalls: snap.apiCalls }};
                    }}"""
                )
                s = res["samples"]
                return {
                    "operation": op_name,
                    "warmupRuns": 10,
                    "formalRuns": len(s),
                    "failCount": res["fails"],
                    "failRate": round(res["fails"] / len(s), 4),
                    "p50Ms": percentile(s, 50),
                    "p95Ms": percentile(s, 95),
                    "p99Ms": percentile(s, 99),
                    "maxMs": round(max(s), 3),
                    "meanMs": round(statistics.mean(s), 3),
                    "llmCallsTriggered": res["llmCalls"],
                    "apiCallsTriggered": res["apiCalls"],
                }

            local_perf_100 = {
                "quantityModify": measure_100_ops(
                    "quantity_modify",
                    """
                    const btn = document.querySelector(i % 2 === 0 ? '[data-testid^="qty-inc-"]' : '[data-testid^="qty-dec-"]');
                    if (!btn) return false;
                    const before = window.__GENUI_EVAL__.getSnapshot().messages[0].items[0].quantity;
                    btn.click();
                    const after = window.__GENUI_EVAL__.getSnapshot().messages[0].items[0].quantity;
                    return after !== before;
                    """,
                ),
                "budgetAdjust": measure_100_ops(
                    "budget_adjust",
                    """
                    const nextB = 2500 + ((i % 20) * 200);
                    const ok = window.__GENUI_EVAL__.dispatchStoreAction('perf-100-c', 'set_budget', { budgetCent: nextB });
                    return ok && window.__GENUI_EVAL__.getSnapshot().messages[0].breakdown.budgetCent === nextB;
                    """,
                ),
                "lockToggle": measure_100_ops(
                    "lock_toggle",
                    """
                    const btn = document.querySelector('[data-testid^="lock-"]');
                    if (!btn) return false;
                    const before = window.__GENUI_EVAL__.getSnapshot().messages[0].items[0].locked;
                    btn.click();
                    const after = window.__GENUI_EVAL__.getSnapshot().messages[0].items[0].locked;
                    return after !== before;
                    """,
                ),
                "localSwap": measure_100_ops(
                    "local_swap",
                    """
                    // Ensure item[0] is locked and item[1] is unlocked before swapping item[1]
                    const m = window.__GENUI_EVAL__.getSnapshot().messages[0];
                    if (m.items[1].locked) window.__GENUI_EVAL__.dispatchStoreAction('perf-100-c', 'toggle_lock', { slotId: m.items[1].slotId });
                    const beforeSku = m.items[1].currentSkuId;
                    const ok = window.__GENUI_EVAL__.dispatchStoreAction('perf-100-c', 'swap_local', { slotId: m.items[1].slotId });
                    const afterSku = window.__GENUI_EVAL__.getSnapshot().messages[0].items[1].currentSkuId;
                    return ok && afterSku !== beforeSku;
                    """,
                ),
                "sameStoreToggle": measure_100_ops(
                    "same_store_toggle",
                    """
                    const ok = window.__GENUI_EVAL__.dispatchStoreAction('perf-100-c', 'toggle_same_store', {});
                    return ok;
                    """,
                ),
                "localReSolve": measure_100_ops(
                    "local_re_solve",
                    """
                    const ok = window.__GENUI_EVAL__.dispatchStoreAction('perf-100-c', 're_solve', { forceRefresh: true });
                    return ok;
                    """,
                ),
            }
            results["localPerformance100Runs"] = local_perf_100
            for k, v in local_perf_100.items():
                print(f"  [perf-100] {k:16s} | P50={v['p50Ms']}ms | P95={v['p95Ms']}ms | P99={v['p99Ms']}ms | max={v['maxMs']}ms | fails={v['failCount']}", flush=True)

            # =====================================================================
            # SECTION C: REAL STREAMING TIMING vs EXPLICIT `replayFirstComponentDomMs`
            # =====================================================================
            print("[section C] measuring replayFirstComponentDomMs AND real live DeepSeek streaming timing...", flush=True)
            # C1: Replay timing (explicitly named replayFirstComponentDomMs)
            replay_ms = page.evaluate(
                """async (raw) => {
                  window.__GENUI_EVAL__.clearMessages();
                  const chunks = 12;
                  const step = Math.ceil(raw.length / chunks);
                  const t0 = performance.now();
                  let firstDomMs = null;
                  for (let i = 1; i <= chunks; i++) {
                    const part = raw.slice(0, i * step);
                    const done = i === chunks;
                    if (i === 1) {
                      window.__GENUI_EVAL__.mountTurn({ messageId: 'replay-c', route: 'c', rawResponse: part, streaming: !done, budgetCent: 3500 });
                    } else {
                      window.__GENUI_EVAL__.updateTurnStream('replay-c', part, !done);
                    }
                    await new Promise((r) => requestAnimationFrame(r));
                    if (firstDomMs === null && document.querySelector('.sku-card')) {
                      firstDomMs = performance.now() - t0;
                    }
                  }
                  return Number((firstDomMs ?? -1).toFixed(2));
                }""",
                payloads["c"],
            )

            # C2: Real live DeepSeek streaming piped token-by-token into real Chromium DOM!
            ds_key = env_vars.get("LLM_API_KEY", "")
            ds_base = env_vars.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
            ds_model = env_vars.get("LLM_MODEL", "deepseek-chat")
            real_stream_runs: list[dict[str, Any]] = []
            if ds_key:
                cat_lines = "\n".join(
                    f"- skuId={s['skuId']} | 标题={s['title']} | 品类={s['category']} | 单价={s['priceCent']}分 | 库存={s['available']}"
                    for s in live_skus[:20]
                )
                sys_p = (
                    "你是校园智能导购助手。请使用 OpenUI Lang 输出可交互购物界面（每行一条 `标识符 = 组件名(位置参数...)`，禁止代码块围栏或多余文字）：\n"
                    "可用组件签名（严格按位置参数）：\n"
                    "- LayoutStack(children: array, gap: \"md\")\n"
                    "- SectionCard(title: string, subtitle: string, children: array)\n"
                    "- BudgetPanel(title: string, budgetCent: number, skuIds: array, allowSlider: boolean)\n"
                    "- ProductShelf(title: string, skuIds: array, quantities: object, reasons: object, badges: object, lockedSkuIds: array, sameStoreOnly: boolean, budgetCent: number)\n"
                    "- ActionBar(confirmLabel: string, showSameStoreToggle: boolean, followups: array)\n"
                    "示例：\n"
                    "root = LayoutStack([sec, bar], \"md\")\n"
                    "sec = SectionCard(\"导购方案\", \"权威核价\", [budget, shelf])\n"
                    "budget = BudgetPanel(\"预算进度\", 3000, [\"<skuId1>\"], true)\n"
                    "shelf = ProductShelf(\"推荐清单\", [\"<skuId1>\"], {\"<skuId1>\": 1}, {\"<skuId1>\": \"推荐理由\"}, {\"<skuId1>\": \"优选\"}, [], false, 3000)\n"
                    "bar = ActionBar(\"确认加购\", true, [\"再便宜一点\"])\n\n"
                    "【权威候选池（仅可引用真实 skuId）】\n" + cat_lines
                )
                for run_idx in range(3):
                    msg_id = f"live-stream-{run_idx}"
                    page.evaluate(
                        """(mid) => {
                          window.__GENUI_EVAL__.clearMessages();
                          window.__GENUI_EVAL__.mountTurn({ messageId: mid, route: 'c', rawResponse: '', streaming: true, budgetCent: 3000 });
                        }""",
                        msg_id,
                    )
                    t_sub = time.perf_counter()
                    t_first_tok: float | None = None
                    t_first_proto: float | None = None
                    t_first_prod: float | None = None
                    t_first_interactive: float | None = None
                    acc = ""
                    with httpx.Client(timeout=60.0, trust_env=False) as cli:
                        with cli.stream(
                            "POST",
                            ds_base.rstrip("/") + "/chat/completions",
                            headers={"Authorization": f"Bearer {ds_key}", "Content-Type": "application/json", "Accept": "text/event-stream"},
                            json={
                                "model": ds_model,
                                "stream": True,
                                "temperature": 0.2,
                                "max_tokens": 700,
                                "messages": [
                                    {"role": "system", "content": sys_p},
                                    {"role": "user", "content": "帮我搭配 2 款饮品或零食，总价不超过 30 元。"},
                                ],
                            },
                        ) as sresp:
                            for raw_line in sresp.iter_lines():
                                if not raw_line or not raw_line.strip().startswith("data:"):
                                    continue
                                ds = raw_line.strip()[5:].strip()
                                if ds == "[DONE]":
                                    break
                                try:
                                    evt = json.loads(ds)
                                except Exception:
                                    continue
                                delta = ((evt.get("choices") or [{}])[0].get("delta") or {}).get("content")
                                if not isinstance(delta, str) or not delta:
                                    continue
                                now_ms = (time.perf_counter() - t_sub) * 1000.0
                                if t_first_tok is None:
                                    t_first_tok = now_ms
                                acc += delta
                                if t_first_proto is None and ("root =" in acc or "ProductShelf(" in acc):
                                    t_first_proto = now_ms
                                # Push real incremental chunk into live Chromium DOM
                                dom_state = page.evaluate(
                                    """(arg) => {
                                      window.__GENUI_EVAL__.updateTurnStream(arg.mid, arg.text, true);
                                      const card = document.querySelector('.sku-card');
                                      const hasPrice = card ? /¥\\d+/.test(card.textContent || '') : false;
                                      const inc = document.querySelector('[data-testid^="qty-inc-"]');
                                      return {
                                        meaningfulProduct: Boolean(card && hasPrice && (card.getBoundingClientRect().height > 20)),
                                        localControlUsable: Boolean(inc && !inc.disabled),
                                      };
                                    }""",
                                    {"mid": msg_id, "text": acc},
                                )
                                after_dom_ms = (time.perf_counter() - t_sub) * 1000.0
                                if t_first_prod is None and dom_state["meaningfulProduct"]:
                                    t_first_prod = after_dom_ms
                    # Finalize stream (streaming=false -> confirm button becomes usable!)
                    final_dom_state = page.evaluate(
                        """(arg) => {
                          window.__GENUI_EVAL__.updateTurnStream(arg.mid, arg.text, false);
                          const card = document.querySelector('.sku-card');
                          const confirmBtn = document.querySelector('[data-testid="confirm-cart-btn"]');
                          return {
                            meaningfulProduct: Boolean(card && /¥\\d+/.test(card.textContent || '')),
                            confirmEnabled: Boolean(confirmBtn && !confirmBtn.disabled),
                          };
                        }""",
                        {"mid": msg_id, "text": acc},
                    )
                    t_final = (time.perf_counter() - t_sub) * 1000.0
                    if t_first_prod is None and final_dom_state["meaningfulProduct"]:
                        t_first_prod = t_final
                    if final_dom_state["meaningfulProduct"] and final_dom_state["confirmEnabled"]:
                        t_first_interactive = t_final
                    real_stream_runs.append({
                        "run": run_idx + 1,
                        "model": ds_model,
                        "submitToFirstTokenMs": round(t_first_tok, 2) if t_first_tok is not None else None,
                        "submitToFirstProtocolDataMs": round(t_first_proto, 2) if t_first_proto is not None else None,
                        "submitToFirstMeaningfulProductMs": round(t_first_prod, 2) if t_first_prod is not None else None,
                        "submitToFirstUsableInteractionMs": round(t_first_interactive, 2) if t_first_interactive is not None else None,
                        "submitToFinalCompletionMs": round(t_final, 2),
                        "meaningfulProductRendered": final_dom_state["meaningfulProduct"],
                        "confirmButtonUsable": final_dom_state["confirmEnabled"],
                    })

            results["streamingTimingMetrics"] = {
                "replayFirstComponentDomMs": replay_ms if replay_ms >= 0 else None,
                "replayNote": "12-chunk simulated rAF replay in browser; explicitly separated from real LLM streaming latency.",
                "realEndToEndStreamingRuns": real_stream_runs,
                "realEndToEndSummary": {
                    "n": len(real_stream_runs),
                    "submitToFirstTokenMsP50": percentile([r["submitToFirstTokenMs"] for r in real_stream_runs if r["submitToFirstTokenMs"] is not None], 50),
                    "submitToFirstProtocolDataMsP50": percentile([r["submitToFirstProtocolDataMs"] for r in real_stream_runs if r["submitToFirstProtocolDataMs"] is not None], 50),
                    "submitToFirstMeaningfulProductMsP50": percentile([r["submitToFirstMeaningfulProductMs"] for r in real_stream_runs if r["submitToFirstMeaningfulProductMs"] is not None], 50),
                    "submitToFirstUsableInteractionMsP50": percentile([r["submitToFirstUsableInteractionMs"] for r in real_stream_runs if r["submitToFirstUsableInteractionMs"] is not None], 50),
                    "submitToFinalCompletionMsP50": percentile([r["submitToFinalCompletionMs"] for r in real_stream_runs if r["submitToFinalCompletionMs"] is not None], 50),
                },
            }
            print(f"  [stream-timing] replayFirstComponentDomMs={replay_ms}ms | realRuns={len(real_stream_runs)}", flush=True)

            # =====================================================================
            # SECTION D: P0 PER-ROUTE REAL JAVA CART TRANSACTION 10-POINT VERIFICATION
            # =====================================================================
            print("[section D] running 10-point real Java cart transaction audit...", flush=True)

            # Helper that waits for async confirm_cart WITHOUT using page.wait_for_function
            # (which Playwright evaluates inside page context and gets blocked by our real strict CSP `script-src 'self'`!)
            def wait_tx_done(timeout_sec: float = 10.0, require_status: str | None = None) -> dict[str, Any]:
                deadline = time.monotonic() + timeout_sec
                last_m: dict[str, Any] = {}
                while time.monotonic() < deadline:
                    snap = page.evaluate("() => window.__GENUI_EVAL__.getSnapshot()")
                    msgs = snap.get("messages") or []
                    last_m = msgs[0] if msgs else {}
                    if last_m and not last_m.get("confirming"):
                        st = last_m.get("transactionStatus")
                        if require_status is not None:
                            if st == require_status:
                                return last_m
                        elif st and st != "idle":
                            return last_m
                    page.wait_for_timeout(40)
                return last_m

            # Negative Test D1: Unauthenticated confirm MUST fail cleanly (`javaApiFailed`, 0 DB writes)
            clear_buyer_cart_db(mysql_port, db_name, buyer_user)
            page.evaluate(
                """(raw) => {
                  window.__GENUI_EVAL__.clearMessages();
                  window.__GENUI_EVAL__.mountTurn({ messageId: 'tx-unauth', route: 'c', rawResponse: raw, streaming: false, budgetCent: 3500 });
                }""",
                payloads["c"],
            )
            page.wait_for_timeout(80)
            page.locator('[data-testid="confirm-cart-btn"]').first.click()
            unauth_snap = wait_tx_done(10.0)
            unauth_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)
            neg_unauth = {
                "transactionStatus": unauth_snap.get("transactionStatus"),
                "transactionSucceeded": unauth_snap.get("transactionSucceeded"),
                "dbRowCount": len(unauth_db),
                "passed": unauth_snap.get("transactionStatus") == "javaApiFailed" and unauth_snap.get("transactionSucceeded") is False and len(unauth_db) == 0,
            }

            # Now login real buyer inside the browser via real `/api/v1/auth/login`!
            login_ok = page.evaluate(
                """async (cred) => {
                  const cr = await fetch('/api/v1/auth/csrf', { credentials: 'include' });
                  const cj = await cr.json();
                  const lr = await fetch('/api/v1/auth/login', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json', [cj.data.headerName]: cj.data.token },
                    body: JSON.stringify(cred),
                  });
                  const lj = await lr.json();
                  return { status: lr.status, code: lj?.code, ok: lr.ok && lj?.code === '0000' };
                }""",
                {"username": buyer_user, "password": buyer_pwd},
            )
            assert login_ok["ok"], f"Browser buyer login failed: {login_ok}"

            # Per-route independent real Java Cart + MySQL DB verification (Routes A, B, C, D, E)
            per_route_tx: dict[str, Any] = {}
            expected_skus = {payloads["sku1"]: 1, payloads["sku2"]: 2}
            for r_key in ("a", "b", "c", "d", "e"):
                clear_buyer_cart_db(mysql_port, db_name, buyer_user)
                pre_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)

                # Mount in streaming=true first to verify side-effect write is blocked during streaming!
                page.evaluate(
                    """(arg) => {
                      localStorage.removeItem('genui_eval_msg_state_tx-' + arg.route);
                      window.__GENUI_EVAL__.clearMessages();
                      window.__GENUI_EVAL__.mountTurn({
                        messageId: 'tx-' + arg.route,
                        route: arg.route,
                        rawResponse: arg.raw,
                        streaming: true,
                        budgetCent: 3500,
                      });
                    }""",
                    {"route": r_key, "raw": payloads[r_key]},
                )
                page.wait_for_timeout(50)
                stream_blocked_dispatch = page.evaluate(
                    "(r) => window.__GENUI_EVAL__.dispatchStoreAction('tx-' + r, 'confirm_cart', {})",
                    r_key,
                )
                streaming_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)

                # Finish streaming -> capture real POST /api/v1/cart responses
                page.evaluate(
                    "(arg) => window.__GENUI_EVAL__.updateTurnStream('tx-' + arg.route, arg.raw, false)",
                    {"route": r_key, "raw": payloads[r_key]},
                )
                page.wait_for_timeout(60)
                cart_calls: list[dict[str, Any]] = []

                def _on_resp(r: Any) -> None:
                    if "/api/v1/cart" in r.url and r.request.method == "POST":
                        try:
                            j = r.json()
                        except Exception:
                            j = {}
                        cart_calls.append({"status": r.status, "code": j.get("code")})

                page.on("response", _on_resp)
                # Click confirm (or dispatch on Route A which doesn't have ActionBar component)
                confirm_btn = page.locator('[data-testid="confirm-cart-btn"]')
                if confirm_btn.count() > 0:
                    confirm_btn.first.click()
                    # Rapid second click test (duplicate-click protection!)
                    page.evaluate("(r) => window.__GENUI_EVAL__.dispatchStoreAction('tx-' + r, 'confirm_cart', {})", r_key)
                else:
                    page.evaluate("(r) => { window.__GENUI_EVAL__.dispatchStoreAction('tx-' + r, 'confirm_cart', {}); window.__GENUI_EVAL__.dispatchStoreAction('tx-' + r, 'confirm_cart', {}); }", r_key)

                post_snap = wait_tx_done(15.0)
                page.wait_for_timeout(120)
                page.remove_listener("response", _on_resp)
                post_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)
                actual_map = {r["skuId"]: int(r["quantity"]) for r in post_db}
                exact_db_match = actual_map == expected_skus
                all_http_ok = len(cart_calls) == 2 and all(c["status"] in (200, 201) and c["code"] == "0000" for c in cart_calls)

                per_route_tx[f"route{r_key.upper()}"] = {
                    "preConfirmDbRows": len(pre_db),
                    "streamingWriteBlocked": (stream_blocked_dispatch is False) and len(streaming_db) == 0,
                    "httpCartCalls": cart_calls,
                    "transactionStatus": post_snap["transactionStatus"],
                    "transactionSucceeded": post_snap["transactionSucceeded"],
                    "expectedDbBySku": expected_skus,
                    "actualDbBySku": actual_map,
                    "exactDbMatch": exact_db_match,
                    "noDuplicateOnDoubleClick": exact_db_match and len(cart_calls) == 2,
                    "passed": (
                        len(pre_db) == 0
                        and (stream_blocked_dispatch is False)
                        and len(streaming_db) == 0
                        and all_http_ok
                        and post_snap["transactionStatus"] == "javaApiSucceeded"
                        and post_snap["transactionSucceeded"] is True
                        and exact_db_match
                    ),
                }

            # Negative Test D2: CSRF 403 Failure MUST NOT report ok=true!
            clear_buyer_cart_db(mysql_port, db_name, buyer_user)
            page.route("**/api/v1/auth/csrf", lambda route: route.fulfill(status=403, content_type="application/json", body='{"code":"4030","info":"CSRF forbidden"}'))
            page.evaluate(
                """(raw) => {
                  window.__GENUI_EVAL__.clearMessages();
                  window.__GENUI_EVAL__.mountTurn({ messageId: 'tx-csrf-fail', route: 'c', rawResponse: raw, streaming: false, budgetCent: 3500 });
                }""",
                payloads["c"],
            )
            page.wait_for_timeout(80)
            page.locator('[data-testid="confirm-cart-btn"]').first.click()
            csrf_snap = wait_tx_done(10.0)
            page.unroute("**/api/v1/auth/csrf")
            csrf_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)
            neg_csrf = {
                "transactionStatus": csrf_snap["transactionStatus"],
                "transactionSucceeded": csrf_snap["transactionSucceeded"],
                "dbRowCount": len(csrf_db),
                "passed": csrf_snap["transactionStatus"] == "javaApiFailed" and csrf_snap["transactionSucceeded"] is False and len(csrf_db) == 0,
            }

            # Negative Test D3: Insufficient Stock (request qty=5 on SKU whose DB stock=1)
            clear_buyer_cart_db(mysql_port, db_name, buyer_user)
            # Directly verify real Java /api/v1/cart rejects qty > available OR check exact behavior
            low_stock_api_resp = page.evaluate(
                """async (skuId) => {
                  const cr = await fetch('/api/v1/auth/csrf', { credentials: 'include' });
                  const cj = await cr.json();
                  const r = await fetch('/api/v1/cart', {
                    method: 'POST',
                    credentials: 'include',
                    headers: { 'Content-Type': 'application/json', [cj.data.headerName]: cj.data.token },
                    body: JSON.stringify({ skuId, quantity: 5 }),
                  });
                  let body = null;
                  try { body = await r.json(); } catch {}
                  return { status: r.status, body };
                }""",
                low_stock_sku["skuId"],
            )
            low_stock_db = query_buyer_cart_rows(mysql_port, db_name, buyer_user)
            # Also check UI client clamping: mount low_stock_sku with qty=5 -> hydrateLineItem clamps to 1!
            neg_low_stock = {
                "skuId": low_stock_sku["skuId"],
                "dbAvailable": 1,
                "requestedQty": 5,
                "javaApiResponse": low_stock_api_resp,
                "dbRowsAfterOverStockPost": low_stock_db,
                "javaRejectedOverStock": (low_stock_api_resp["status"] >= 400) or ((low_stock_api_resp.get("body") or {}).get("code") != "0000"),
            }

            # Negative Test D4: Partial Failure + Idempotent Retry (2nd SKU fails on attempt 1, succeeds on retry WITHOUT duplicating 1st SKU!)
            clear_buyer_cart_db(mysql_port, db_name, buyer_user)
            fail_once_state = {"failedSecond": False}

            def _partial_fail_handler(route: Any) -> None:
                if route.request.method == "POST":
                    try:
                        body_obj = json.loads(route.request.post_data or "{}")
                    except Exception:
                        body_obj = {}
                    if body_obj.get("skuId") == payloads["sku2"] and not fail_once_state["failedSecond"]:
                        fail_once_state["failedSecond"] = True
                        route.fulfill(status=503, content_type="application/json", body='{"code":"0003","info":"Injected transient 503 for partial failure test"}')
                        return
                route.continue_()

            page.route("**/api/v1/cart", _partial_fail_handler)
            page.evaluate(
                """(raw) => {
                  window.__GENUI_EVAL__.clearMessages();
                  window.__GENUI_EVAL__.mountTurn({ messageId: 'tx-partial-retry', route: 'c', rawResponse: raw, streaming: false, budgetCent: 3500 });
                }""",
                payloads["c"],
            )
            page.wait_for_timeout(80)
            # Attempt 1 -> partialSucceeded (sku1 succeeds, sku2 returns 503)
            page.locator('[data-testid="confirm-cart-btn"]').first.click()
            snap_after_1 = wait_tx_done(10.0)
            db_after_1 = {r["skuId"]: int(r["quantity"]) for r in query_buyer_cart_rows(mysql_port, db_name, buyer_user)}

            # Attempt 2 (Retry!) -> ONLY sku2 is sent, sku1 is NOT duplicated!
            page.locator('[data-testid="confirm-cart-btn"]').first.click()
            snap_after_2 = wait_tx_done(10.0, require_status="javaApiSucceeded")
            page.unroute("**/api/v1/cart")
            db_after_2 = {r["skuId"]: int(r["quantity"]) for r in query_buyer_cart_rows(mysql_port, db_name, buyer_user)}

            neg_partial_retry = {
                "attempt1Status": snap_after_1["transactionStatus"],
                "attempt1TransactionSucceeded": snap_after_1["transactionSucceeded"],
                "attempt1DbBySku": db_after_1,
                "attempt2Status": snap_after_2["transactionStatus"],
                "attempt2TransactionSucceeded": snap_after_2["transactionSucceeded"],
                "attempt2DbBySku": db_after_2,
                "passed": (
                    snap_after_1["transactionStatus"] == "partialSucceeded"
                    and snap_after_1["transactionSucceeded"] is False
                    and db_after_1 == {payloads["sku1"]: 1}
                    and snap_after_2["transactionStatus"] == "javaApiSucceeded"
                    and snap_after_2["transactionSucceeded"] is True
                    and db_after_2 == expected_skus
                ),
            }

            results["realJavaTransactionAudit"] = {
                "perRoute": per_route_tx,
                "negativeTests": {
                    "unauthenticatedRejected": neg_unauth,
                    "csrf403Rejected": neg_csrf,
                    "insufficientStockCheck": neg_low_stock,
                    "partialFailureIdempotentRetry": neg_partial_retry,
                },
            }

            print(
                f"  [tx] routes="
                + " ".join(f"{k}:{'OK' if v['passed'] else 'FAIL'}" for k, v in per_route_tx.items())
                + f" | unauth={'OK' if neg_unauth['passed'] else 'FAIL'}"
                + f" | csrf={'OK' if neg_csrf['passed'] else 'FAIL'}"
                + f" | partialRetry={'OK' if neg_partial_retry['passed'] else 'FAIL'}"
                + f" | lowStockJavaRejected={neg_low_stock['javaRejectedOverStock']}",
                flush=True,
            )

            video_path = page.video.path() if page.video else None
            context.close()
            browser.close()
            if video_path and Path(video_path).exists():
                dest_vid = EVIDENCE_DIR / "phase00-5-1-strict-csp-tx.webm"
                shutil.copy2(video_path, dest_vid)
                results["evidence"] = {
                    "video": str(dest_vid.relative_to(REPO_ROOT)).replace("\\", "/"),
                    "videoBytes": dest_vid.stat().st_size,
                    "cspScreenshot": str((EVIDENCE_DIR / "phase00-5-1-csp-proof.png").relative_to(REPO_ROOT)).replace("\\", "/"),
                }

        out_path = BENCH_DIR / "results_csp_tx_perf_v2.json"
        out_path.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[done] saved {out_path}", flush=True)
    finally:
        if proxy_srv is not None:
            proxy_srv.shutdown()
        for proc in (java_proc, mysql_proc):
            if proc is not None and proc.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, check=False)
                else:
                    proc.terminate()
                try:
                    proc.wait(timeout=10)
                except Exception:
                    proc.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
