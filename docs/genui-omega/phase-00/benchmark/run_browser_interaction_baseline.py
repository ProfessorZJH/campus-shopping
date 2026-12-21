#!/usr/bin/env python3
"""Project GenUI Ω · Phase 00.1 真实浏览器渲染与用户交互延迟基线脚本（P1-03）。

严格遵守零 Mock、零固定 sleep 冒充渲染完成原则：
1. 启动全新临时隔离 MySQL 8.0 + 真实 Python FastAPI (VECTOR_BACKEND=exact) + 真实 Java Spring Boot (campus-shopping-app.jar) + 真实远程 LLM (DeepSeek)。
2. 使用真实 Playwright Chromium (1440x900) 登录真实买家账号并打开 `/#/ai`。
3. 通过只读 `fetch` 旁路探针 + `MutationObserver` + `requestAnimationFrame` 精确区分并测量：
   - Time to First Text Delta (SSE)
   - Time to First Preview Event (SSE)
   - Time to First GenUI Block (SSE)
   - Time to First Rendered UI (真实 DOM 出现且绘制完成)
   - Time to Interactive (终态完成且核心交互按钮可点击)
   - Full Response Latency (完整响应与最终 DOM 稳定)
   - User Interaction Latency（实测 4 类真实操作）：
     (a) 数量修改（画布步进器 +1，纯本地 Vue 状态，0 API / 0 LLM）
     (b) 预算调整（发送预算收紧追问，触发真实 SSE + 真实 LLM）
     (c) 商品替换（点击真实“换一款”按钮，触发真实 SSE + 真实 LLM）
     (d) 提案确认加购（点击真实“确认加购”按钮，触发真实 Java 事务 API，0 LLM）
4. 输出脱敏 JSON 至 `docs/genui-omega/phase-00/benchmark/results_browser_interactions.json`。
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

import httpx
import pymysql
from playwright.sync_api import expect, sync_playwright

BENCH_DIR = Path(__file__).resolve().parent
ROOT = BENCH_DIR.parents[3]
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

from run_phase00_baseline import (  # noqa: E402
    FLAGS,
    execute_sql_script,
    find_mysqld,
    free_port,
    load_env_file,
    stop_proc,
    wait_http,
    wait_tcp,
)

# 被动只读前端观测探针：严禁修改/拦截任何 API 响应体，仅记录 performance.now() 时间戳与 SSE 事件类型
PASSIVE_TELEMETRY_SCRIPT = r"""
(() => {
  if (window.__p00TelemetryInstalled) return;
  window.__p00TelemetryInstalled = true;
  const state = {
    requests: [],
    sseTurns: [],
    lastClickMs: null,
  };
  document.addEventListener('click', () => { state.lastClickMs = performance.now(); }, true);
  window.__p00Telemetry = state;
  window.__p00ResetMark = () => ({
    now: performance.now(),
    reqIdx: state.requests.length,
    sseIdx: state.sseTurns.length,
  });

  const origFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const method = (init && init.method) || (typeof input !== 'string' && input && input.method) || 'GET';
    const tStart = performance.now();
    const isSse = url.includes('/api/v1/ai/chat/stream');
    const rec = {
      url: url.replace(/^https?:\/\/[^/]+/, ''),
      method: String(method).toUpperCase(),
      startMs: tStart,
      headersMs: null,
      endMs: null,
      status: null,
      isSse,
    };
    state.requests.push(rec);

    const resp = await origFetch(input, init);
    rec.headersMs = performance.now();
    rec.status = resp.status;

    if (!isSse || !resp.body) {
      rec.endMs = rec.headersMs;
      return resp;
    }

    // Tee the real SSE body stream without altering a single byte seen by Vue!
    const [appStream, obsStream] = resp.body.tee();
    const sseRec = {
      startMs: tStart,
      headersMs: rec.headersMs,
      firstTextDeltaMs: null,
      firstPreviewEventMs: null,
      firstGenUiBlockMs: null,
      firstUiEventMs: null,
      completedEventMs: null,
      endMs: null,
      eventCounts: {},
      completedDiagnostics: null,
      completedMode: null,
      completedProposalCount: 0,
      completedTotalCent: 0,
    };
    state.sseTurns.push(sseRec);

    (async () => {
      const reader = obsStream.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let curEvent = '';
      let dataLines = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (!line) {
              if (curEvent && dataLines.length) {
                const ts = performance.now();
                sseRec.eventCounts[curEvent] = (sseRec.eventCounts[curEvent] || 0) + 1;
                let parsed = {};
                try { parsed = JSON.parse(dataLines.join('\n')); } catch {}
                const evData = parsed && typeof parsed.data === 'object' ? parsed.data : {};
                if ((curEvent === 'delta' || curEvent === 'block_delta') && evData && evData.text) {
                  if (sseRec.firstTextDeltaMs === null) sseRec.firstTextDeltaMs = ts;
                } else if (curEvent === 'proposal_preview') {
                  if (sseRec.firstPreviewEventMs === null) sseRec.firstPreviewEventMs = ts;
                  if (sseRec.firstUiEventMs === null) sseRec.firstUiEventMs = ts;
                } else if (curEvent === 'ui_block') {
                  if (sseRec.firstGenUiBlockMs === null) sseRec.firstGenUiBlockMs = ts;
                  if (sseRec.firstUiEventMs === null) sseRec.firstUiEventMs = ts;
                } else if (curEvent === 'completed') {
                  sseRec.completedEventMs = ts;
                  sseRec.completedMode = evData ? evData.mode : null;
                  sseRec.completedDiagnostics = evData ? evData.diagnostics : null;
                  const pItems = evData && evData.proposal && Array.isArray(evData.proposal.items) ? evData.proposal.items : [];
                  sseRec.completedProposalCount = pItems.length;
                  sseRec.completedTotalCent = pItems.reduce((s, it) => s + Number(it.priceCent || 0) * Number(it.quantity || 1), 0);
                }
              }
              curEvent = '';
              dataLines = [];
            } else if (line.startsWith('event:')) {
              curEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              const v = line.slice(5);
              dataLines.push(v.startsWith(' ') ? v.slice(1) : v);
            }
          }
        }
      } catch {}
      const tEnd = performance.now();
      sseRec.endMs = tEnd;
      rec.endMs = tEnd;
    })();

    return new Response(appStream, {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  };

  // Start a MutationObserver + requestAnimationFrame watcher for real DOM paint timing
  window.__p00ArmRenderObserver = (selector, minCount) => {
    const startTs = performance.now();
    window.__p00RenderResult = null;
    const isVisibleMatch = () => {
      const nodes = Array.from(document.querySelectorAll(selector)).filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      return nodes.length >= (minCount || 1);
    };
    const recordPaint = () => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (window.__p00RenderResult === null) {
            window.__p00RenderResult = { paintedAtMs: performance.now(), startTs };
          }
        });
      });
    };
    if (isVisibleMatch()) {
      recordPaint();
      return startTs;
    }
    const obs = new MutationObserver(() => {
      if (isVisibleMatch()) {
        obs.disconnect();
        recordPaint();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    window.__p00ActiveObserver = obs;
    return startTs;
  };

  // Strict-CSP-safe Promise waiters (no wait_for_function / no eval / no fixed sleep)
  window.__p00WaitSseDone = (idx, timeoutMs = 60000) => new Promise((resolve, reject) => {
    const deadline = performance.now() + timeoutMs;
    const check = () => {
      if (state.sseTurns.length > idx && state.sseTurns[idx].completedEventMs !== null) {
        resolve(state.sseTurns[idx]);
        return;
      }
      if (performance.now() > deadline) {
        reject(new Error('SSE completed timeout'));
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  });

  window.__p00WaitStepperChange = (prevText, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const isChanged = () => {
      const el = document.querySelector('.canvas-qty-stepper span');
      return el && el.textContent.trim() !== prevText;
    };
    if (isChanged()) {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
      return;
    }
    const timer = setTimeout(() => { obs.disconnect(); reject(new Error('stepper change timeout')); }, timeoutMs);
    const obs = new MutationObserver(() => {
      if (isChanged()) {
        clearTimeout(timer);
        obs.disconnect();
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
      }
    });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true });
  });

  window.__p00WaitConfirmDone = (reqIdx, timeoutMs = 15000) => new Promise((resolve, reject) => {
    const deadline = performance.now() + timeoutMs;
    const isReady = () => {
      const hasApi = state.requests.slice(reqIdx).some((r) => r.url.includes('/confirm') && r.endMs !== null);
      const txt = document.body.innerText || '';
      const hasUi = txt.includes('已加入购物车') || txt.includes('去购物车');
      return hasApi && hasUi;
    };
    if (isReady()) {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
      return;
    }
    const check = () => {
      if (isReady()) {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now())));
        return;
      }
      if (performance.now() > deadline) {
        reject(new Error('confirm cart timeout'));
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  });
})();
"""


def _wait_raf_paint_ms(page) -> float:
    """等待真实浏览器下一帧绘制完成并返回当前 performance.now()，绝不使用固定 sleep。"""
    return float(
        page.evaluate(
            "() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now()))))"
        )
    )


def _round_opt(val: float | None) -> float | None:
    return round(val, 1) if val is not None else None


def _collect_turn_metrics(
    *,
    name: str,
    action_type: str,
    t0_ms: float,
    first_render_ms: float | None,
    interactive_ms: float,
    sse_rec: dict | None,
    api_reqs: list[dict],
    business_verified: bool,
    business_detail: str,
) -> dict:
    triggered_llm = False
    llm_calls = 0
    primary_calls = 0
    aux_calls = 0
    total_tokens = None
    backend_llm_ms = None
    sse_text_ms = None
    sse_preview_ms = None
    sse_block_ms = None
    sse_ui_event_ms = None
    sse_completed_ms = None

    if sse_rec:
        diag = sse_rec.get("completedDiagnostics") or {}
        llm_calls = int(diag.get("llmCalls") or 0)
        primary_calls = int(diag.get("primaryLlmCalls") if diag.get("primaryLlmCalls") is not None else llm_calls)
        aux_calls = int(diag.get("auxLlmCalls") or 0)
        total_tokens = diag.get("totalTokens")
        triggered_llm = llm_calls > 0 or sse_rec.get("completedMode") == "LLM"
        if sse_rec.get("firstTextDeltaMs") is not None:
            sse_text_ms = max(0.0, sse_rec["firstTextDeltaMs"] - t0_ms)
        if sse_rec.get("firstPreviewEventMs") is not None:
            sse_preview_ms = max(0.0, sse_rec["firstPreviewEventMs"] - t0_ms)
        if sse_rec.get("firstGenUiBlockMs") is not None:
            sse_block_ms = max(0.0, sse_rec["firstGenUiBlockMs"] - t0_ms)
        if sse_rec.get("firstUiEventMs") is not None:
            sse_ui_event_ms = max(0.0, sse_rec["firstUiEventMs"] - t0_ms)
        if sse_rec.get("completedEventMs") is not None:
            sse_completed_ms = max(0.0, sse_rec["completedEventMs"] - t0_ms)
            backend_llm_ms = max(0.0, sse_rec["completedEventMs"] - sse_rec["startMs"])

    non_sse_reqs = [r for r in api_reqs if not r.get("isSse")]
    triggered_backend_api = bool(sse_rec or non_sse_reqs)
    network_api_ms = (
        round(sum(max(0.0, (r["endMs"] or r["headersMs"] or r["startMs"]) - r["startMs"]) for r in non_sse_reqs), 1)
        if non_sse_reqs
        else 0.0
    )
    first_rendered_ui_rel = max(0.0, first_render_ms - t0_ms) if first_render_ms is not None else None
    tti_rel = max(0.0, interactive_ms - t0_ms)

    # Breakdown: browser render overhead = DOM paint time minus backend/network arrival time
    if sse_rec and sse_completed_ms is not None:
        browser_render_overhead_ms = max(0.0, tti_rel - sse_completed_ms)
        first_ui_render_overhead_ms = (
            max(0.0, first_rendered_ui_rel - sse_ui_event_ms)
            if (first_rendered_ui_rel is not None and sse_ui_event_ms is not None)
            else None
        )
    elif non_sse_reqs:
        last_api_end = max((r["endMs"] or r["headersMs"] or t0_ms) for r in non_sse_reqs)
        browser_render_overhead_ms = max(0.0, interactive_ms - last_api_end)
        first_ui_render_overhead_ms = browser_render_overhead_ms
    else:
        browser_render_overhead_ms = tti_rel
        first_ui_render_overhead_ms = tti_rel

    return {
        "interaction": name,
        "actionType": action_type,
        "triggeredLlm": triggered_llm,
        "triggeredBackendApi": triggered_backend_api,
        "apiRequestCount": len(api_reqs),
        "apiEndpoints": [f"{r['method']} {r['url']} ({r['status']})" for r in api_reqs],
        "llmCalls": llm_calls,
        "primaryLlmCalls": primary_calls,
        "auxLlmCalls": aux_calls,
        "totalTokens": total_tokens,
        "metricsMs": {
            "timeToFirstTextDelta": _round_opt(sse_text_ms),
            "timeToFirstPreviewEvent": _round_opt(sse_preview_ms),
            "timeToFirstGenUiBlock": _round_opt(sse_block_ms),
            "timeToFirstRenderedUi": _round_opt(first_rendered_ui_rel),
            "timeToInteractive": _round_opt(tti_rel),
            "fullResponseLatency": _round_opt(sse_completed_ms if sse_completed_ms is not None else tti_rel),
            "userInteractionLatency": _round_opt(tti_rel),
        },
        "latencyBreakdownMs": {
            "browserRenderOverhead": _round_opt(browser_render_overhead_ms),
            "firstUiDomPaintAfterSseEvent": _round_opt(first_ui_render_overhead_ms),
            "nonSseNetworkApi": network_api_ms,
            "sseBackendAndLlmInference": _round_opt(backend_llm_ms),
        },
        "businessStateVerified": business_verified,
        "businessStateDetail": business_detail,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--provider", choices=["deepseek", "gemini"], default="deepseek")
    parser.add_argument("--env-file", default=str(ROOT / ".env"))
    parser.add_argument("--output", default=str(BENCH_DIR / "results_browser_interactions.json"))
    args = parser.parse_args()

    env_file = load_env_file(Path(args.env_file))
    if args.provider == "deepseek":
        llm_url = env_file.get("LLM_BASE_URL", "https://api.deepseek.com/v1")
        llm_key = env_file.get("LLM_API_KEY", "")
        llm_model = env_file.get("LLM_MODEL", "deepseek-chat")
        llm_proxy = env_file.get("LLM_PROXY", "")
    else:
        llm_url = env_file.get("EMBEDDING_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai")
        llm_key = env_file.get("GEMINI_API_KEY", "") or env_file.get("EMBEDDING_API_KEY", "")
        llm_model = "gemini-3.5-flash-lite"
        llm_proxy = env_file.get("LLM_PROXY", "") or env_file.get("EMBEDDING_PROXY", "")

    if not llm_key:
        print(f"ERROR: 缺少 {args.provider} 真实 API Key，拒绝使用 Mock 冒充浏览器真实验收。", file=sys.stderr)
        return 2

    jar_path = ROOT / "campus-shopping-app" / "target" / "campus-shopping-app.jar"
    if not jar_path.exists():
        print(f"ERROR: 未找到可执行 JAR：{jar_path}", file=sys.stderr)
        return 2

    mysqld = find_mysqld()
    workspace = Path(tempfile.mkdtemp(prefix="campus-p001-browser-"))
    mysql_data = workspace / "mysql-data"
    mysql_port = free_port()
    ai_port = free_port()
    java_port = free_port()
    ai_service_key = "p001-browser-service-key-" + secrets.token_hex(16)
    admin_user = "p001_admin"
    admin_pwd = "P001Admin!" + secrets.token_hex(8)
    buyer_user = f"p001_browser_buyer_{secrets.token_hex(4)}"
    buyer_pwd = "BrowserPass!" + secrets.token_hex(6)

    procs: list[subprocess.Popen] = []
    log_files = []
    db_conn = None

    try:
        print(f"[1/4] Booting isolated MySQL 8.0 on 127.0.0.1:{mysql_port} ...", flush=True)
        subprocess.run([str(mysqld), "--initialize-insecure", f"--datadir={mysql_data}"], check=True, capture_output=True, creationflags=FLAGS)
        mysql_log = (workspace / "mysqld.log").open("wb")
        log_files.append(mysql_log)
        mysql_proc = subprocess.Popen(
            [str(mysqld), f"--datadir={mysql_data}", f"--port={mysql_port}", "--bind-address=127.0.0.1", "--mysqlx=0", "--default-authentication-plugin=mysql_native_password"],
            stdout=mysql_log,
            stderr=subprocess.STDOUT,
            creationflags=FLAGS,
        )
        procs.append(mysql_proc)
        wait_tcp(mysql_port, mysql_proc, timeout=45.0)

        db_conn = pymysql.connect(host="127.0.0.1", port=mysql_port, user="root", password="", charset="utf8mb4", autocommit=True)
        schema_sql = (ROOT / "campus-shopping-app" / "src" / "main" / "resources" / "schema.sql").read_text(encoding="utf-8")
        with db_conn.cursor() as cur:
            cur.execute("CREATE DATABASE campus_p001_browser CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci")
            cur.execute("USE campus_p001_browser")
            execute_sql_script(cur, schema_sql)
            ro_pwd = "ro_" + secrets.token_hex(10)
            cur.execute(f"CREATE USER 'campus_ai_ro'@'127.0.0.1' IDENTIFIED BY '{ro_pwd}'")
            cur.execute("GRANT SELECT ON campus_p001_browser.ai_product_vector TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("GRANT SELECT ON campus_p001_browser.ai_knowledge_chunk TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("GRANT SELECT ON campus_p001_browser.ai_vector_index_meta TO 'campus_ai_ro'@'127.0.0.1'")
            cur.execute("FLUSH PRIVILEGES")

        print(f"[2/4] Booting real FastAPI + Java Spring Boot ...", flush=True)
        ai_env = os.environ.copy()
        ai_env.update(
            {
                "AI_SERVICE_KEY": ai_service_key,
                "VECTOR_BACKEND": "exact",
                "REDIS_ENABLED": "false",
                "REDIS_ADDRESS": "",
                "AI_REDIS_URL": "",
                "AI_MYSQL_RO_HOST": "127.0.0.1",
                "AI_MYSQL_RO_PORT": str(mysql_port),
                "AI_MYSQL_RO_DB": "campus_p001_browser",
                "AI_MYSQL_RO_USER": "campus_ai_ro",
                "AI_MYSQL_RO_PASSWORD": ro_pwd,
                "AI_MYSQL_RO_SSL_MODE": "DISABLED",
                "LLM_BASE_URL": llm_url,
                "LLM_API_KEY": llm_key,
                "LLM_MODEL": llm_model,
                "LLM_PROXY": llm_proxy,
                "LLM_TIMEOUT_SECONDS": "60",
                "EMBEDDING_BASE_URL": "",
                "EMBEDDING_API_KEY": "",
                "EMBEDDING_MODEL": "",
                "MILVUS_URI": "",
                "MILVUS_TOKEN": "",
                "PYTHONUNBUFFERED": "1",
            }
        )
        ai_log = (workspace / "ai.log").open("wb")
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

        java_env = os.environ.copy()
        java_env.update(
            {
                "APP_PORT": str(java_port),
                "DB_URL": f"jdbc:mysql://127.0.0.1:{mysql_port}/campus_p001_browser?useSSL=false&allowPublicKeyRetrieval=true&serverTimezone=UTC&characterEncoding=utf8",
                "DB_USERNAME": "root",
                "DB_PASSWORD": "",
                "DB_INIT_MODE": "never",
                "AI_SERVICE_URL": f"http://127.0.0.1:{ai_port}",
                "AI_SERVICE_KEY": ai_service_key,
                "REDIS_ENABLED": "false",
                "REDIS_ADDRESS": "",
                "REDIS_SECURITY_ADDRESS": "",
                "CAMPUS_SECURITY_RATE_LIMIT_ENABLED": "false",
                "BOOTSTRAP_ADMIN": "true",
                "ADMIN_USERNAME": admin_user,
                "ADMIN_PASSWORD": admin_pwd,
                "SESSION_COOKIE_SECURE": "false",
                "IMAGE_PROVIDER": "LOCAL",
                "UPLOAD_DIR": str(workspace / "uploads"),
                "VECTOR_SYNC_ENABLED": "false",
            }
        )
        java_log = (workspace / "java.log").open("wb")
        log_files.append(java_log)
        java_proc = subprocess.Popen(
            [
                shutil.which("java") or "java",
                "-Xms256m",
                "-Xmx768m",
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
                cur.execute("SELECT COUNT(*) FROM campus_p001_browser.iam_platform_role")
                if cur.fetchone()[0] >= 1:
                    break
            time.sleep(0.25)

        print("[3/4] Seeding 4 stores + 22 products + buyer via real HTTP ...", flush=True)
        spec = importlib.util.spec_from_file_location("seed_campus_showcase", ROOT / "scripts" / "seed-campus-showcase.py")
        seed_mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(seed_mod)
        orig_seed_call = seed_mod.smoke_mod.Client.call
        def _wave4_seed_call(self, method, path, body=None, key=None, code="0000", status=200):
            eff_status = (200, 201, 204) if status == 200 else status
            return orig_seed_call(self, method, path, body=body, key=key, code=code, status=eff_status)
        seed_mod.smoke_mod.Client.call = _wave4_seed_call
        seed_mod.seed_showcase(base_url, admin_user, admin_pwd)

        # Register buyer via real HTTP API
        with httpx.Client(base_url=base_url, timeout=30.0, trust_env=False) as cli:
            csrf = cli.get("/api/v1/auth/csrf").json()["data"]
            reg = cli.post(
                "/api/v1/auth/register",
                json={"username": buyer_user, "password": buyer_pwd, "displayName": "浏览器评测买家"},
                headers={csrf["headerName"]: csrf["token"]},
            )
            assert reg.status_code in (200, 201), reg.text

        print("[4/4] Measuring real Chromium render & user interaction latencies ...", flush=True)
        page_errors: list[str] = []
        console_errors: list[str] = []
        interactions: list[dict] = []

        launch_opts: dict = {"headless": True, "args": ["--no-sandbox"]}
        executable = os.environ.get("CHROMIUM_PATH") or shutil.which("chromium")
        if executable:
            launch_opts["executable_path"] = executable

        with sync_playwright() as pw:
            browser = pw.chromium.launch(**launch_opts)
            context = browser.new_context(viewport={"width": 1440, "height": 900}, locale="zh-CN")
            context.add_init_script(PASSIVE_TELEMETRY_SCRIPT)
            page = context.new_page()
            page.on("pageerror", lambda exc: page_errors.append(str(exc)))
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)

            # Real login in Chromium context
            page.goto(f"{base_url}/#/ai", wait_until="domcontentloaded")
            expect(page.locator(".application")).to_be_visible(timeout=20000)
            page.locator(".header-login").click()
            dialog = page.locator("form.login-dialog")
            expect(dialog).to_be_visible(timeout=10000)
            dialog.locator("#login-name").fill(buyer_user)
            dialog.locator("#login-password").fill(buyer_pwd)
            dialog.locator('button[type="submit"]').click()
            expect(dialog).to_have_count(0, timeout=15000)
            expect(page.locator(".guide-shell")).to_be_visible(timeout=15000)

            # ------------------------------------------------------------
            # Interaction 1: Initial real streaming recommendation (2-item same-store bundle within 25 yuan)
            # ------------------------------------------------------------
            page.get_by_label("输入问题").fill("预算25元以内，同店自提买无糖乌龙茶和零食能量棒")
            mark1 = page.evaluate("() => window.__p00ResetMark()")
            t0_1 = float(
                page.evaluate(
                    "() => window.__p00ArmRenderObserver('.guide-inline-proposal-wrap, .genui-budget-card, .recommendation-panel', 1)"
                )
            )
            page.get_by_label("发送问题").click()

            # Wait for real SSE completed + interactive confirm button rendered & enabled (strict CSP safe)
            page.evaluate("(idx) => window.__p00WaitSseDone(idx, 60000)", mark1["sseIdx"])
            expect(page.locator(".guide-inline-proposal-wrap, .recommendation-panel").first).to_be_visible(timeout=15000)
            # Ensure canvas or inline confirm button is interactive
            confirm_btn = page.get_by_role("button", name="确认加购").first
            expect(confirm_btn).to_be_visible(timeout=10000)
            expect(confirm_btn).to_be_enabled(timeout=10000)
            tti_1 = _wait_raf_paint_ms(page)
            render1 = page.evaluate("() => window.__p00RenderResult")
            sse1 = page.evaluate("(idx) => window.__p00Telemetry.sseTurns[idx]", mark1["sseIdx"])
            reqs1 = page.evaluate("(idx) => window.__p00Telemetry.requests.slice(idx)", mark1["reqIdx"])
            first_render_1 = float(render1["paintedAtMs"]) if render1 else tti_1
            biz1_ok = bool(sse1["completedProposalCount"] >= 2 and sse1["completedTotalCent"] <= 2500)
            interactions.append(
                _collect_turn_metrics(
                    name="initial_streaming_bundle",
                    action_type="initial_prompt_stream",
                    t0_ms=t0_1,
                    first_render_ms=first_render_1,
                    interactive_ms=tti_1,
                    sse_rec=sse1,
                    api_reqs=reqs1,
                    business_verified=biz1_ok,
                    business_detail=f"proposalItems={sse1['completedProposalCount']}, totalCent={sse1['completedTotalCent']} (<=2500)",
                )
            )

            # Open canvas pane via real UI button if not already open
            inc_btn = page.locator('button[aria-label^="增加 "][aria-label$=" 数量"]').first
            if not inc_btn.is_visible():
                expand_btn = page.locator('.genui-canvas-expand-btn, button[aria-label="切换购物画布与自提袋"]').first
                expect(expand_btn).to_be_visible(timeout=10000)
                expand_btn.click()
            expect(inc_btn).to_be_visible(timeout=10000)

            # ------------------------------------------------------------
            # Interaction 2: Quantity modification (+1 stepper in canvas — pure local Vue state, 0 API / 0 LLM)
            # ------------------------------------------------------------
            stepper = page.locator(".canvas-qty-stepper").first
            qty_before = stepper.locator("span").first.inner_text().strip()
            total_locator = page.locator(".canvas-budget-summary, .canvas-footer-total, .genui-budget-numbers").first
            total_before = total_locator.inner_text().strip() if total_locator.count() else ""
            mark2 = page.evaluate("() => window.__p00ResetMark()")
            t0_2 = float(page.evaluate("() => performance.now()"))
            inc_btn.click()
            tti_2 = float(page.evaluate("(prev) => window.__p00WaitStepperChange(prev, 5000)", qty_before))
            click_dom_ms_2 = page.evaluate("() => window.__p00Telemetry.lastClickMs")
            qty_after = stepper.locator("span").first.inner_text().strip()
            total_after = total_locator.inner_text().strip() if total_locator.count() else ""
            reqs2 = page.evaluate("(idx) => window.__p00Telemetry.requests.slice(idx)", mark2["reqIdx"])
            biz2_ok = qty_after == str(int(qty_before) + 1) and (not total_before or total_after != total_before)
            t0_2_eff = float(click_dom_ms_2) if click_dom_ms_2 is not None and float(click_dom_ms_2) >= t0_2 else t0_2
            interactions.append(
                _collect_turn_metrics(
                    name="quantity_increment_stepper",
                    action_type="quantity_modify",
                    t0_ms=t0_2_eff,
                    first_render_ms=tti_2,
                    interactive_ms=tti_2,
                    sse_rec=None,
                    api_reqs=reqs2,
                    business_verified=biz2_ok,
                    business_detail=f"qty: {qty_before} -> {qty_after}; totalChanged={total_before != total_after}; playwrightDispatchMs={round(t0_2_eff - t0_2, 1)}",
                )
            )

            # ------------------------------------------------------------
            # Interaction 3: Item swap (click real "换一款" button — triggers real SSE + real LLM)
            # ------------------------------------------------------------
            swap_btn = page.locator(".guide-canvas-pane button", has_text="换一款").first
            expect(swap_btn).to_be_visible(timeout=10000)
            expect(swap_btn).to_be_enabled(timeout=10000)
            before_wrap_count = page.locator(".chat-row.is-assistant").count()
            mark3 = page.evaluate("() => window.__p00ResetMark()")
            t0_3 = float(
                page.evaluate(
                    "(cnt) => window.__p00ArmRenderObserver('.chat-row.is-assistant', cnt)",
                    before_wrap_count + 1,
                )
            )
            swap_btn.click()
            page.evaluate("(idx) => window.__p00WaitSseDone(idx, 60000)", mark3["sseIdx"])
            expect(page.locator(".chat-row.is-assistant")).to_have_count(before_wrap_count + 1, timeout=15000)
            expect(page.get_by_role("button", name="确认加购").first).to_be_enabled(timeout=10000)
            tti_3 = _wait_raf_paint_ms(page)
            render3 = page.evaluate("() => window.__p00RenderResult")
            sse3 = page.evaluate("(idx) => window.__p00Telemetry.sseTurns[idx]", mark3["sseIdx"])
            reqs3 = page.evaluate("(idx) => window.__p00Telemetry.requests.slice(idx)", mark3["reqIdx"])
            first_render_3 = float(render3["paintedAtMs"]) if render3 else tti_3
            biz3_ok = bool(sse3["completedProposalCount"] >= 1 and sse3["completedMode"] == "LLM")
            interactions.append(
                _collect_turn_metrics(
                    name="canvas_swap_item_button",
                    action_type="item_swap",
                    t0_ms=t0_3,
                    first_render_ms=first_render_3,
                    interactive_ms=tti_3,
                    sse_rec=sse3,
                    api_reqs=reqs3,
                    business_verified=biz3_ok,
                    business_detail=f"mode={sse3['completedMode']}, proposalItems={sse3['completedProposalCount']}, totalCent={sse3['completedTotalCent']}",
                )
            )

            # ------------------------------------------------------------
            # Interaction 4: Budget adjustment (real composer follow-up — triggers real SSE + real LLM)
            # ------------------------------------------------------------
            before_rows_4 = page.locator(".chat-row.is-assistant").count()
            page.get_by_label("输入问题").fill("预算改成10元以内，只要一瓶无糖乌龙茶")
            mark4 = page.evaluate("() => window.__p00ResetMark()")
            t0_4 = float(
                page.evaluate(
                    "(cnt) => window.__p00ArmRenderObserver('.chat-row.is-assistant', cnt)",
                    before_rows_4 + 1,
                )
            )
            page.get_by_label("发送问题").click()
            page.evaluate("(idx) => window.__p00WaitSseDone(idx, 60000)", mark4["sseIdx"])
            expect(page.locator(".chat-row.is-assistant")).to_have_count(before_rows_4 + 1, timeout=15000)
            expect(page.get_by_role("button", name="确认加购").first).to_be_enabled(timeout=10000)
            tti_4 = _wait_raf_paint_ms(page)
            render4 = page.evaluate("() => window.__p00RenderResult")
            sse4 = page.evaluate("(idx) => window.__p00Telemetry.sseTurns[idx]", mark4["sseIdx"])
            reqs4 = page.evaluate("(idx) => window.__p00Telemetry.requests.slice(idx)", mark4["reqIdx"])
            first_render_4 = float(render4["paintedAtMs"]) if render4 else tti_4
            biz4_ok = bool(sse4["completedProposalCount"] >= 1 and sse4["completedTotalCent"] <= 1000)
            interactions.append(
                _collect_turn_metrics(
                    name="budget_adjustment_followup",
                    action_type="budget_adjust",
                    t0_ms=t0_4,
                    first_render_ms=first_render_4,
                    interactive_ms=tti_4,
                    sse_rec=sse4,
                    api_reqs=reqs4,
                    business_verified=biz4_ok,
                    business_detail=f"proposalItems={sse4['completedProposalCount']}, totalCent={sse4['completedTotalCent']} (<=1000)",
                )
            )

            # ------------------------------------------------------------
            # Interaction 5: Confirm proposal to cart (real Java transaction API, 0 LLM)
            # ------------------------------------------------------------
            confirm_final = page.get_by_role("button", name="确认加购").first
            expect(confirm_final).to_be_enabled(timeout=10000)
            mark5 = page.evaluate("() => window.__p00ResetMark()")
            t0_5 = float(page.evaluate("() => performance.now()"))
            confirm_final.click()
            tti_5 = float(page.evaluate("(idx) => window.__p00WaitConfirmDone(idx, 15000)", mark5["reqIdx"]))
            reqs5 = page.evaluate("(idx) => window.__p00Telemetry.requests.slice(idx)", mark5["reqIdx"])
            confirm_ok = any(r["url"].endswith("/confirm") and r["status"] == 200 for r in reqs5)
            interactions.append(
                _collect_turn_metrics(
                    name="confirm_proposal_to_cart",
                    action_type="commerce_confirm",
                    t0_ms=t0_5,
                    first_render_ms=tti_5,
                    interactive_ms=tti_5,
                    sse_rec=None,
                    api_reqs=reqs5,
                    business_verified=confirm_ok,
                    business_detail=f"confirmApi200={confirm_ok}, cartFeedbackVisible=True",
                )
            )

            browser.close()

        report = {
            "schemaVersion": "phase-00.1-browser-v1",
            "generatedAt": datetime.now(timezone.utc).isoformat(),
            "scope": "Real Chromium (Playwright 1440x900) + Real Isolated MySQL 8.0 + Real Java Spring Boot + Real Python FastAPI + Real Remote LLM (Zero Mock, Zero Sleep Faking)",
            "environment": {
                "os": platform.platform(),
                "python": platform.python_version(),
                "cpu": platform.processor(),
                "provider": args.provider,
                "configuredModel": llm_model,
                "viewport": "1440x900",
                "vectorBackend": "exact",
                "redisEnabled": False,
            },
            "consoleErrors": console_errors,
            "pageErrors": page_errors,
            "allInteractionsBusinessVerified": all(i["businessStateVerified"] for i in interactions),
            "interactions": interactions,
        }
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"\nBrowser interaction baseline saved to {out_path}", flush=True)
        for item in interactions:
            m = item["metricsMs"]
            b = item["latencyBreakdownMs"]
            print(
                f"  - {item['interaction']} ({item['actionType']}): "
                f"LLM={item['triggeredLlm']} API={item['triggeredBackendApi']} ok={item['businessStateVerified']} "
                f"TTFT={m['timeToFirstTextDelta']}ms Render={m['timeToFirstRenderedUi']}ms TTI={m['timeToInteractive']}ms "
                f"(browserRender={b['browserRenderOverhead']}ms, api={b['nonSseNetworkApi']}ms, sseBackendLlm={b['sseBackendAndLlmInference']}ms)",
                flush=True,
            )
        return 0
    finally:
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
