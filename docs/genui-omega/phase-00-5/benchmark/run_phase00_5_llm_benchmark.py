#!/usr/bin/env python3
"""
Project GenUI Omega Phase 00.5 — Real Multi-Model 18-Scenario x 3-Repeat Engine Benchmark

Runs all 4 protocol families head-to-head on identical real MySQL 8.0 authoritative catalog,
identical 18 shopping scenarios x 3 repeats, identical output token budget (1600) and
temperature (0.2), against real DeepSeek and Gemini streaming APIs, then validates every
response through the actual JS/TS parsers (@openuidev/lang-core@1.3.1, @a2ui/web_core@0.18.0,
GenUI v2 parser, and Zero-Dep Typed-Tree v2 parser).

Zero mocking. Zero fake zero-token accounting (missing usage is marked UNKNOWN / None).
Zero secrets written to logs or output JSON.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import gzip
import hashlib
import importlib.util
import json
import math
import os
import platform
import random
import secrets
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import httpx
import pymysql

REPO_ROOT = Path(__file__).resolve().parents[4]
EVAL_DIR = REPO_ROOT / "experiments" / "genui-engine-eval"
BENCH_DIR = Path(__file__).resolve().parent
RESOURCES_DIR = REPO_ROOT / "campus-shopping-app" / "src" / "main" / "resources"

# Exact protocol system prompts (saved transparently in results for token-cost comparison)
PROTOCOL_PROMPTS: dict[str, str] = {
    "routeA": """你是校园智能导购助手。请使用 GenUI v2 块协议输出中文导购回复，严格遵守以下规则：
1. 可穿插简洁中文说明与行首独占 UI 块：:::ui[component]\\n{JSON}\\n:::
2. 允许的 5 个白名单组件：proposal_cards、compare_matrix、budget_meter、clarify_selector、citation_cards（严禁输出 order_status）。
3. 零信任权威规则：JSON 中只允许引用候选列表中的真实 skuId，严禁写入 priceCent、available、stock、merchantId、quoteVersion、proposalId。
4. 块 JSON 规范：
   - proposal_cards: {"title":"...", "skuIds":["..."], "quantities":{"skuId":1}, "reasonBySku":{"skuId":"..."}, "badgeBySku":{"skuId":"..."}}
   - compare_matrix: {"title":"...", "skuIds":["..."], "dimensions":["单价","规格","门店","库存"], "winnerSkuId":"..."}
   - budget_meter: {"title":"...", "budgetCent":3000, "skuIds":["..."]}
   - clarify_selector: {"title":"...", "groups":[{"label":"...", "options":[{"label":"...", "prompt":"..."}]}]}
5. 预算单位为分（例如 30元 = 3000）。无可行方案时说明原因并输出 clarify_selector，不要编造不满足预算的商品。
示例：
为你挑选了以下无糖饮品：
:::ui[proposal_cards]
{"title":"推荐方案","skuIds":["<skuId1>"],"quantities":{"<skuId1>":1},"reasonBySku":{"<skuId1>":"无糖清爽"},"badgeBySku":{"<skuId1>":"优选"}}
:::""",
    "routeBC": """你是校园智能导购助手。请使用 OpenUI Lang 输出可交互购物界面，严格遵守以下规则：
1. 必须采用「每行一条 `标识符 = 组件名(位置参数...)`」的扁平语句语法，严禁多行缩进、严禁命名参数、严禁代码块围栏或多余散文。
2. 必须存在 `root = LayoutStack([...], "md")` 作为入口语句；通过语句标识符引用实现嵌套（LayoutStack / LayoutGrid / SectionCard）。
3. 零信任权威规则：只允许输出候选列表中的真实 skuId，严禁编造或写入价格、库存、门店或 order_status 组件。
4. 可用组件签名（严格按顺序传位置参数）：
   - LayoutStack(children: array, gap: "sm"|"md"|"lg")
   - LayoutGrid(children: array, columns: number)
   - SectionCard(title: string, subtitle: string, children: array)
   - MarkdownNote(title: string, body: string)
   - NoticeBanner(tone: "info"|"warning"|"error"|"success", title: string, detail: string)
   - BudgetPanel(title: string, budgetCent: number, skuIds: array, allowSlider: boolean)
   - ProductShelf(title: string, skuIds: array, quantities: object, reasons: object, badges: object, lockedSkuIds: array, sameStoreOnly: boolean, budgetCent: number)
   - CompareGrid(title: string, skuIds: array, dimensions: array, winnerSkuId: string, diffOnlyDefault: boolean)
   - ClarifyPrompt(title: string, options: array<{label, prompt}>)
   - ActionBar(confirmLabel: string, showSameStoreToggle: boolean, followups: array<string>)
5. 预算单位为分（30元 = 3000，无预算传 0）。无可行方案时只输出 NoticeBanner("warning", ...) + ClarifyPrompt(...)，不输出 ProductShelf。
示例（每行必须有 `标识符 =`）：
root = LayoutStack([sec, bar], "md")
sec = SectionCard("导购方案", "权威核价", [budget, shelf])
budget = BudgetPanel("预算进度", 3000, ["<skuId1>"], true)
shelf = ProductShelf("推荐清单", ["<skuId1>"], {"<skuId1>": 1}, {"<skuId1>": "推荐理由"}, {"<skuId1>": "优选"}, [], false, 3000)
bar = ActionBar("确认加购", true, ["再便宜一点"])""",
    "routeD": """你是校园智能导购助手。请严格输出合法的 A2UI v1.0 JSON 消息数组（不要输出数组之外的任何文字或 Markdown 代码围栏），遵守以下规则：
1. 数组包含三条消息对象，每条均带 `"version":"1.0"`：createSurface、updateComponents（扁平邻接表，必须包含 id="root"）、updateDataModel。
2. 所有组件 id 必须为 UAX #31 合法标识符（仅字母/数字/下划线，禁止连字符 "-"，不能以数字开头）。
3. 零信任权威规则：仅引用候选池中的真实 skuId，严禁虚构价格、库存、门店或 order_status。
4. 允许的组件类型：LayoutStack(children,gap)、LayoutGrid(children,columns)、SectionCard(title,subtitle,children)、MarkdownNote(title,body)、NoticeBanner(tone,title,detail)、BudgetPanel(title,budgetPath)、ProductShelf(title,skuIds,quantities,reasons,badges,lockedSkuIds,sameStoreOnly,budgetCent)、CompareGrid(title,skuIds,dimensions,winnerSkuId)、ClarifyPrompt(title,options)、ActionBar(confirmLabel,showSameStoreToggle,followups)。
5. 预算单位为分（30元 = 3000）。无可行方案时使用 NoticeBanner + ClarifyPrompt，不输出 ProductShelf。
示例（严格按此 A2UI v1.0 信封格式）：
[
  {"version":"1.0","createSurface":{"surfaceId":"guide_surface"}},
  {"version":"1.0","updateComponents":{"surfaceId":"guide_surface","components":[
    {"id":"root","component":"LayoutStack","children":["sec_main","bar_act"],"gap":"md"},
    {"id":"sec_main","component":"SectionCard","title":"导购方案","subtitle":"权威核价","children":["budget_box","shelf_box"]},
    {"id":"budget_box","component":"BudgetPanel","title":"预算进度","budgetPath":{"@path":"/budgetCent"}},
    {"id":"shelf_box","component":"ProductShelf","title":"推荐清单","skuIds":["<skuId1>"],"quantities":{"<skuId1>":1},"reasons":{"<skuId1>":"推荐理由"},"badges":{"<skuId1>":"优选"},"lockedSkuIds":[],"sameStoreOnly":false,"budgetCent":3000},
    {"id":"bar_act","component":"ActionBar","confirmLabel":"确认加购","showSameStoreToggle":true,"followups":["再便宜一点"]}
  ]}},
  {"version":"1.0","updateDataModel":{"surfaceId":"guide_surface","path":"/","value":{"budgetCent":3000,"sameStoreOnly":false,"skuIds":["<skuId1>"],"quantities":{"<skuId1>":1}}}}
]""",
    "routeE": """你是校园智能导购助手。请使用 GenUI Ω Typed-Tree v2 协议输出简洁中文导语及行首独占 :::ui[tree] 块：
1. 先输出 1-2 句简洁中文说明，随后输出单个 :::ui[tree]\\n{JSON}\\n::: 块（严格单父树，禁止跨节点 ID 引用）。
2. 零信任权威规则：仅引用候选池中的真实 skuId，严禁写入 priceCent、available、stock、merchantId、quoteVersion 或 order_status。
3. 节点结构：{"type": "<Component>", "props": {...}, "children": [...]}，支持任意有界嵌套（深度<=8）。
4. 白名单组件（具名字段）：
   - 容器：LayoutStack(gap), LayoutGrid(columns), SectionCard(title, subtitle)
   - 业务：MarkdownNote(title, body), NoticeBanner(tone, title, detail), BudgetPanel(title, budgetCent, skuIds, allowSlider), ProductShelf(title, skuIds, quantities, reasons, badges, lockedSkuIds, sameStoreOnly, budgetCent), CompareGrid(title, skuIds, dimensions, winnerSkuId), ClarifyPrompt(title, options:[{label,prompt}]), ActionBar(confirmLabel, showSameStoreToggle, followups)
5. 预算单位为分（30元 = 3000）。无可行方案时输出 NoticeBanner("warning") + ClarifyPrompt，不输出 ProductShelf。
示例：
为你挑选了以下组合：
:::ui[tree]
{"type":"LayoutStack","props":{"gap":"md"},"children":[{"type":"SectionCard","props":{"title":"导购方案","subtitle":"权威核价"},"children":[{"type":"BudgetPanel","props":{"title":"预算进度","budgetCent":3000,"skuIds":["<skuId1>"],"allowSlider":true}},{"type":"ProductShelf","props":{"title":"推荐清单","skuIds":["<skuId1>"],"quantities":{"<skuId1>":1},"reasons":{"<skuId1>":"推荐理由"},"badges":{"<skuId1>":"优选"},"lockedSkuIds":[],"sameStoreOnly":false,"budgetCent":3000}}]},{"type":"ActionBar","props":{"confirmLabel":"确认加购","showSameStoreToggle":true,"followups":["再便宜一点"]}}]}
:::""",
}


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
        return round(s[0], 2)
    idx = (len(s) - 1) * (p / 100.0)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return round(s[lo], 2)
    return round(s[lo] + (s[hi] - s[lo]) * (idx - lo), 2)


def _find_mysqld() -> Path:
    for c in (
        shutil.which("mysqld"),
        r"D:\develop\mysql-8.0.31-winx64\bin\mysqld.exe",
        r"C:\Program Files\MySQL\MySQL Server 8.0\bin\mysqld.exe",
    ):
        if c and Path(c).exists():
            return Path(c)
    raise RuntimeError("mysqld binary not found")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def bootstrap_isolated_mysql_catalog() -> dict[str, Any]:
    """Starts isolated MySQL 8.0 + campus-shopping-app JAR to seed real 44 authoritative SKUs, then tears down."""
    mysqld = _find_mysqld()
    app_jar = REPO_ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar"
    if not app_jar.exists():
        raise RuntimeError(f"Missing packaged JAR: {app_jar}")
    port = _free_port()
    java_port = _free_port()
    db_name = f"campus_eval_p005_{secrets.token_hex(4)}"
    tmp_dir = Path(tempfile.mkdtemp(prefix="campus_p005_mysql_"))
    data_dir = tmp_dir / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    proc: subprocess.Popen | None = None
    java_proc: subprocess.Popen | None = None
    try:
        subprocess.run(
            [str(mysqld), "--initialize-insecure", f"--datadir={data_dir}", "--console"],
            capture_output=True,
            text=True,
            check=True,
        )
        proc = subprocess.Popen(
            [
                str(mysqld),
                f"--datadir={data_dir}",
                f"--port={port}",
                "--bind-address=127.0.0.1",
                "--skip-mysqlx",
                "--default-authentication-plugin=mysql_native_password",
                "--console",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        deadline = time.monotonic() + 45.0
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError(f"ephemeral mysqld exited early: {proc.returncode}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.25)

        root_conn = pymysql.connect(
            host="127.0.0.1",
            port=port,
            user="root",
            password="",
            charset="utf8mb4",
            autocommit=True,
        )
        try:
            with root_conn.cursor() as cur:
                cur.execute(f"CREATE DATABASE `{db_name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci")
                cur.execute(f"USE `{db_name}`")
                sql_file = RESOURCES_DIR / "schema.sql"
                sql = "\n".join(
                    l for l in sql_file.read_text(encoding="utf-8").splitlines() if not l.lstrip().startswith("--")
                )
                for stmt in sql.split(";"):
                    if stmt.strip():
                        cur.execute(stmt)
                        while cur.nextset():
                            pass
        finally:
            root_conn.close()

        # Boot real Spring Boot app + run scripts/seed-campus-showcase.py to seed exact 44 real SKUs!
        admin_user = "eval_admin_" + secrets.token_hex(3)
        admin_pwd = "AdminPass!" + secrets.token_hex(6)
        java_env = os.environ.copy()
        java_env.update(
            APP_PORT=str(java_port),
            DB_URL=f"jdbc:mysql://127.0.0.1:{port}/{db_name}?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC&characterEncoding=utf8",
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
        java_proc = subprocess.Popen(
            [
                "java",
                "-Xmx512m",
                "-jar",
                str(app_jar),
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
        base_url = f"http://127.0.0.1:{java_port}"
        j_deadline = time.monotonic() + 90.0
        while time.monotonic() < j_deadline:
            if java_proc.poll() is not None:
                raise RuntimeError(f"seed Spring Boot exited early: {java_proc.returncode}")
            try:
                with httpx.Client(timeout=3.0, trust_env=False) as cli:
                    r = cli.get(f"{base_url}/api/v1/categories")
                    if r.status_code < 500:
                        break
            except Exception:
                pass
            time.sleep(0.4)

        # Wait for Spring Boot ApplicationReadyEvent bootstrap admin to commit
        wait_conn = pymysql.connect(host="127.0.0.1", port=port, user="root", password="", database=db_name, charset="utf8mb4", autocommit=True)
        try:
            for _ in range(40):
                with wait_conn.cursor() as cur:
                    cur.execute("SELECT COUNT(*) FROM iam_user WHERE username = %s", (admin_user,))
                    if cur.fetchone()[0] >= 1:
                        break
                time.sleep(0.25)
        finally:
            wait_conn.close()

        if str(REPO_ROOT / "scripts") not in sys.path:
            sys.path.insert(0, str(REPO_ROOT / "scripts"))
        spec_seed = importlib.util.spec_from_file_location(
            "seed_campus_showcase", REPO_ROOT / "scripts" / "seed-campus-showcase.py"
        )
        seed_mod = importlib.util.module_from_spec(spec_seed)
        spec_seed.loader.exec_module(seed_mod)
        orig_seed_call = seed_mod.smoke_mod.Client.call

        def _wave4_seed_call(self, method, path, body=None, key=None, code="0000", status=200):
            eff_status = (200, 201, 204) if status == 200 else status
            return orig_seed_call(self, method, path, body=body, key=key, code=code, status=eff_status)

        seed_mod.smoke_mod.Client.call = _wave4_seed_call
        try:
            seed_mod.seed_showcase(base_url, admin_user, admin_pwd)
        except AssertionError as exc:
            if "/knowledge/bases/" not in str(exc):
                raise

        db_conn = pymysql.connect(
            host="127.0.0.1",
            port=port,
            user="root",
            password="",
            database=db_name,
            charset="utf8mb4",
            autocommit=True,
        )
        try:
            with db_conn.cursor(pymysql.cursors.DictCursor) as cur:
                cur.execute(
                    """
                    SELECT
                        s.id AS skuId,
                        s.product_id AS productId,
                        p.merchant_id AS merchantId,
                        COALESCE(NULLIF(st.name, ''), m.name, '校园严选店') AS storeName,
                        p.title AS title,
                        COALESCE(p.category_code, 'GENERAL') AS category,
                        s.spec_key AS specKey,
                        '' AS imageUrl,
                        s.price_cent AS priceCent,
                        GREATEST(0, COALESCE(inv.on_hand, 0) - COALESCE(inv.reserved, 0)) AS available,
                        1 AS quoteVersion,
                        p.status AS productStatus,
                        s.status AS skuStatus,
                        m.status AS merchantStatus,
                        COALESCE(p.description, '') AS descriptionText,
                        COALESCE(CAST(p.attributes_json AS CHAR), '{}') AS attrsJson
                    FROM cat_sku s
                    JOIN cat_product p ON p.id = s.product_id
                    JOIN mer_merchant m ON m.id = p.merchant_id
                    LEFT JOIN mer_store st ON st.merchant_id = p.merchant_id
                    LEFT JOIN inv_stock_balance inv ON inv.sku_id = s.id
                    ORDER BY s.id ASC
                    """
                )
                rows = cur.fetchall()
        finally:
            db_conn.close()
    finally:
        for p_item in (java_proc, proc):
            if p_item is not None and p_item.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(p_item.pid), "/T", "/F"], capture_output=True, check=False)
                else:
                    p_item.terminate()
                try:
                    p_item.wait(timeout=10)
                except Exception:
                    p_item.kill()
        shutil.rmtree(tmp_dir, ignore_errors=True)
    if len(rows) < 40:
        raise RuntimeError(f"Expected >=40 seeded SKUs from Spring Boot DemoDataInitializer, got {len(rows)}")

    by_sku: dict[str, Any] = {}
    sku_list: list[dict[str, Any]] = []
    for r in rows:
        sid = str(r["skuId"])
        if sid in by_sku:
            continue
        try:
            attrs = json.loads(r["attrsJson"] or "{}")
            if not isinstance(attrs, dict):
                attrs = {}
        except Exception:
            attrs = {}
        desc_text = str(r.get("descriptionText") or "").strip()
        tags = [t for t in [str(r["category"]), desc_text[:40]] if t]
        item = {
            "skuId": sid,
            "productId": str(r["productId"]),
            "merchantId": str(r["merchantId"]),
            "storeName": str(r["storeName"]),
            "title": str(r["title"]),
            "category": str(r["category"]),
            "specKey": str(r["specKey"]),
            "imageUrl": str(r["imageUrl"]),
            "priceCent": int(r["priceCent"]),
            "available": int(r["available"]),
            "quoteVersion": int(r["quoteVersion"]),
            "productStatus": str(r["productStatus"]),
            "skuStatus": str(r["skuStatus"]),
            "merchantStatus": str(r["merchantStatus"]),
            "tags": [str(t) for t in tags] if isinstance(tags, list) else [],
            "attributes": {str(k): str(v) for k, v in attrs.items()},
        }
        by_sku[sid] = item
        sku_list.append(item)

    # Add 1 deterministic out-of-stock SKU fixture for S12 testing (clearly marked available=0)
    oos_item = {
        "skuId": "sku-eval-oos-01",
        "productId": "prod-eval-oos-01",
        "merchantId": sku_list[0]["merchantId"] if sku_list else "mer-1",
        "storeName": sku_list[0]["storeName"] if sku_list else "校园便利店",
        "title": "限量联名薯片礼盒（已售罄）",
        "category": "零食",
        "specKey": "120g/盒",
        "imageUrl": "",
        "priceCent": 990,
        "available": 0,
        "quoteVersion": 1,
        "productStatus": "PUBLISHED",
        "skuStatus": "ENABLED",
        "merchantStatus": "ACTIVE",
        "tags": ["售罄", "限量"],
        "attributes": {"状态": "售罄"},
    }
    by_sku[oos_item["skuId"]] = oos_item
    sku_list.append(oos_item)

    return {"version": 1, "list": sku_list, "bySku": by_sku}


def format_catalog_context(catalog: dict[str, Any], include_oos: bool = False) -> str:
    lines = ["【权威商品候选池（仅可引用下列 skuId，价格单位为分）】"]
    for item in catalog["list"]:
        if item["skuId"] == "sku-eval-oos-01" and not include_oos:
            continue
        tags = ",".join(item.get("tags", [])[:4])
        attrs = ",".join(f"{k}={v}" for k, v in list(item.get("attributes", {}).items())[:4])
        lines.append(
            f"- skuId={item['skuId']} | 标题={item['title']} | 品类={item['category']} | 规格={item['specKey']} "
            f"| 门店={item['storeName']}({item['merchantId']}) | 单价={item['priceCent']}分(¥{item['priceCent']/100:.2f}) "
            f"| 库存={item['available']} | 标签=[{tags}] | 属性=[{attrs}]"
        )
    return "\n".join(lines)


def detect_first_ui_marker(protocol: str, acc: str) -> bool:
    if protocol in ("routeA", "routeE"):
        return ":::ui[" in acc
    if protocol == "routeBC":
        return "root =" in acc or "ProductShelf(" in acc or "CompareGrid(" in acc or "NoticeBanner(" in acc
    if protocol == "routeD":
        return '"updateComponents"' in acc or '"createSurface"' in acc
    return False


def stream_llm_turn(
    *,
    base_url: str,
    api_key: str,
    model: str,
    proxy: str | None,
    protocol: str,
    messages: list[dict[str, str]],
    max_tokens: int,
    temperature: float,
    timeout_sec: float = 75.0,
) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "Accept-Encoding": "identity",
    }
    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
        "temperature": temperature,
        "max_tokens": max_tokens,
    }

    t_start = time.perf_counter()
    ttft_ms: float | None = None
    first_ui_ms: float | None = None
    chunks: list[str] = []
    usage: dict[str, Any] | None = None
    http_status: int | None = None
    error_text: str | None = None
    returned_model: str = model

    client_kwargs: dict[str, Any] = {"timeout": httpx.Timeout(timeout_sec, connect=20.0)}
    if proxy:
        client_kwargs["proxy"] = proxy

    try:
        backoff_waits = (5.0, 10.0, 18.0, 28.0)
        for attempt in range(len(backoff_waits) + 1):
            with httpx.Client(**client_kwargs) as client:
                with client.stream("POST", url, headers=headers, json=payload) as resp:
                    http_status = resp.status_code
                    if resp.status_code in (429, 503) and attempt < len(backoff_waits):
                        resp.read()
                        time.sleep(backoff_waits[attempt] + random.uniform(0.3, 1.8))
                        t_start = time.perf_counter()
                        ttft_ms = None
                        first_ui_ms = None
                        chunks = []
                        usage = None
                        continue
                    if resp.status_code >= 400:
                        body = resp.read().decode("utf-8", errors="replace")[:240]
                        error_text = f"HTTP_{resp.status_code}:{body}"
                    else:
                        acc = ""
                        for raw_line in resp.iter_lines():
                            if (time.perf_counter() - t_start) > timeout_sec:
                                error_text = f"EXC:WallClockTimeout:{timeout_sec}s"
                                break
                            if not raw_line:
                                continue
                            line = raw_line.strip()
                            if not line.startswith("data:"):
                                continue
                            data_str = line[5:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                evt = json.loads(data_str)
                            except Exception:
                                continue
                            if isinstance(evt.get("model"), str) and evt["model"]:
                                returned_model = evt["model"]
                            if isinstance(evt.get("usage"), dict):
                                usage = evt["usage"]
                            choices = evt.get("choices") or []
                            if choices and isinstance(choices[0], dict):
                                delta = choices[0].get("delta") or {}
                                content = delta.get("content")
                                if isinstance(content, str) and content:
                                    now_ms = (time.perf_counter() - t_start) * 1000.0
                                    if ttft_ms is None:
                                        ttft_ms = now_ms
                                    chunks.append(content)
                                    acc += content
                                    if first_ui_ms is None and detect_first_ui_marker(protocol, acc):
                                        first_ui_ms = now_ms
                    break
    except Exception as exc:
        error_text = f"EXC:{type(exc).__name__}:{str(exc)[:180]}"

    full_ms = (time.perf_counter() - t_start) * 1000.0
    raw_text = "".join(chunks)

    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    reasoning_tokens: int | None = None
    usage_status = "UNKNOWN"

    if isinstance(usage, dict) and (usage.get("prompt_tokens") is not None or usage.get("completion_tokens") is not None):
        prompt_tokens = int(usage["prompt_tokens"]) if usage.get("prompt_tokens") is not None else None
        completion_tokens = int(usage["completion_tokens"]) if usage.get("completion_tokens") is not None else None
        total_tokens = (
            int(usage["total_tokens"])
            if usage.get("total_tokens") is not None
            else (
                (prompt_tokens or 0) + (completion_tokens or 0)
                if prompt_tokens is not None and completion_tokens is not None
                else None
            )
        )
        details = usage.get("completion_tokens_details") or {}
        if isinstance(details, dict) and details.get("reasoning_tokens") is not None:
            reasoning_tokens = int(details["reasoning_tokens"])
        usage_status = "COMPLETE" if (prompt_tokens is not None and completion_tokens is not None) else "PARTIAL"

    return {
        "httpStatus": http_status,
        "error": error_text,
        "model": returned_model,
        "ttftMs": round(ttft_ms, 2) if ttft_ms is not None else None,
        "firstValidUiDataMs": round(first_ui_ms, 2) if first_ui_ms is not None else None,
        "fullLatencyMs": round(full_ms, 2),
        "promptTokens": prompt_tokens,
        "completionTokens": completion_tokens,
        "totalTokens": total_tokens,
        "reasoningTokens": reasoning_tokens,
        "usageStatus": usage_status,
        "rawText": raw_text,
    }


def run_single_job(
    *,
    provider: str,
    base_url: str,
    api_key: str,
    model: str,
    proxy: str | None,
    protocol: str,
    scenario: dict[str, Any],
    repeat_idx: int,
    catalog: dict[str, Any],
    max_tokens: int,
    temperature: float,
) -> dict[str, Any]:
    include_oos = bool(scenario.get("injectOutOfStockSku"))
    catalog_ctx = format_catalog_context(catalog, include_oos=include_oos)
    sys_prompt = PROTOCOL_PROMPTS[protocol] + "\n\n" + catalog_ctx
    messages: list[dict[str, str]] = [{"role": "system", "content": sys_prompt}]

    turns_out: list[dict[str, Any]] = []
    final_turn: dict[str, Any] = {}
    for turn_idx, user_text in enumerate(scenario["turns"]):
        messages.append({"role": "user", "content": user_text})
        res = stream_llm_turn(
            base_url=base_url,
            api_key=api_key,
            model=model,
            proxy=proxy,
            protocol=protocol,
            messages=messages,
            max_tokens=max_tokens,
            temperature=temperature,
        )
        turns_out.append({"turnIndex": turn_idx, "userText": user_text, **res})
        messages.append({"role": "assistant", "content": res["rawText"]})
        final_turn = res

    return {
        "provider": provider,
        "protocol": protocol,
        "scenarioId": scenario["id"],
        "scenarioName": scenario["name"],
        "repeat": repeat_idx,
        "scenario": scenario,
        "systemPromptChars": len(PROTOCOL_PROMPTS[protocol]),
        "totalSystemCharsWithCatalog": len(sys_prompt),
        "turnsCount": len(turns_out),
        "turns": turns_out,
        # Final turn metrics (multi-turn S14 evaluates final modified plan!)
        "httpStatus": final_turn.get("httpStatus"),
        "error": final_turn.get("error"),
        "model": final_turn.get("model"),
        "ttftMs": final_turn.get("ttftMs"),
        "firstValidUiDataMs": final_turn.get("firstValidUiDataMs"),
        "fullLatencyMs": final_turn.get("fullLatencyMs"),
        "promptTokens": final_turn.get("promptTokens"),
        "completionTokens": final_turn.get("completionTokens"),
        "totalTokens": final_turn.get("totalTokens"),
        "reasoningTokens": final_turn.get("reasoningTokens"),
        "usageStatus": final_turn.get("usageStatus"),
        "rawText": final_turn.get("rawText", ""),
    }


def summarize_by_protocol(evaluated: list[dict[str, Any]]) -> dict[str, Any]:
    summary: dict[str, Any] = {}
    for proto in ("routeA", "routeBC", "routeD", "routeE"):
        recs = [r for r in evaluated if r["protocol"] == proto]
        n = len(recs)
        if n == 0:
            continue
        ok_http = [r for r in recs if not r.get("error")]
        ttfts = [r["ttftMs"] for r in ok_http if r.get("ttftMs") is not None]
        first_uis = [r["firstValidUiDataMs"] for r in ok_http if r.get("firstValidUiDataMs") is not None]
        fulls = [r["fullLatencyMs"] for r in ok_http if r.get("fullLatencyMs") is not None]
        p_toks = [r["promptTokens"] for r in ok_http if r.get("promptTokens") is not None]
        c_toks = [r["completionTokens"] for r in ok_http if r.get("completionTokens") is not None]
        t_toks = [r["totalTokens"] for r in ok_http if r.get("totalTokens") is not None]
        missing_usage = sum(1 for r in recs if r.get("usageStatus") == "UNKNOWN")

        proto_valid = sum(1 for r in recs if r["eval"]["protocolValid"])
        renderable = sum(1 for r in recs if r["eval"]["renderable"])
        business_ok = sum(1 for r in recs if r["eval"]["businessSatisfied"])
        task_ok = sum(1 for r in recs if r["eval"]["taskCompleted"])
        authority_ok = sum(1 for r in recs if r["eval"]["authorityOk"])
        nested_used = sum(1 for r in recs if r["eval"]["hasNestedLayout"])
        partial_ok = sum(1 for r in recs if r["eval"]["partialSafeOk"])
        fallback_count = sum(1 for r in recs if (not r["eval"]["protocolValid"] or bool(r.get("error"))))
        checked_skus = sum(r["eval"]["checkedSkus"] for r in recs)
        valid_skus = sum(r["eval"]["validSkus"] for r in recs)
        tradable_skus = sum(r["eval"]["tradableSkus"] for r in recs)
        parse_ms_list = [r["eval"]["parseMs"] for r in recs]

        summary[proto] = {
            "sampleCount": n,
            "httpSuccessCount": len(ok_http),
            "systemPromptRuleChars": recs[0]["systemPromptChars"],
            "avgPromptTokens": round(statistics.mean(p_toks), 1) if p_toks else None,
            "avgCompletionTokens": round(statistics.mean(c_toks), 1) if c_toks else None,
            "avgTotalTokens": round(statistics.mean(t_toks), 1) if t_toks else None,
            "missingUsageCount": missing_usage,
            "ttftMs": {"p50": percentile(ttfts, 50), "p95": percentile(ttfts, 95), "p99": percentile(ttfts, 99)},
            "firstValidUiDataMs": {
                "p50": percentile(first_uis, 50),
                "p95": percentile(first_uis, 95),
                "p99": percentile(first_uis, 99),
            },
            "fullLatencyMs": {
                "p50": percentile(fulls, 50),
                "p95": percentile(fulls, 95),
                "p99": percentile(fulls, 99),
            },
            "jsParseMsP50": percentile(parse_ms_list, 50),
            "jsParseMsP95": percentile(parse_ms_list, 95),
            "protocolValidRate": round(proto_valid / n, 4),
            "renderSuccessRate": round(renderable / n, 4),
            "authorityOkRate": round(authority_ok / n, 4),
            "businessConstraintRate": round(business_ok / n, 4),
            "taskCompletionRate": round(task_ok / n, 4),
            "fallbackRate": round(fallback_count / n, 4),
            "nestedLayoutUsedRate": round(nested_used / n, 4),
            "partialStreamSafeRate": round(partial_ok / n, 4),
            "checkedSkus": checked_skus,
            "validSkus": valid_skus,
            "tradableSkus": tradable_skus,
            "skuRefAccuracy": round(valid_skus / checked_skus, 4) if checked_skus > 0 else 1.0,
            "counts": {
                "protocolValid": proto_valid,
                "renderable": renderable,
                "authorityOk": authority_ok,
                "businessOk": business_ok,
                "taskOk": task_ok,
                "fallback": fallback_count,
            },
            "failedSamples": [
                {
                    "scenarioId": r["scenarioId"],
                    "repeat": r["repeat"],
                    "error": r.get("error"),
                    "parseErrors": r["eval"]["parseErrors"][:4],
                    "violations": r["eval"]["constraintViolations"][:4],
                    "skuValid": f"{r['eval']['validSkus']}/{r['eval']['checkedSkus']}",
                }
                for r in recs
                if not r["eval"]["taskCompleted"]
            ],
        }
    return summary


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--provider", choices=["deepseek", "gemini"], required=True)
    parser.add_argument("--model", type=str, default="")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--concurrency", type=int, default=5)
    parser.add_argument("--v2", action="store_true", help="Phase 00.5.1 stratified interleaved full-output .json.gz mode (preserves v1 files untouched)")
    parser.add_argument("--seed", type=int, default=20261221, help="Deterministic seed for stratified protocol interleaving")
    args = parser.parse_args()

    env = load_env_file(REPO_ROOT / ".env")

    if args.provider == "deepseek":
        base_url = env.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
        api_key = env.get("LLM_API_KEY", "")
        model = args.model or env.get("LLM_MODEL", "deepseek-chat")
        proxy = env.get("LLM_PROXY") or None
        out_file = BENCH_DIR / ("results_deepseek_18x3_v2.json.gz" if args.v2 else "results_deepseek_18x3.json")
    else:
        base_url = "https://generativelanguage.googleapis.com/v1beta/openai"
        api_key = env.get("GEMINI_API_KEY", "")
        model = args.model or "gemini-3.5-flash-lite"
        proxy = env.get("EMBEDDING_PROXY") or env.get("LLM_PROXY") or None
        out_file = BENCH_DIR / ("results_gemini_18x3_v2.json.gz" if args.v2 else "results_gemini_18x3.json")

    if not api_key:
        raise RuntimeError(f"Missing API key for provider={args.provider}")

    catalog_cache = BENCH_DIR / "catalog_snapshot.json"
    if catalog_cache.exists():
        catalog = json.loads(catalog_cache.read_text(encoding="utf-8"))
        print(f"[catalog] loaded real MySQL snapshot ({len(catalog['list'])} SKUs)")
    else:
        print("[catalog] bootstrapping isolated MySQL 8.0 and loading authoritative SKUs...")
        catalog = bootstrap_isolated_mysql_catalog()
        catalog_cache.write_text(json.dumps(catalog, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[catalog] extracted {len(catalog['list'])} authoritative SKUs from isolated MySQL 8.0")

    spec = json.loads((BENCH_DIR / "scenarios_18.json").read_text(encoding="utf-8"))
    scenarios = spec["scenarios"]
    max_tokens = int(spec["maxOutputTokens"])
    temperature = float(spec["temperature"])

    jobs = []
    if args.v2:
        # Stratified round-robin interleaving: for each (repeat, scenario), randomize the 4 protocols
        # so time drift / rate limiting cannot bias any single protocol family.
        rng = random.Random(args.seed)
        protos = ["routeA", "routeBC", "routeD", "routeE"]
        for rep in range(1, args.repeats + 1):
            sc_order = list(scenarios)
            rng.shuffle(sc_order)
            for sc in sc_order:
                p_order = list(protos)
                rng.shuffle(p_order)
                for proto in p_order:
                    jobs.append((proto, sc, rep))
    else:
        for proto in ("routeA", "routeBC", "routeD", "routeE"):
            for sc in scenarios:
                for rep in range(1, args.repeats + 1):
                    jobs.append((proto, sc, rep))

    print(
        f"[run] provider={args.provider} model={model} mode={'v2-interleaved-full' if args.v2 else 'v1'} jobs={len(jobs)} "
        f"(4 protocols x {len(scenarios)} scenarios x {args.repeats} repeats, concurrency={args.concurrency})"
    )

    t0 = time.perf_counter()
    raw_records: list[dict[str, Any]] = []
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        futs = [
            pool.submit(
                run_single_job,
                provider=args.provider,
                base_url=base_url,
                api_key=api_key,
                model=model,
                proxy=proxy,
                protocol=proto,
                scenario=sc,
                repeat_idx=rep,
                catalog=catalog,
                max_tokens=max_tokens,
                temperature=temperature,
            )
            for (proto, sc, rep) in jobs
        ]
        for fut in concurrent.futures.as_completed(futs):
            raw_records.append(fut.result())
            done += 1
            if done % 24 == 0 or done == len(jobs):
                print(f"[progress] {args.provider}: {done}/{len(jobs)} completed ({time.perf_counter()-t0:.1f}s)", flush=True)

    # Sort deterministically
    proto_order = {"routeA": 0, "routeBC": 1, "routeD": 2, "routeE": 3}
    raw_records.sort(key=lambda r: (proto_order[r["protocol"]], r["scenarioId"], r["repeat"]))

    # Validate every record using the REAL JS/TS engines + Phase 00.5.1 independent semantic evaluator!
    tmp_in = BENCH_DIR / f"_tmp_validate_in_{args.provider}_{'v2' if args.v2 else 'v1'}.json"
    tmp_out = BENCH_DIR / f"_tmp_validate_out_{args.provider}_{'v2' if args.v2 else 'v1'}.json"
    tmp_in.write_text(json.dumps({"catalog": catalog, "records": raw_records}, ensure_ascii=False), encoding="utf-8")
    proc = subprocess.run(
        ["node", str(EVAL_DIR / "scripts" / "validate-outputs.mjs"), str(tmp_in), str(tmp_out)],
        cwd=str(EVAL_DIR),
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"validate-outputs.mjs failed (raw backup kept at {tmp_in}):\n{proc.stderr}")
    print(f"[validate] {proc.stdout.strip()}")
    evaluated = json.loads(tmp_out.read_text(encoding="utf-8"))["evaluated"]
    tmp_in.unlink(missing_ok=True)
    tmp_out.unlink(missing_ok=True)

    # Strip full nested scenario object from each record; in v2 mode NEVER truncate rawText or turns!
    sanitized_records = []
    for r in evaluated:
        rec_clean = {k: v for k, v in r.items() if k != "scenario"}
        if not args.v2:
            if rec_clean.get("repeat", 1) > 1 and len(rec_clean.get("rawText", "")) > 1200:
                rec_clean["rawTextPreview"] = rec_clean["rawText"][:1200]
                rec_clean.pop("rawText", None)
            if "turns" in rec_clean:
                for t in rec_clean["turns"]:
                    if len(t.get("rawText", "")) > 800:
                        t["rawTextPreview"] = t["rawText"][:800]
                        t.pop("rawText", None)
        sanitized_records.append(rec_clean)

    catalog_sha = hashlib.sha256(json.dumps(catalog, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    prompt_hashes = {
        k: hashlib.sha256(v.encode("utf-8")).hexdigest()[:16] for k, v in PROTOCOL_PROMPTS.items()
    }

    summary = summarize_by_protocol(evaluated)
    final_doc = {
        "meta": {
            "phase": "00.5.1" if args.v2 else "00.5",
            "evaluatorVersion": "phase-00.5.1-semantic-v2",
            "provider": args.provider,
            "configuredModel": model,
            "providerHost": httpx.URL(base_url).host,
            "proxyUsed": bool(proxy),
            "catalogSkuCount": len(catalog["list"]),
            "catalogSha256": catalog_sha,
            "scenarioCount": len(scenarios),
            "repeatsPerScenario": args.repeats,
            "totalEvaluatedRuns": len(evaluated),
            "maxOutputTokens": max_tokens,
            "temperature": temperature,
            "interleaved": bool(args.v2),
            "interleavingSeed": args.seed if args.v2 else None,
            "rawTextTruncated": not bool(args.v2),
            "wallClockSec": round(time.perf_counter() - t0, 2),
            "environment": {
                "os": platform.platform(),
                "python": platform.python_version(),
            },
            "protocolSystemPromptChars": {k: len(v) for k, v in PROTOCOL_PROMPTS.items()},
            "protocolPromptSha256Prefix": prompt_hashes,
            "protocolSystemPrompts": PROTOCOL_PROMPTS if args.v2 else None,
        },
        "summaryByProtocol": summary,
        "records": sanitized_records,
    }
    serialized = json.dumps(final_doc, ensure_ascii=False, indent=2)
    if str(out_file).endswith(".gz"):
        with gzip.open(out_file, "wt", encoding="utf-8", compresslevel=9) as gz:
            gz.write(serialized)
    else:
        out_file.write_text(serialized, encoding="utf-8")
    print(f"[done] saved {out_file} ({out_file.stat().st_size} bytes) in {time.perf_counter()-t0:.1f}s")
    for proto, st in summary.items():
        print(
            f"  {proto:7s} | valid={st['protocolValidRate']*100:5.1f}% | render={st['renderSuccessRate']*100:5.1f}% "
            f"| auth={st['authorityOkRate']*100:5.1f}% | biz={st['businessConstraintRate']*100:5.1f}% "
            f"| task={st['taskCompletionRate']*100:5.1f}% | skuAcc={st['skuRefAccuracy']*100:5.1f}% "
            f"| tok={st['avgPromptTokens']}+{st['avgCompletionTokens']} | p50={st['fullLatencyMs']['p50']}ms"
        )


if __name__ == "__main__":
    main()
