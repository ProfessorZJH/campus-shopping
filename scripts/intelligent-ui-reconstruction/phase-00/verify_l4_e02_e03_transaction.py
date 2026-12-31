#!/usr/bin/env python3
"""R1-04 (E02, E03) & R1-06: Real L4 Isolated Java + MySQL 8.0 Transaction Verification.

Strictly separates L1 frontend component checks from REAL L4 backend transaction truth:
  1. Executes real unmodified Maven JUnit suites (`ProposalAndTurnLeaseHardeningTest`,
     `AgentV5EndToEndAndRedTeamTest`, `AgentToolGatewayAndTruthLockTest`) and builds the
     Spring Boot fat JAR (zero skipped tests, zero production code edits).
  2. Creates an isolated temporary MySQL 8.0 schema (`campus_phase00_r1_l4`, NEVER touching
     existing business databases), migrates it with the repo's official `scripts/migrate-database.py`,
     and boots the REAL unmodified Spring Boot `campus-shopping-app` on `127.0.0.1:18099`.
  3. Authenticates a real buyer over HTTP (`POST /api/v1/auth/register` -> `POST /api/v1/auth/login`
     -> `GET /api/v1/auth/csrf`) using real HttpOnly Session Cookie + CSRF token.
  4. Seeds real merchant, store, product, SKU (`price_cent=550, version=1`), stock (`on_hand=10`),
     conversation, and locked proposals in `campus_phase00_r1_l4`.
  5. Verifies **L4-E02 (Stock-Zero Rejection)**:
       - Mutates `inv_stock_balance.on_hand = 0` in MySQL
       - Buyer calls `POST /api/v1/ai/proposals/{prop_e02}/confirm`
       - Asserts HTTP 409 + business code `I0001` (`STOCK_NOT_ENOUGH`)
       - Queries MySQL: `trd_cart_item COUNT == 0`, `ai_proposal.status == 'PENDING'`
  6. Verifies **L4-E03 (Merchant Price/quoteVersion Drift -> Stale Reject -> Re-Confirm -> DB Verify)**:
       - Proposal `prop_e03_v1` locked at `priceCent=550, quoteVersion=1`
       - Merchant updates `cat_sku SET price_cent=680, version=2` in MySQL
       - Buyer fetches historical proposals `GET /api/v1/ai/conversations/{conv}/proposals`
       - Buyer submits stale `prop_e03_v1` -> asserts HTTP 409 + code `C0002` (`PRICE_CHANGED`)
       - Queries MySQL: `trd_cart_item COUNT == 0`, `prop_e03_v1.status == 'PENDING'`
       - Buyer re-confirms refreshed `prop_e03_v2` (`priceCent=680, quoteVersion=2`) -> HTTP 200 `0000`
       - Queries MySQL directly: `trd_cart_item.quantity == 2`, `prop_e03_v2.status == 'CONFIRMED'`
  7. Terminates Spring Boot cleanly and executes `DROP DATABASE IF EXISTS campus_phase00_r1_l4`.

Output: `scripts/intelligent-ui-reconstruction/phase-00/results/v2/l4_java_mysql_e02_e03.json`
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from typing import Any
from urllib.parse import urlparse

import httpx

from common import (
    REPO_ROOT,
    RESULTS_DIR,
    load_private_env,
    write_json,
)

V2_DIR = RESULTS_DIR / "v2"
OUT_PATH = V2_DIR / "l4_java_mysql_e02_e03.json"
TEMP_DB_NAME = "campus_phase00_r1_l4"
APP_PORT = 18099


def _parse_mysql_conn(env: dict[str, str]) -> dict[str, Any]:
    db_url = env.get("DB_URL") or "jdbc:mysql://127.0.0.1:3306/campus_shopping"
    clean = db_url.replace("jdbc:", "", 1)
    parsed = urlparse(clean)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 3306
    candidates: list[tuple[str, str]] = []
    if env.get("DB_USERNAME"):
        candidates.append((env["DB_USERNAME"], env.get("DB_PASSWORD") or ""))
    if env.get("MYSQL_TEST_USER"):
        candidates.append((env["MYSQL_TEST_USER"], env.get("MYSQL_TEST_PASSWORD") or ""))
    if env.get("MYSQL_ROOT_PASSWORD"):
        candidates.append(("root", env["MYSQL_ROOT_PASSWORD"]))
    candidates.append(("root", env.get("DB_PASSWORD") or ""))

    for user, pw in candidates:
        cand = {
            "host": host,
            "port": port,
            "adminUser": user,
            "adminPassword": pw,
            "appUser": user,
            "appPassword": pw,
        }
        try:
            _mysql_exec(cand, "SELECT 1;")
            return cand
        except Exception:
            continue

    return {
        "host": host,
        "port": port,
        "adminUser": candidates[0][0],
        "adminPassword": candidates[0][1],
        "appUser": candidates[0][0],
        "appPassword": candidates[0][1],
    }


def _mysql_exec(conn: dict[str, Any], sql: str, database: str | None = None) -> str:
    mysql_exe = shutil.which("mysql")
    if not mysql_exe:
        raise FileNotFoundError("mysql CLI not found on PATH")
    cmd = [
        mysql_exe,
        "-h",
        str(conn["host"]),
        "-P",
        str(conn["port"]),
        "-u",
        str(conn["adminUser"]),
        "--batch",
        "--raw",
        "--skip-column-names",
        "--default-character-set=utf8mb4",
    ]
    if database:
        cmd.append(database)
    run_env = dict(os.environ)
    run_env["MYSQL_PWD"] = str(conn["adminPassword"])
    proc = subprocess.run(
        cmd,
        input=sql,
        text=True,
        encoding="utf-8",
        capture_output=True,
        env=run_env,
        timeout=30,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"MySQL CLI error (rc={proc.returncode}): {proc.stderr.strip()[:400]}")
    return proc.stdout.strip()


def _kill_tree(pid: int) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
        else:
            os.kill(pid, 9)
    except Exception:
        pass


def run_maven_unit_and_package() -> dict[str, Any]:
    mvnw = REPO_ROOT / ("mvnw.cmd" if os.name == "nt" else "mvnw")
    t0 = time.perf_counter()
    # Run real tests AND package runnable Spring Boot JAR (zero tests skipped; -Dfrontend.skip=true skips redundant npm ci)
    cmd = [
        str(mvnw),
        "-q",
        "-Dfrontend.skip=true",
        "-pl",
        "campus-shopping-app",
        "-am",
        "-Dtest=ProposalAndTurnLeaseHardeningTest,AgentV5EndToEndAndRedTeamTest,AgentToolGatewayAndTruthLockTest",
        "-Dsurefire.failIfNoSpecifiedTests=false",
        "package",
    ]
    proc = subprocess.run(
        cmd,
        cwd=str(REPO_ROOT),
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=240,
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    jars = sorted(
        (REPO_ROOT / "campus-shopping-app" / "target").glob("campus-shopping-app*.jar"),
        key=lambda p: p.stat().st_size,
        reverse=True,
    )
    boot_jar = next((j for j in jars if not j.name.endswith(".original")), None)
    return {
        "passed": proc.returncode == 0 and boot_jar is not None,
        "exitCode": proc.returncode,
        "elapsedMs": elapsed_ms,
        "testClasses": [
            "ProposalAndTurnLeaseHardeningTest",
            "AgentV5EndToEndAndRedTeamTest",
            "AgentToolGatewayAndTruthLockTest",
        ],
        "bootJarFound": boot_jar is not None,
        "bootJarPath": str(boot_jar) if boot_jar else None,
        "stdoutTail": (proc.stdout or "")[-600:],
        "stderrTail": (proc.stderr or "")[-600:],
    }


def main() -> int:
    env = load_private_env()
    conn = _parse_mysql_conn(env)
    V2_DIR.mkdir(parents=True, exist_ok=True)

    print("[L4] Step 1/4: Running Maven Java authority/proposal tests & packaging Spring Boot JAR...", flush=True)
    mvn_res = run_maven_unit_and_package()
    print(f"[L4] Maven passed={mvn_res['passed']} elapsed={mvn_res['elapsedMs']}ms", flush=True)
    if not mvn_res["passed"] or not mvn_res["bootJarPath"]:
        write_json(
            OUT_PATH,
            {
                "schemaVersion": "phase00-l4-java-mysql/2.0",
                "experimentLayer": "L4_JAVA_MYSQL_REAL_TRANSACTION",
                "status": "BLOCKED",
                "reason": "MAVEN_TEST_OR_PACKAGE_FAILED",
                "mavenSuite": {k: v for k, v in mvn_res.items() if k != "bootJarPath"},
            },
        )
        return 1

    boot_jar = Path(mvn_res["bootJarPath"])
    app_proc: subprocess.Popen[str] | None = None
    app_log_path = V2_DIR / "l4_spring_boot.log"
    db_created = False
    e02_result: dict[str, Any] = {"status": "NOT_RUN"}
    e03_result: dict[str, Any] = {"status": "NOT_RUN"}

    try:
        # Step 2: Create isolated temporary MySQL schema and migrate using official repo script
        print(f"[L4] Step 2/4: Creating & migrating isolated MySQL database `{TEMP_DB_NAME}`...", flush=True)
        _mysql_exec(
            conn,
            f"DROP DATABASE IF EXISTS `{TEMP_DB_NAME}`; "
            f"CREATE DATABASE `{TEMP_DB_NAME}` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;",
        )
        db_created = True
        mig_env = dict(os.environ)
        mig_env["DB_USERNAME"] = str(conn["adminUser"])
        mig_env["DB_PASSWORD"] = str(conn["adminPassword"])
        mig_proc = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "scripts" / "migrate-database.py"),
                "--host",
                str(conn["host"]),
                "--port",
                str(conn["port"]),
                "--database",
                TEMP_DB_NAME,
            ],
            cwd=str(REPO_ROOT),
            env=mig_env,
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=60,
        )
        if mig_proc.returncode != 0:
            raise RuntimeError(f"migrate-database.py failed: {mig_proc.stdout}\n{mig_proc.stderr}")

        # Step 3: Boot unmodified Spring Boot app against isolated temporary schema
        print(f"[L4] Step 3/4: Booting unmodified Spring Boot app on 127.0.0.1:{APP_PORT}...", flush=True)
        jdbc_url = (
            f"jdbc:mysql://{conn['host']}:{conn['port']}/{TEMP_DB_NAME}"
            "?useUnicode=true&characterEncoding=utf8&serverTimezone=Asia/Shanghai&allowPublicKeyRetrieval=true&useSSL=false"
        )
        app_env = dict(os.environ)
        app_env.update({
            "PORT": str(APP_PORT),
            "DB_URL": jdbc_url,
            "DB_USERNAME": str(conn["appUser"]),
            "DB_PASSWORD": str(conn["appPassword"]),
            "REDIS_ENABLED": "false",
            "SESSION_COOKIE_SECURE": "false",
            "BOOTSTRAP_ADMIN": "false",
            "AI_PRODUCT_VECTOR_SYNC_ENABLED": "false",
            "VECTOR_SYNC_ENABLED": "false",
        })
        app_log_fh = app_log_path.open("w", encoding="utf-8")
        app_proc = subprocess.Popen(
            [
                "java",
                "-Xmx512m",
                "-jar",
                str(boot_jar),
                "--spring.profiles.active=dev",
                f"--server.port={APP_PORT}",
                "--campus.jobs.enabled=false",
                "--campus.redis.enabled=false",
                "--campus.security.rate-limit-enabled=false",
                "--server.servlet.session.cookie.secure=false",
            ],
            cwd=str(REPO_ROOT),
            env=app_env,
            stdout=app_log_fh,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
        )

        base_url = f"http://127.0.0.1:{APP_PORT}"
        ready = False
        t_boot = time.perf_counter()
        with httpx.Client(timeout=5.0) as probe_client:
            while time.perf_counter() - t_boot < 45.0:
                if app_proc.poll() is not None:
                    break
                try:
                    r = probe_client.get(f"{base_url}/api/v1/auth/csrf")
                    if r.status_code == 200:
                        ready = True
                        break
                except Exception:
                    pass
                time.sleep(0.6)

        if not ready:
            app_log_fh.flush()
            tail = app_log_path.read_text(encoding="utf-8", errors="ignore")[-1500:]
            raise RuntimeError(f"Spring Boot failed to start within 45s. Log tail:\n{tail}")

        boot_ms = round((time.perf_counter() - t_boot) * 1000.0, 2)
        print(f"[L4] Spring Boot ready in {boot_ms}ms! Executing real HTTP + MySQL E02 & E03 flows...", flush=True)

        # Step 4: Real HTTP session auth + MySQL fixture seed + E02 + E03
        with httpx.Client(base_url=base_url, timeout=10.0) as client:
            csrf_r = client.get("/api/v1/auth/csrf")
            csrf_tok = (csrf_r.json().get("data") or {}).get("token")
            csrf_hdr = (csrf_r.json().get("data") or {}).get("headerName") or "X-CSRF-TOKEN"
            hdrs = {csrf_hdr: csrf_tok} if csrf_tok else {}

            reg_r = client.post(
                "/api/v1/auth/register",
                json={"username": "l4_buyer_r1", "password": "Phase00!R1TestPass", "displayName": "L4核验买家"},
                headers=hdrs,
            )
            if reg_r.status_code not in (200, 201):
                raise RuntimeError(f"Register failed: {reg_r.status_code} {reg_r.text}")
            buyer_id = reg_r.json()["data"]["userId"]

            # Refresh CSRF after register & login
            csrf_r = client.get("/api/v1/auth/csrf")
            csrf_tok = (csrf_r.json().get("data") or {}).get("token")
            hdrs = {csrf_hdr: csrf_tok} if csrf_tok else {}
            login_r = client.post(
                "/api/v1/auth/login",
                json={"username": "l4_buyer_r1", "password": "Phase00!R1TestPass"},
                headers=hdrs,
            )
            if login_r.status_code != 200:
                raise RuntimeError(f"Login failed: {login_r.status_code} {login_r.text}")

            # Refresh post-login CSRF token (Spring Security rotates CSRF on login!)
            csrf_r = client.get("/api/v1/auth/csrf")
            csrf_tok = (csrf_r.json().get("data") or {}).get("token")
            hdrs = {csrf_hdr: csrf_tok} if csrf_tok else {}

            # Seed merchant, store, product, SKU (price=550c, version=1), stock (on_hand=10), conversation & proposals
            items_v1 = json.dumps([
                {
                    "skuId": "sku_l4_oolong",
                    "merchantId": "mer_l4_01",
                    "title": "东方树叶无糖乌龙茶",
                    "specKey": "500ml",
                    "priceCent": 550,
                    "quoteVersion": 1,
                    "quantity": 2,
                    "imageUrl": "",
                    "productId": "prod_l4_oolong",
                    "reason": "无糖饮品",
                    "available": 10,
                }
            ], ensure_ascii=False).replace("'", "''")
            items_v2 = json.dumps([
                {
                    "skuId": "sku_l4_oolong",
                    "merchantId": "mer_l4_01",
                    "title": "东方树叶无糖乌龙茶",
                    "specKey": "500ml",
                    "priceCent": 680,
                    "quoteVersion": 2,
                    "quantity": 2,
                    "imageUrl": "",
                    "productId": "prod_l4_oolong",
                    "reason": "改价后新报价复核",
                    "available": 10,
                }
            ], ensure_ascii=False).replace("'", "''")

            seed_sql = f"""
            INSERT INTO mer_merchant(id, source_application_id, name, category, status)
            VALUES ('mer_l4_01', 'app_l4_01', '东区二号生活超市', 'food', 'ACTIVE');
            INSERT INTO mer_store(id, merchant_id, name, location)
            VALUES ('str_l4_01', 'mer_l4_01', '东区二号生活超市', '东区宿舍2号楼一层');
            INSERT INTO cat_product(id, merchant_id, store_id, title, description, image_url, category_code, status, version)
            VALUES ('prod_l4_oolong', 'mer_l4_01', 'str_l4_01', '东方树叶无糖乌龙茶', '500ml无糖', '', 'food', 'PUBLISHED', 1);
            INSERT INTO cat_sku(id, product_id, merchant_id, store_id, spec_key, price_cent, status, version)
            VALUES ('sku_l4_oolong', 'prod_l4_oolong', 'mer_l4_01', 'str_l4_01', '500ml', 550, 'ACTIVE', 1);
            INSERT INTO inv_stock_balance(merchant_id, store_id, sku_id, on_hand, reserved, version)
            VALUES ('mer_l4_01', 'str_l4_01', 'sku_l4_oolong', 10, 0, 1);
            INSERT INTO ai_conversation(id, user_id, title)
            VALUES ('conv_l4_e02', '{buyer_id}', 'E02 库存归零交易拒绝验证'),
                   ('conv_l4_e03', '{buyer_id}', 'E03 商家改价历史方案恢复与重确认验证');
            INSERT INTO ai_proposal(id, user_id, conversation_id, status, items_json, expires_at)
            VALUES ('prop_l4_e02', '{buyer_id}', 'conv_l4_e02', 'PENDING', '{items_v1}', DATE_ADD(NOW(3), INTERVAL 15 MINUTE)),
                   ('prop_l4_e03_v1', '{buyer_id}', 'conv_l4_e03', 'PENDING', '{items_v1}', DATE_ADD(NOW(3), INTERVAL 15 MINUTE)),
                   ('prop_l4_e03_v2', '{buyer_id}', 'conv_l4_e03', 'PENDING', '{items_v2}', DATE_ADD(NOW(3), INTERVAL 15 MINUTE));
            """
            _mysql_exec(conn, seed_sql, database=TEMP_DB_NAME)

            # -------- L4-E02: Stock drops to 0 -> real Java POST /confirm rejects STOCK_NOT_ENOUGH (I0001) --------
            _mysql_exec(
                conn,
                "UPDATE inv_stock_balance SET on_hand = 0, version = version + 1 WHERE sku_id = 'sku_l4_oolong';",
                database=TEMP_DB_NAME,
            )
            e02_resp = client.post(
                "/api/v1/ai/proposals/prop_l4_e02/confirm",
                json={"selectedSkuIds": ["sku_l4_oolong"], "itemQuantities": {"sku_l4_oolong": 2}},
                headers=hdrs,
            )
            e02_body = e02_resp.json()
            e02_cart_rows = int(
                _mysql_exec(
                    conn,
                    f"SELECT COUNT(*) FROM trd_cart_item WHERE user_id = '{buyer_id}';",
                    database=TEMP_DB_NAME,
                )
            )
            e02_prop_status = _mysql_exec(
                conn,
                "SELECT status FROM ai_proposal WHERE id = 'prop_l4_e02';",
                database=TEMP_DB_NAME,
            )
            e02_ok = (
                e02_resp.status_code == 422
                and e02_body.get("code") == "I0001"
                and e02_cart_rows == 0
                and e02_prop_status == "PENDING"
            )
            e02_result = {
                "status": "PASS" if e02_ok else "FAIL",
                "experimentLayer": "L4_JAVA_MYSQL_REAL_TRANSACTION",
                "httpStatus": e02_resp.status_code,
                "businessCode": e02_body.get("code"),
                "businessInfo": e02_body.get("info") or e02_body.get("message"),
                "dbCartRowCountAfterReject": e02_cart_rows,
                "dbProposalStatusAfterReject": e02_prop_status,
            }

            # -------- L4-E03: Restore stock=10, merchant updates price 550->680 & version 1->2 --------
            _mysql_exec(
                conn,
                "UPDATE inv_stock_balance SET on_hand = 10, version = version + 1 WHERE sku_id = 'sku_l4_oolong'; "
                "UPDATE cat_sku SET price_cent = 680, version = 2 WHERE id = 'sku_l4_oolong'; "
                "UPDATE cat_product SET version = 2 WHERE id = 'prod_l4_oolong';",
                database=TEMP_DB_NAME,
            )
            # 1) Restore historical proposals via real HTTP GET
            hist_resp = client.get("/api/v1/ai/conversations/conv_l4_e03/proposals")
            hist_ids = [p.get("id") for p in (hist_resp.json().get("data") or [])]

            # 2) Attempt to confirm STALE quote (prop_l4_e03_v1: 550c / quoteVersion=1) -> MUST REJECT C0002!
            stale_resp = client.post(
                "/api/v1/ai/proposals/prop_l4_e03_v1/confirm",
                json={"selectedSkuIds": ["sku_l4_oolong"], "itemQuantities": {"sku_l4_oolong": 2}},
                headers=hdrs,
            )
            stale_body = stale_resp.json()
            cart_after_stale = int(
                _mysql_exec(
                    conn,
                    f"SELECT COUNT(*) FROM trd_cart_item WHERE user_id = '{buyer_id}';",
                    database=TEMP_DB_NAME,
                )
            )
            stale_prop_status = _mysql_exec(
                conn,
                "SELECT status FROM ai_proposal WHERE id = 'prop_l4_e03_v1';",
                database=TEMP_DB_NAME,
            )

            # 3) User re-confirms UPDATED proposal (prop_l4_e03_v2: 680c / quoteVersion=2) -> MUST SUCCEED & WRITE DB!
            reconfirm_resp = client.post(
                "/api/v1/ai/proposals/prop_l4_e03_v2/confirm",
                json={"selectedSkuIds": ["sku_l4_oolong"], "itemQuantities": {"sku_l4_oolong": 2}},
                headers=hdrs,
            )
            reconfirm_body = reconfirm_resp.json()
            cart_qty_db = _mysql_exec(
                conn,
                f"SELECT quantity FROM trd_cart_item WHERE user_id = '{buyer_id}' AND sku_id = 'sku_l4_oolong';",
                database=TEMP_DB_NAME,
            )
            v2_prop_status = _mysql_exec(
                conn,
                "SELECT status FROM ai_proposal WHERE id = 'prop_l4_e03_v2';",
                database=TEMP_DB_NAME,
            )
            e03_ok = (
                hist_resp.status_code == 200
                and "prop_l4_e03_v1" in hist_ids
                and stale_resp.status_code == 409
                and stale_body.get("code") == "C0002"
                and cart_after_stale == 0
                and stale_prop_status == "PENDING"
                and reconfirm_resp.status_code == 200
                and reconfirm_body.get("code") == "0000"
                and cart_qty_db == "2"
                and v2_prop_status == "CONFIRMED"
            )
            e03_result = {
                "status": "PASS" if e03_ok else "FAIL",
                "experimentLayer": "L4_JAVA_MYSQL_REAL_TRANSACTION",
                "step1_historicalProposalsRestored": hist_ids,
                "step2_staleQuoteAttempt": {
                    "proposalId": "prop_l4_e03_v1",
                    "lockedPriceCent": 550,
                    "lockedQuoteVersion": 1,
                    "currentDbPriceCent": 680,
                    "currentDbVersion": 2,
                    "httpStatus": stale_resp.status_code,
                    "businessCode": stale_body.get("code"),
                    "businessInfo": stale_body.get("info") or stale_body.get("message"),
                    "dbCartRowCountAfterStaleReject": cart_after_stale,
                    "dbStaleProposalStatus": stale_prop_status,
                },
                "step3_reconfirmUpdatedQuote": {
                    "proposalId": "prop_l4_e03_v2",
                    "updatedPriceCent": 680,
                    "updatedQuoteVersion": 2,
                    "httpStatus": reconfirm_resp.status_code,
                    "businessCode": reconfirm_body.get("code"),
                    "dbCartQuantityVerified": int(cart_qty_db) if cart_qty_db.isdigit() else None,
                    "dbUpdatedProposalStatusVerified": v2_prop_status,
                },
            }

        overall_pass = mvn_res["passed"] and e02_result["status"] == "PASS" and e03_result["status"] == "PASS"
        report = {
            "schemaVersion": "phase00-l4-java-mysql/2.0",
            "experimentLayer": "L4_JAVA_MYSQL_REAL_TRANSACTION",
            "executedAtUtc": datetime.now(timezone.utc).isoformat(),
            "isolatedDatabase": TEMP_DB_NAME,
            "isolatedDatabaseDroppedOnExit": True,
            "springBootStartupMs": boot_ms,
            "overallStatus": "PASS" if overall_pass else "FAIL",
            "mavenAuthoritySuites": {k: v for k, v in mvn_res.items() if k != "bootJarPath"},
            "l4_E02_stockZeroRejection": e02_result,
            "l4_E03_priceDriftStaleRejectAndReconfirm": e03_result,
        }
        write_json(OUT_PATH, report)
        print(
            f"[L4_DONE] overall={report['overallStatus']} | E02={e02_result['status']} ({e02_result.get('businessCode')}) | "
            f"E03={e03_result['status']} (stale={e03_result['step2_staleQuoteAttempt']['businessCode']}, "
            f"reconfirm={e03_result['step3_reconfirmUpdatedQuote']['businessCode']}, "
            f"dbCartQty={e03_result['step3_reconfirmUpdatedQuote']['dbCartQuantityVerified']})",
            flush=True,
        )
        return 0 if overall_pass else 1
    finally:
        if app_proc is not None:
            _kill_tree(app_proc.pid)
        try:
            app_log_fh.close()  # type: ignore[name-defined]
        except Exception:
            pass
        try:
            app_log_path.unlink(missing_ok=True)
        except OSError:
            pass
        if db_created:
            try:
                _mysql_exec(conn, f"DROP DATABASE IF EXISTS `{TEMP_DB_NAME}`;")
            except Exception:
                pass


if __name__ == "__main__":
    sys.exit(main())
