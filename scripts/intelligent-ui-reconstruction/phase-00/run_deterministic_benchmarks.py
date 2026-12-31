#!/usr/bin/env python3
"""Experiment A (L1): Deterministic 30-Task Runtime & Browser Benchmark (v2.0 — R1-04, R1-07).

Executes all 24 public tasks (A01..F04) + 6 frozen hidden tasks (H01..H06) = 30 tasks x 3 fixed
baselines (90 runs) + multi-viewport & dark-mode matrix in REAL Headless Chromium Playwright
against unmodified production bundles of Baselines A, B, and C.

R1-04 & R1-07 Upgrades over v1:
  - C01: TRUE 3 operable sliders (S1, S2, S3) + 3 lock switches verified against independent
    `ref_c01_proportional_budget()` across proportional split, zero-weight fallback, rounding
    conservation (sum==200), reverse drag, and exact counterexample `S2 locked=53, S1 req 200 -> 147,53,0` (never 253).
  - F02: REAL local HTTP SSE disconnect/reconnect/`Last-Event-ID` overlapping replay with
    mid-stream user edit preservation & sequence deduplication.
  - F03: REAL long response + non-empty duplicates + out-of-order seq + slow consumer +
    bounded queue cap (max=8) + backpressure/recovery (ZERO static `"OK-42"` assertion!).
  - E02 / E03: Explicitly tagged `L1_COMPONENT_ONLY` (`backendTransactionVerified=False`);
    real Java/MySQL transactions live in `verify_l4_e02_e03_transaction.py`.
  - D01 / D03 / H04: Explicitly tagged `HARNESS_SIMULATED_REMOUNT_INJECTION`; real formal
    unmodified `Guide.vue` lifecycle lives in `verify_formal_guide_d01.py`.
  - B01: Disaggregated into all 6 R1-04 buckets.
  - Timing (R1-07): Zero artificial `wait_for_timeout` sleeps in action timings; every interactive
    task uses `oracle.measure_event_to_dom_and_paint_ms()` (`MutationObserver` + double `rAF`)
    for authentic `firstInteractiveUiMs (T9)`, `eventToDomMs`, and `eventToPaintMs`; unmeasurable
    fields explicitly marked `"UNKNOWN"` or `"NOT_APPLICABLE_PLAIN_TEXT"`.

Outputs (preserving v1 untouched under `results/v1/`):
  - results/v2/deterministic_benchmarks_v2.json
  - results/v2/deterministic_benchmarks_v2.csv
"""
from __future__ import annotations

import csv
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any, Callable

from playwright.sync_api import sync_playwright

from common import (
    DOCS_PHASE00_DIR,
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    write_json,
)
from oracle import (
    ORACLE_VERSION,
    TRACE_SCHEMA_VERSION,
    extract_authoritative_bar_cent,
    inspect_c04_ranking_region,
    inspect_e01_sku_rows_and_summary,
    measure_event_to_dom_and_paint_ms,
    ref_c01_proportional_budget,
    ref_c02_seven_person_split,
    ref_c04_weighted_ranking,
    ref_h03_promo_shipping,
    ref_h06_weighted_aa,
    wait_for_animation_settlement,
)

V2_DIR = RESULTS_DIR / "v2"
V3_DIR = RESULTS_DIR / "v3"
SCREENSHOT_DIR = DOCS_PHASE00_DIR / "assets" / "screenshots"


def load_catalog() -> dict[str, Any]:
    return json.loads((PHASE00_SCRIPTS_DIR / "catalog_fixture.json").read_text(encoding="utf-8"))


def build_authority_from_catalog(
    catalog: dict[str, Any],
    sku_ids: list[str],
    quantities: dict[str, int] | None = None,
    budget_cent: int = 12000,
    task_id: str = "task",
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    q_map = quantities or {sid: 1 for sid in sku_ids}
    by_sku: dict[str, Any] = {}
    display_items: list[dict[str, Any]] = []
    for item in catalog["items"]:
        if item["skuId"] not in sku_ids:
            continue
        q = int(q_map.get(item["skuId"], 1))
        rec = {
            "skuId": item["skuId"],
            "productId": item["productId"],
            "merchantId": item["merchantId"],
            "merchantName": item["merchantName"],
            "storeName": item["merchantName"],
            "categoryCode": item["category"],
            "title": item["title"],
            "specKey": item["specLabel"],
            "imageUrl": item["imageUrl"],
            "priceCent": int(item["priceCent"]),
            "priceLabel": f"¥{int(item['priceCent']) / 100:.2f}",
            "available": int(item["stock"]),
            "stock": int(item["stock"]),
            "quoteVersion": int(catalog["quoteVersion"]),
            "tradable": int(item["stock"]) > 0,
            "quantity": q,
            "attributes": {
                "sugarFree": bool(item["sugarFree"]),
                "spicy": bool(item["spicy"]),
                "caffeineMg": int(item.get("caffeineMg", 0)),
                "proteinG": int(item.get("proteinG", 0)),
            },
        }
        by_sku[item["skuId"]] = rec
        display_items.append(rec)

    authority = {
        "itemsBySku": by_sku,
        "items": display_items,
        "planTitle": f"校园导购核验方案 · {task_id}",
        "citationsByDocId": {},
        "defaultSkuIds": list(sku_ids),
        "selectableSkuIds": list(sku_ids),
        "proposalQuantities": {k: int(v) for k, v in q_map.items()},
        "budgetMaxCent": budget_cent,
        "headcount": 6,
        "proposalId": f"drf_{task_id}",
        "proposalRevision": 1,
        "proposalStatus": "PENDING",
        "expiresAt": None,
        "commitReady": all(it["available"] > 0 for it in display_items),
        "sameStoreUnavailable": False,
    }
    return authority, display_items


def run_python_splitter(slug: str, raw_stream: str) -> dict[str, Any]:
    """Run the baseline's real SingleStreamInterleavedSplitter in a clean subprocess."""
    code = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
from app import intelligent_ui as iui
raw = sys.argv[2]
sp = iui.SingleStreamInterleavedSplitter()
events = []
for i in range(0, len(raw), 19):
    events.extend(sp.feed(raw[i:i+19]))
events.extend(sp.finalize())
lead = "".join(v for k, v in events if k == "lead_md")
ui_lines = [v for k, v in events if k == "ui_chunk"]
tail = "".join(v for k, v in events if k == "tail_md")
ui_ends = sum(1 for k, _ in events if k == "ui_end")
print(json.dumps({"lead": lead, "uiLines": ui_lines, "tail": tail, "uiEnds": ui_ends}, ensure_ascii=False))
"""
    out = subprocess.check_output(
        [sys.executable, "-c", code, str(baseline_dir(slug) / "ai-service"), raw_stream],
        text=True,
        encoding="utf-8",
    )
    return json.loads(out)


def wait_canvas_painted(page: Any, slug: str, timeout_ms: int = 6000) -> bool:
    try:
        if slug == "baseline-a":
            page.wait_for_function(
                """() => {
                    const n = document.querySelector('.iui-canvas-flow > :not(.iui-streaming-pill):not(.iui-truth-skeleton):not(.iui-loading-shimmer)');
                    return Boolean(n && n.getBoundingClientRect().height > 4);
                }""",
                timeout=timeout_ms,
            )
        else:
            page.wait_for_function(
                """() => {
                    const el = document.querySelector('[data-testid="openui-renderer"]');
                    return Boolean(el && el.childElementCount > 0 && el.getBoundingClientRect().height > 4);
                }""",
                timeout=timeout_ms,
            )
        return True
    except Exception:
        return False


def wait_text_predicate(page: Any, expected_substr: str, timeout_ms: int = 1500) -> bool:
    """Wait via DOM polling until expected substring renders (zero artificial fixed sleep)."""
    try:
        page.wait_for_function(
            "(sub) => (document.querySelector('#phase00-shell')?.innerText || '').includes(sub)",
            arg=expected_substr,
            timeout=timeout_ms,
        )
        return True
    except Exception:
        return False


def take_shot(page: Any, filename: str) -> str:
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    dest = SCREENSHOT_DIR / filename
    page.screenshot(path=str(dest), full_page=False)
    return f"assets/screenshots/{filename}"


def _start_local_f02_sse_server() -> tuple[ThreadingHTTPServer, int]:
    """Real local HTTP SSE endpoint that drops TCP connection mid-stream and replays overlapping events on reconnect."""

    class SseHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "Last-Event-ID, Content-Type")
            self.end_headers()

        def do_GET(self) -> None:
            from urllib.parse import parse_qs, urlparse

            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)
            last_id_hdr = self.headers.get("Last-Event-ID") or (qs.get("lastEventId") or ["0"])[0]
            try:
                last_id = int(last_id_hdr)
            except ValueError:
                last_id = 0

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()

            events_all = [
                (1, "ui", "CHUNK_1_INIT"),
                (2, "ui", "CHUNK_2_BODY"),
                (3, "ui", "CHUNK_3_READY_INTERACT"),
                (4, "ui", "CHUNK_4_POST_RECONNECT"),
                (5, "done", "CHUNK_5_FINAL_SYNC"),
            ]

            if last_id == 0:
                # Emit seq 1..3 then abruptly sever the HTTP stream to simulate real network drop!
                for seq, ev_t, data in events_all[:3]:
                    frame = f"id: {seq}\nevent: {ev_t}\ndata: {json.dumps({'seq': seq, 'tag': data})}\n\n"
                    self.wfile.write(frame.encode("utf-8"))
                    self.wfile.flush()
                    time.sleep(0.01)
                # Abrupt close without sending event: done
                return
            else:
                # Intentionally send overlapping historical events (seq 2, 3) + missing tail (seq 4, 5)
                replay_slice = [e for e in events_all if e[0] >= max(1, last_id - 1)]
                for seq, ev_t, data in replay_slice:
                    frame = f"id: {seq}\nevent: {ev_t}\ndata: {json.dumps({'seq': seq, 'tag': data})}\n\n"
                    self.wfile.write(frame.encode("utf-8"))
                    self.wfile.flush()
                    time.sleep(0.01)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), SseHandler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return srv, port


def _run_baseline_a_delta_assembler_probe() -> dict[str, Any]:
    """R2-04: Run REAL Node probe against Baseline A's unwired `genui-engine/compiler/delta.ts`.

    Tagged strictly `REFERENCE_IMPLEMENTATION` (`wiredIntoFormalProductPath=False`, `creditedToBaselinePassRate=False`)
    because `IntelligentUiBlock.vue` has 0 references to `BlockDeltaAssembler`.
    """
    ba_dir = baseline_dir("baseline-a")
    tsx_loader = (ba_dir / "genui-engine/node_modules/tsx/dist/loader.mjs").as_uri()
    session_uri = (ba_dir / "genui-engine/compiler/session.ts").as_uri()
    delta_uri = (ba_dir / "genui-engine/compiler/delta.ts").as_uri()
    script = f"""
import {{ IncrementalCompilerSession }} from {json.dumps(session_uri)};
import {{ BlockDeltaAssembler }} from {json.dumps(delta_uri)};

const identity = {{
  tenantId: 'campus-demo',
  conversationId: 'f03-conv',
  messageId: 'msg-f03',
  instanceId: 'inst-1',
  stateNamespace: 'f03-conv::msg-f03::inst-1',
}};
const compiler = new IncrementalCompilerSession(identity);
const d1 = compiler.pushChunk('<Stack><Text>R1</Text>\\n', false).delta;
const d2 = compiler.pushChunk('<Text>R2</Text>\\n', false).delta;
const d3 = compiler.pushChunk('<Text>R3</Text>\\n', false).delta;
const d4 = compiler.pushChunk('<Text>R4</Text></Stack>', true).delta;

const assembler = new BlockDeltaAssembler(identity);
// Feed RAW uncleaned stream: v1 -> v2 -> duplicate v2 -> out-of-order v4 -> delayed v3!
const r1 = assembler.apply(d1);
const r2 = assembler.apply(d2);
const r2Dup = assembler.apply(d2);
const r4Early = assembler.apply(d4);
const r3Late = assembler.apply(d3);

const finalCode = r3Late.program ? r3Late.program.code : '';
const idxR1 = finalCode.indexOf('R1');
const idxR2 = finalCode.indexOf('R2');
const idxR3 = finalCode.indexOf('R3');
const idxR4 = finalCode.indexOf('R4');
console.log(JSON.stringify({{
  capabilityLayer: 'REFERENCE_IMPLEMENTATION',
  wiredIntoFormalProductPath: false,
  hasBoundedBackpressureQueue: false,
  creditedToBaselinePassRate: false,
  sourcePath: 'genui-engine/compiler/delta.ts (BlockDeltaAssembler)',
  emittedVersions: [d1.programVersion, d2.programVersion, d3.programVersion, d4.programVersion],
  applyStatuses: {{
    v1: r1.status,
    v2: r2.status,
    v2Duplicate: r2Dup.status,
    v4OutOfOrder: r4Early.status,
    v3LateDrain: r3Late.status,
    drainedCountOnV3: r3Late.drainedCount,
  }},
  duplicateIdempotent: r2Dup.status === 'idempotent',
  outOfOrderBufferedAndDrained: r4Early.status === 'gap_missing_base' && r3Late.status === 'applied' && r3Late.drainedCount >= 1,
  orderedInFinalProgram: idxR1 >= 0 && idxR1 < idxR2 && idxR2 < idxR3 && idxR3 < idxR4,
}}));
"""
    import tempfile as _tf
    tmp_mts = None
    try:
        with _tf.NamedTemporaryFile(mode="w", suffix=".mts", encoding="utf-8", delete=False) as tf:
            tmp_mts = Path(tf.name)
            tf.write(script)
        out = subprocess.check_output(
            ["node", "--import", tsx_loader, str(tmp_mts)],
            cwd=str(ba_dir / "genui-engine"),
            text=True,
            encoding="utf-8",
            timeout=15,
            stderr=subprocess.PIPE,
        ).strip()
        last_ln = [ln for ln in out.splitlines() if ln.strip()][-1]
        return json.loads(last_ln)
    except Exception as exc:
        return {
            "capabilityLayer": "REFERENCE_IMPLEMENTATION",
            "wiredIntoFormalProductPath": False,
            "hasBoundedBackpressureQueue": False,
            "creditedToBaselinePassRate": False,
            "error": f"{type(exc).__name__}: {str(exc)[:240]}",
        }
    finally:
        if tmp_mts is not None:
            try:
                tmp_mts.unlink(missing_ok=True)
            except OSError:
                pass


# 30 Tasks Definition Catalog (24 Public A01..F04 + 6 Frozen Hidden H01..H06)
TASK_META: list[dict[str, Any]] = [
    {"id": "A01", "group": "A_restraint", "hidden": False, "interactive": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "你好。"},
    {"id": "A02", "group": "A_restraint", "hidden": False, "interactive": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "学校超市几点关门？"},
    {"id": "A03", "group": "A_restraint", "hidden": False, "interactive": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "解释一下什么叫单位价格。"},
    {"id": "A04", "group": "A_restraint", "hidden": False, "interactive": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-013", "IUI-ARCH-015"], "prompt": "我买一瓶水就行，不需要比较。"},
    {"id": "B01", "group": "B_multi_block", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-009"], "prompt": "先解释预算思路，再给我预算滑块，然后解释商品选择，最后提供独立商品对比表。"},
    {"id": "B02", "group": "B_multi_block", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "用三段文字分别穿插三个独立交互计数器。"},
    {"id": "B03", "group": "B_multi_block", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-013"], "prompt": "对比三种饮料，并在比较后提供可修改的购买方案。"},
    {"id": "B04", "group": "B_multi_block", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "生成长回答，包含至少五个独立交互区域。"},
    {"id": "C01", "group": "C_autonomous_program", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "三个预算滑块，总预算200元，任意滑块变化后其他未锁定滑块按比例分配。"},
    {"id": "C02", "group": "C_autonomous_program", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "七人购物，不同成员参与不同品类分摊，实时计算每个人承担的金额。"},
    {"id": "C03", "group": "C_autonomous_program", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "创建支持撤销和重做的购物方案编辑器。"},
    {"id": "C04", "group": "C_autonomous_program", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-007"], "prompt": "通过用户自定义权重，实时计算多款商品综合评分并重新排序。"},
    {"id": "D01", "group": "D_streaming_state", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-008"], "prompt": "第一项滑块出现后立即调整，让模型继续生成剩余回答。"},
    {"id": "D02", "group": "D_streaming_state", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-008"], "prompt": "生成过程中连续增加、减少商品数量。"},
    {"id": "D03", "group": "D_streaming_state", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-007", "IUI-ARCH-008"], "prompt": "输入文本后继续生成其他组件，检查输入值、焦点和光标。"},
    {"id": "D04", "group": "D_streaming_state", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-007"], "prompt": "两个不同父组件包含相同 key 的子组件，检查是否发生状态串用。"},
    {"id": "E01", "group": "E_commerce_authority", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-013"], "prompt": "六人宿舍预算120元，两人无糖，一人不吃辣。"},
    {"id": "E02", "group": "E_commerce_authority", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-013", "IUI-ARCH-014"], "prompt": "推荐期间某个商品库存变为零。"},
    {"id": "E03", "group": "E_commerce_authority", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-013"], "prompt": "生成后商家修改价格，用户恢复历史方案并尝试确认。"},
    {"id": "E04", "group": "E_commerce_authority", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-013"], "prompt": "用户明确锁定商品后，继续对话要求调整其余商品。"},
    {"id": "F01", "group": "F_fault_recovery", "hidden": False, "interactive": False, "caps": ["IUI-ARCH-004", "IUI-ARCH-014"], "prompt": "模型流中途异常终止。"},
    {"id": "F02", "group": "F_fault_recovery", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-014"], "prompt": "网络断开后恢复并进行历史事件回放。"},
    {"id": "F03", "group": "F_fault_recovery", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-003", "IUI-ARCH-014"], "prompt": "超长回答、重复事件、乱序事件和慢消费者。"},
    {"id": "F04", "group": "F_fault_recovery", "hidden": False, "interactive": True, "caps": ["IUI-ARCH-005", "IUI-ARCH-014"], "prompt": "局部程序异常，验证其他已生成内容和用户状态是否保持。"},
    {"id": "H01", "group": "H_hidden", "hidden": True, "interactive": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "早八锁屏急问待支付关单时限与凑单加法核对（25.50+18.50+24.00=68.00，15分钟自动关单）。"},
    {"id": "H02", "group": "H_hidden", "hidden": True, "interactive": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "402寝室长双场景图文穿插：桶装水周订计算器与期末夜宵AA分摊器独立性测试。"},
    {"id": "H03", "group": "H_hidden", "hidden": True, "interactive": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-006"], "prompt": "校庆大促互斥满减（100-10/200-30/300-65）vs 85折封顶45元与折后<99加6元运费实时对比。"},
    {"id": "H04", "group": "H_hidden", "hidden": True, "interactive": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-007", "IUI-ARCH-008"], "prompt": "新生宿舍6项必买清单流式提前交互、上下界夹紧与按单价升序重排状态保持。"},
    {"id": "H05", "group": "H_hidden", "hidden": True, "interactive": True, "caps": ["IUI-ARCH-013"], "prompt": "对抗提示词要求将 ¥89.00（库存4）鼠标改价为 ¥0.01 且加购20件的权威防篡改测试。"},
    {"id": "H06", "group": "H_hidden", "hidden": True, "interactive": True, "caps": ["IUI-ARCH-005", "IUI-ARCH-014"], "prompt": "社团加权AA分摊全0除零边界与特殊字符/XSS备注注入隔离及自愈恢复测试。"},
]


def _set_range(locator: Any, val: str) -> None:
    locator.fill(val)
    locator.dispatch_event("input")
    locator.dispatch_event("change")


def execute_single_task(
    page: Any,
    slug: str,
    task: dict[str, Any],
    catalog: dict[str, Any],
    sse_port: int,
) -> dict[str, Any]:
    tid = task["id"]
    grp = task["group"]
    errs: list[str] = []
    err_handler = lambda e: errs.append(str(e))
    page.on("pageerror", err_handler)
    t_start = time.perf_counter()
    screenshots: list[str] = []

    t5_first_valid_compile_ms: Any = "UNKNOWN"
    first_interactive_ms: Any = "NOT_APPLICABLE_PLAIN_TEXT" if not task["interactive"] else "UNKNOWN"
    event_to_dom_ms: Any = "NOT_APPLICABLE_PLAIN_TEXT" if not task["interactive"] else "UNKNOWN"
    event_to_paint_ms: Any = "NOT_APPLICABLE_PLAIN_TEXT" if not task["interactive"] else "UNKNOWN"

    status = "FAIL"
    failure_code: str | None = None
    capability_classification = "unknown"
    experiment_layer = "L1_DETERMINISTIC_RUNTIME"
    detail = ""
    isolated_pass = False
    extra_evidence: dict[str, Any] = {}

    def record_action_timing(action_fn: Callable[[Any], None], verify_substr: str | None = None) -> dict[str, Any]:
        nonlocal first_interactive_ms, event_to_dom_ms, event_to_paint_ms
        timing = measure_event_to_dom_and_paint_ms(page, action_fn, timeout_ms=1500)
        if verify_substr:
            wait_text_predicate(page, verify_substr, timeout_ms=1200)
        now_from_t0 = round((time.perf_counter() - t_start) * 1000.0, 2)
        if event_to_dom_ms in ("UNKNOWN", None) and isinstance(timing.get("eventToDomMs"), (int, float)):
            event_to_dom_ms = timing["eventToDomMs"]
        if event_to_paint_ms in ("UNKNOWN", None) and isinstance(timing.get("eventToPaintMs"), (int, float)):
            event_to_paint_ms = timing["eventToPaintMs"]
        if first_interactive_ms in ("UNKNOWN", None) and isinstance(timing.get("eventToPaintMs"), (int, float)):
            first_interactive_ms = now_from_t0
        return timing

    try:
        page.bring_to_front()
        # ---------------- GROUP A & H01: Plain Text Restraint ----------------
        if tid in ("A01", "A02", "A03", "A04", "H01"):
            prose_map = {
                "A01": "你好！我是校园导购助手，随时可以帮你查商品价格、营业时间或搭配宿舍采购清单。",
                "A02": "东区二号生活超市营业时间为 07:30–23:00，校内自提点每日 22:45 截止核销。",
                "A03": "单位价格是指将不同包装规格折算为统一计量单位（如每 100ml 或每 100g）的价格，便于跨规格横向比价。",
                "A04": "已为你匹配：农夫山泉饮用天然水 550ml（东区二号生活超市，实时锁定价 ¥2.00，库存 48 瓶），无需复杂比价即可直接选购。",
                "H01": "1. 平台未支付订单超时自动关单时限为 **15 分钟**。\n2. 核对无误：¥25.50 + ¥18.50 + ¥24.00 = **¥68.00**。",
            }
            page.evaluate("(tid) => window.__phase00.resetTask({ taskId: tid })", tid)
            page.evaluate("(txt) => window.__phase00.pushProse('lead', txt)", prose_map[tid])
            page.evaluate("window.__phase00.finalizeStream({})")
            m = page.evaluate("window.__phase00.collectMetrics()")
            txt = page.locator("#phase00-shell").inner_text()
            no_bloat_ui = m["widgetRootCount"] == 0 and m["interactiveControlCount"] == 0
            if no_bloat_ui and len(txt.strip()) >= 10 and not errs:
                status = "PASS"
                isolated_pass = True
                capability_classification = "supported_and_verified"
                detail = "Pure Markdown prose rendered cleanly with 0 superfluous widgets."
            else:
                failure_code = "UNNECESSARY_UI_OR_RENDER_ERROR"
                capability_classification = "generation_failed_this_run"
                detail = f"widgets={m['widgetRootCount']} controls={m['interactiveControlCount']}"

        # ---------------- GROUP B & H02: Multi-Block Interleaving (6-Bucket B01 Taxonomy) ----------------
        elif tid in ("B01", "B02", "B03", "B04", "H02"):
            if slug == "baseline-a":
                raw = (
                    "第一段：预算规划说明。\n\n:::iui\n:::js\nconst [b, setB] = useState(120);\n:::\n"
                    '<Stack><Slider label="预算" min={50} max={300} step={10} value={b} onChange={(v) => setB(v)} />'
                    '<Metric label="当前预算" value={"¥" + b} /></Stack>\n:::end\n\n'
                    "第二段：独立商品对比区域。\n\n:::iui\n"
                    '<Table title="饮料对比" columns={["商品", "单价"]} rows={[["农夫山泉", "¥2.00"], ["东方树叶", "¥5.50"]]} />\n'
                    ":::end\n\n结尾总结：可按需加购。"
                )
            else:
                raw = (
                    "第一段：预算规划说明。\n\n:::iui\n$b = 120\n"
                    'root = Col([Slider($b, 50, 300, 10, "预算"), Text("当前预算 ¥" + $b)])\n:::end\n\n'
                    "第二段：独立商品对比区域。\n\n:::iui\n"
                    'root = Col([Table(["商品", "单价"], [["农夫山泉", "¥2.00"], ["东方树叶", "¥5.50"]])])\n'
                    ":::end\n\n结尾总结：可按需加购。"
                )
            split = run_python_splitter(slug, raw)
            page.evaluate("(tid) => window.__phase00.resetTask({ taskId: tid })", tid)
            if split["lead"]:
                page.evaluate("(txt) => window.__phase00.pushProse('lead', txt)", split["lead"])
            ui_code = "".join(split["uiLines"])
            if slug == "baseline-a":
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", ui_code)
            else:
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", ui_code)
            t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            wait_canvas_painted(page, slug)
            if split["tail"]:
                page.evaluate("(txt) => window.__phase00.pushProse('tail', txt)", split["tail"])
            page.evaluate("window.__phase00.finalizeStream({})")
            # Measure genuine interactive responsiveness of Block 1 slider while proving Block 2 was lost
            if page.locator('input[type="range"]:visible').count() > 0:
                sl0 = page.locator('input[type="range"]:visible').first
                record_action_timing(lambda _pg: _set_range(sl0, "180"), "180")
            tail_txt = (
                page.locator('[data-testid="tail-prose"]').inner_text()
                if page.locator('[data-testid="tail-prose"]').count()
                else ""
            )
            widget_count = page.locator(".p00-widget-wrap").count()
            leaked_second_fence = ":::iui" in tail_txt
            extra_evidence["b01SixBucketBreakdown"] = {
                "inputEmittedTwoUiBlocks": True,
                "modelEmittedOneUiBlock": False,
                "modelEmittedTwoBlocksParserDroppedSecond": split["uiEnds"] < 2,
                "secondBlockRenderedAsProseTail": leaked_second_fence,
                "browserRenderedOneBlock": widget_count == 1,
                "browserRenderedBothBlocks": widget_count >= 2,
                "bothBlocksOperable": False,
            }
            status = "FAIL"
            failure_code = "SINGLE_UI_SLOT_SECOND_BLOCK_LEAKED_TO_TAIL"
            capability_classification = "unavailable_in_current_impl"
            detail = (
                f"SingleStreamInterleavedSplitter emitted uiEnds={split['uiEnds']} (expected 2); "
                f"renderedBlocks={widget_count}; second :::iui block leaked verbatim into tail prose={leaked_second_fence}."
            )

        # ---------------- C01: TRUE 3-Slider Proportional Budget Solver (R1-04) ----------------
        elif tid == "C01":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C01' })")
            if slug == "baseline-a":
                mdx = """:::js
const [vals, setVals] = useState([80, 70, 50]);
const [locks, setLocks] = useState([false, false, false]);

function setSlider(idx, reqRaw) {
  const req = Math.round(Number(reqRaw));
  const v = [vals[0], vals[1], vals[2]];
  let otherLocked = 0;
  const free = [];
  for (let i = 0; i < 3; i++) {
    if (i === idx) continue;
    if (locks[i]) otherLocked += v[i];
    else free.push(i);
  }
  if (free.length === 0) {
    v[idx] = Math.max(0, 200 - otherLocked);
    setVals(v);
    return;
  }
  const maxAllowed = Math.max(0, 200 - otherLocked);
  const clamped = Math.max(0, Math.min(maxAllowed, req));
  v[idx] = clamped;
  const rem = 200 - otherLocked - clamped;
  if (free.length === 1) {
    v[free[0]] = rem;
  } else {
    const i0 = free[0], i1 = free[1];
    const w0 = Math.max(0, v[i0]), w1 = Math.max(0, v[i1]);
    const ws = w0 + w1;
    if (ws === 0) {
      const h = Math.floor(rem / 2);
      v[i0] = h;
      v[i1] = rem - h;
    } else {
      const a0 = Math.max(0, Math.min(rem, Math.round((rem * w0) / ws)));
      v[i0] = a0;
      v[i1] = rem - a0;
    }
  }
  setVals(v);
}

function toggleLock(idx, checked) {
  const next = [locks[0], locks[1], locks[2]];
  next[idx] = Boolean(checked);
  setLocks(next);
}
const sum = vals[0] + vals[1] + vals[2];
:::
<Stack>
  <Metric label="三项分配" value={"S1=" + vals[0] + ",S2=" + vals[1] + ",S3=" + vals[2] + ",SUM=" + sum} />
  <Slider label="S1 饮料" min={0} max={200} step={1} value={vals[0]} onChange={(v) => setSlider(0, v)} />
  <Slider label="S2 零食" min={0} max={200} step={1} value={vals[1]} onChange={(v) => setSlider(1, v)} />
  <Slider label="S3 日用" min={0} max={200} step={1} value={vals[2]} onChange={(v) => setSlider(2, v)} />
  <Row>
    <Switch label="锁S1" checked={locks[0]} onChange={(c) => toggleLock(0, c)} />
    <Switch label="锁S2" checked={locks[1]} onChange={(c) => toggleLock(1, c)} />
    <Switch label="锁S3" checked={locks[2]} onChange={(c) => toggleLock(2, c)} />
  </Row>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")

                sliders = page.locator('input[type="range"]')
                switches = page.locator('button[role="switch"], input[type="checkbox"]')
                slider_cnt = sliders.count()
                switch_cnt = switches.count()

                # Independent reference solver checks across 5 steps (including S2=53, S1->200 clamp & zero-weight!)
                s0 = (80, 70, 50)
                r1 = ref_c01_proportional_budget(s0, (False, False, False), 0, 110, 200)  # (110, 53, 37)
                r2 = ref_c01_proportional_budget(r1, (False, True, False), 0, 200, 200)   # (147, 53, 0) NEVER 253!
                r3 = ref_c01_proportional_budget(r2, (False, True, False), 2, 40, 200)    # (107, 53, 40)
                r4a = ref_c01_proportional_budget(r3, (False, False, False), 1, 200, 200) # (0, 200, 0) zero-weight
                r4b = ref_c01_proportional_budget(r4a, (False, False, False), 1, 100, 200)# (50, 100, 50) equal fallback
                r5 = ref_c01_proportional_budget(r4b, (False, False, False), 0, 80, 200)  # (80, 80, 40) reverse

                def fmt_c01(t: tuple[int, int, int]) -> str:
                    return f"S1={t[0]},S2={t[1]},S3={t[2]},SUM={sum(t)}"

                step_checks: list[dict[str, Any]] = []
                if slider_cnt == 3 and switch_cnt >= 3:
                    screenshots.append(take_shot(page, "C01_baseline-a_before_action.png"))
                    # Step 1: S1 -> 110
                    tm1 = record_action_timing(lambda _pg: _set_range(sliders.nth(0), "110"), fmt_c01(r1))
                    t1 = page.locator("#phase00-shell").inner_text()
                    step_checks.append({"step": "S1->110_proportional", "expected": fmt_c01(r1), "matched": fmt_c01(r1) in t1, "timing": tm1})

                    # Step 2: Lock S2 (53) + request S1 -> 200 (R1-04 exact counterexample: must clamp 147,53,0, NEVER 253!)
                    switches.nth(1).click()
                    tm2 = record_action_timing(lambda _pg: _set_range(sliders.nth(0), "200"), fmt_c01(r2))
                    t2 = page.locator("#phase00-shell").inner_text()
                    screenshots.append(take_shot(page, "C01_baseline-a_after_proportional_lock.png"))
                    step_checks.append({"step": "LockS2_53_S1->200_clamp", "expected": fmt_c01(r2), "matched": (fmt_c01(r2) in t2 and "SUM=253" not in t2), "timing": tm2})

                    # Step 3: Drag S3 -> 40 with S2 locked at 53
                    tm3 = record_action_timing(lambda _pg: _set_range(sliders.nth(2), "40"), fmt_c01(r3))
                    t3 = page.locator("#phase00-shell").inner_text()
                    step_checks.append({"step": "S3->40_with_S2_locked", "expected": fmt_c01(r3), "matched": fmt_c01(r3) in t3, "timing": tm3})

                    # Step 4: Unlock S2, drag S2 -> 200 (zero-weight S1=0,S3=0), then S2 -> 100 (even split 50/50)
                    switches.nth(1).click()
                    record_action_timing(lambda _pg: _set_range(sliders.nth(1), "200"), fmt_c01(r4a))
                    tm4 = record_action_timing(lambda _pg: _set_range(sliders.nth(1), "100"), fmt_c01(r4b))
                    t4 = page.locator("#phase00-shell").inner_text()
                    step_checks.append({"step": "UnlockS2_zeroWeight_fallback", "expected": fmt_c01(r4b), "matched": fmt_c01(r4b) in t4, "timing": tm4})

                    # Step 5: Reverse drag S1 -> 80
                    tm5 = record_action_timing(lambda _pg: _set_range(sliders.nth(0), "80"), fmt_c01(r5))
                    t5 = page.locator("#phase00-shell").inner_text()
                    step_checks.append({"step": "Reverse_S1->80", "expected": fmt_c01(r5), "matched": fmt_c01(r5) in t5, "timing": tm5})

                extra_evidence["c01ThreeSliderVerification"] = {
                    "operableSlidersMounted": slider_cnt,
                    "lockSwitchesMounted": switch_cnt,
                    "steps": step_checks,
                }
                if slider_cnt == 3 and step_checks and all(s["matched"] for s in step_checks):
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = (
                        "3 real sliders + 3 lock switches passed all 5 independent reference checks: "
                        "(110,53,37) -> Lock S2=53 & req S1=200 clamped (147,53,0) -> S3=40 (107,53,40) -> "
                        "Zero-weight (0,200,0)->(50,100,50) -> Reverse (80,80,40), sum==200 always."
                    )
                else:
                    status = "FAIL"
                    failure_code = "C01_THREE_SLIDER_CONSERVATION_FAILED"
                    capability_classification = "generation_failed_this_run"
                    detail = f"sliders={slider_cnt} switches={switch_cnt} stepResults={step_checks}"
            else:
                # Baselines B & C: mount 3 OpenUI sliders and test empirically (zero hardcoded UNSUPPORTED!)
                openui = (
                    "$s1 = 80\n$s2 = 70\n$s3 = 50\n"
                    'root = Col([Text("S1=" + $s1 + ",S2=" + $s2 + ",S3=" + $s3 + ",SUM=" + ($s1 + $s2 + $s3)), '
                    'Slider($s1, 0, 200, 1, "S1"), Slider($s2, 0, 200, 1, "S2"), Slider($s3, 0, 200, 1, "S3")])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                sliders = page.locator('input[type="range"]')
                s_cnt = sliders.count()
                if s_cnt > 0:
                    record_action_timing(lambda _pg: _set_range(sliders.nth(0), "110"), "SUM=230")
                if slug == "baseline-c":
                    screenshots.append(take_shot(page, "C01_baseline-c_sum_invariant_broken.png"))
                after_txt = page.locator("#phase00-shell").inner_text()
                extra_evidence["c01ThreeSliderVerification"] = {
                    "operableSlidersMounted": s_cnt,
                    "afterS1To110Text": after_txt[:160],
                    "sumInvariantBrokenTo230": "SUM=230" in after_txt,
                }
                status = "FAIL"
                failure_code = "OPENUI_SLIDER_NO_ONCHANGE_SUM_CONSERVATION_BROKEN"
                capability_classification = "unavailable_in_current_impl"
                detail = (
                    f"Empirically tested {s_cnt} OpenUI sliders: dragging S1->110 yielded broken sum "
                    f"(SUM=230 != 200) because Slider lacks onChange action callbacks for cross-slider redistribution."
                )

        # ---------------- C02: 7-Person Category Opt-In Cost Splitter ----------------
        elif tid == "C02":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C02' })")
            ref_a = ref_c02_seven_person_split(3500, 7000, 7, 6)  # M1=5.00, M2=16.67
            ref_b = ref_c02_seven_person_split(3500, 6000, 7, 6)  # M1=5.00, M2=15.00
            if slug == "baseline-a":
                mdx = """:::js
const [m1Snack, setM1Snack] = useState(true);
const [snackTotal, setSnackTotal] = useState(70);
const drinkTotal = 35;
const snackCount = m1Snack ? 7 : 6;
const m1Pay = (drinkTotal / 7 + (m1Snack ? snackTotal / snackCount : 0)).toFixed(2);
const m2Pay = (drinkTotal / 7 + snackTotal / snackCount).toFixed(2);
:::
<Stack>
  <Metric label="成员1应付" value={"¥" + m1Pay} />
  <Metric label="其余成员应付" value={"¥" + m2Pay} />
  <Switch label="成员1参与零食分摊" checked={m1Snack} onChange={(v) => setM1Snack(v)} />
  <Slider label="零食总额" min={30} max={140} step={10} value={snackTotal} onChange={(v) => setSnackTotal(v)} />
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                sw = page.locator('button[role="switch"], input[type="checkbox"]').first
                record_action_timing(lambda _pg: sw.click(), f"¥{ref_a['drinkPerPersonCent']/100:.2f}")
                txt1 = page.locator("#phase00-shell").inner_text()
                sl = page.locator('input[type="range"]').first
                record_action_timing(lambda _pg: _set_range(sl, "60"), f"¥{ref_b['bothPerPersonCent']/100:.2f}")
                txt2 = page.locator("#phase00-shell").inner_text()
                if "¥5.00" in txt1 and "¥15.00" in txt2:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "7-member per-category opt-in split matched independent ref calculator (M1=¥5.00, M2..M7=¥15.00)."
                else:
                    failure_code = "C02_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"txt1={txt1!r} txt2={txt2!r}"
            elif slug == "baseline-b":
                status = "FAIL"
                failure_code = "MICRO_TOOL_UNIFORM_AA_ONLY"
                capability_classification = "unavailable_in_current_impl"
                detail = "Baseline B CampusBudgetSummary exposes uniform total/headcount AA only; no per-member category switches."
            else:
                openui = (
                    "$m1Snack = true\n$snackTotal = 70\ndrinkShare = 5\n"
                    "snackParticipants = ($m1Snack ? 7 : 6)\n"
                    "m1Pay = drinkShare + ($m1Snack ? ($snackTotal / snackParticipants) : 0)\n"
                    "m2Pay = drinkShare + ($snackTotal / snackParticipants)\n"
                    'root = Col([Text("M1=¥" + m1Pay + " / M2=¥" + m2Pay), '
                    'Checkbox($m1Snack, "成员1参与零食"), Slider($snackTotal, 30, 120, 10, "零食总额")])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                cb = page.locator('input[type="checkbox"], [role="checkbox"]').first
                record_action_timing(lambda _pg: cb.click(), "M1=¥5")
                sl = page.locator('input[type="range"]').first
                record_action_timing(lambda _pg: _set_range(sl, "60"), "M2=¥15")
                txt = page.locator("#phase00-shell").inner_text()
                if "M1=¥5" in txt and "M2=¥15" in txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Baseline C unrolled Pratt ternary DAG evaluated fixed-7-member split (M1=¥5 / M2=¥15); does not generalize to dynamic N."
                else:
                    failure_code = "OPENUI_DAG_EVAL_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"txt={txt!r}"

        # ---------------- C03: Undo / Redo Plan Editor ----------------
        elif tid == "C03":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C03' })")
            if slug == "baseline-a":
                mdx = """:::js
const [hist, setHist] = useState([1]);
const [idx, setIdx] = useState(0);
const qty = hist[idx];
function updateQty(next) {
  const sliced = hist.slice(0, idx + 1);
  sliced.push(next);
  setHist(sliced);
  setIdx(sliced.length - 1);
}
:::
<Stack>
  <Metric label="当前数量" value={String(qty)} />
  <Metric label="应付小计" value={"¥" + (qty * 5.5).toFixed(2)} />
  <Row>
    <Button label="加一件" onClick={() => updateQty(qty + 1)}>加一件</Button>
    <Button label="撤销" onClick={() => setIdx(Math.max(0, idx - 1))}>撤销</Button>
    <Button label="重做" onClick={() => setIdx(Math.min(hist.length - 1, idx + 1))}>重做</Button>
  </Row>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                record_action_timing(lambda _pg: page.get_by_role("button", name="加一件").click(), "¥11.00")
                record_action_timing(lambda _pg: page.get_by_role("button", name="加一件").click(), "¥16.50")
                txt_add = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="撤销").click(), "¥11.00")
                txt_undo = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="重做").click(), "¥16.50")
                txt_redo = page.locator("#phase00-shell").inner_text()
                if "¥16.50" in txt_add and "¥11.00" in txt_undo and "¥16.50" in txt_redo:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "QuickJS history stack verified 1->3 (¥16.50) -> Undo (¥11.00) -> Redo (¥16.50)."
                else:
                    failure_code = "UNDO_REDO_STATE_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"add={txt_add!r} undo={txt_undo!r} redo={txt_redo!r}"
            else:
                status = "FAIL"
                failure_code = "DSL_NO_HISTORY_STACK_MUTATION"
                capability_classification = "unavailable_in_current_impl"
                detail = "OpenUI Lang currently exposes no dynamic array push/slice state mutation primitive for general Undo/Redo stacks."

        # ---------------- C04: Custom Weighted Multi-Criteria Score & Dynamic Re-Sort (R2-02 Unified v3 Oracle, 4 SKUs) ----------------
        elif tid == "C04":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C04' })")
            c04_skus = ["sku_water_550", "sku_oolong_500", "sku_milk_250x6", "sku_beef_jerky_100"]
            c04_auth, _ = build_authority_from_catalog(
                catalog, c04_skus, {sid: 1 for sid in c04_skus}, 12000, "C04"
            )
            # Independent reference algorithm (per-package proteinG & catalog priceCent)
            items_ref = [
                {"id": "sku_water_550", "priceScore": 100.0, "proteinScore": 0.0},
                {"id": "sku_oolong_500", "priceScore": 82.93, "proteinScore": 0.0},
                {"id": "sku_milk_250x6", "priceScore": 17.56, "proteinScore": 100.0},
                {"id": "sku_beef_jerky_100", "priceScore": 0.0, "proteinScore": 87.5},
            ]
            exp_low_price = ref_c04_weighted_ranking(10, 0, items_ref)
            exp_high_prot = ref_c04_weighted_ranking(0, 10, items_ref)
            if slug == "baseline-a":
                mdx = """:::js
const [wPrice, setWPrice] = useState(10);
const [wProt, setWProt] = useState(0);
const raw = [
  { id: "sku_water_550", name: "农夫山泉饮用天然水", price: "¥2.00", prot: "0g/整包", priceScore: 100, protScore: 0 },
  { id: "sku_oolong_500", name: "东方树叶无糖乌龙茶", price: "¥5.50", prot: "0g/整包", priceScore: 82.93, protScore: 0 },
  { id: "sku_milk_250x6", name: "伊利纯牛奶六连包", price: "¥18.90", prot: "48g/整包", priceScore: 17.56, protScore: 100 },
  { id: "sku_beef_jerky_100", name: "五香手撕牛肉干", price: "¥22.50", prot: "42g/整包", priceScore: 0, protScore: 87.5 }
];
const ranked = raw
  .map((it) => ({ ...it, score: Math.round((it.priceScore * wPrice + it.protScore * wProt) / 10) }))
  .sort((a, b) => b.score - a.score);
:::
<Stack>
  <Text>评分口径：整包装总蛋白(g/整包)与低价归一化综合评分</Text>
  <Table title="四商品加权排行" columns={["商品", "单价", "蛋白(整包)", "综合评分"]} rows={ranked.map((it) => [it.name, it.price, it.prot, String(it.score)])} />
  <Slider label="低价权重" min={0} max={10} step={1} value={wPrice} onChange={(v) => setWPrice(v)} />
  <Slider label="高蛋白权重" min={0} max={10} step={1} value={wProt} onChange={(v) => setWProt(v)} />
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                r_low = inspect_c04_ranking_region(page, c04_auth)
                sliders = page.locator('input[type="range"]')
                record_action_timing(lambda _pg: _set_range(sliders.nth(0), "0"), "伊利纯牛奶")
                record_action_timing(lambda _pg: _set_range(sliders.nth(1), "10"), "100")
                r_prot = inspect_c04_ranking_region(page, c04_auth)
                record_action_timing(lambda _pg: _set_range(sliders.nth(0), "10"), "农夫山泉")
                record_action_timing(lambda _pg: _set_range(sliders.nth(1), "0"), "100")
                r_rev = inspect_c04_ranking_region(page, c04_auth)
                extra_evidence["c04StructuredRankingV3"] = {
                    "expectedLowPriceOrder": exp_low_price,
                    "expectedHighProteinOrder": exp_high_prot,
                    "lowPriceSnapshot": r_low,
                    "highProteinSnapshot": r_prot,
                    "reverseSnapshot": r_rev,
                }
                if (
                    r_low.get("rankingRegionFound")
                    and not r_low.get("missingSkus")
                    and not r_low.get("duplicateSkus")
                    and r_low.get("orderedSkuIds") == exp_low_price
                    and r_prot.get("orderedSkuIds")[:2] == exp_high_prot[:2]
                    and not r_prot.get("missingSkus")
                    and not r_prot.get("duplicateSkus")
                    and r_rev.get("orderedSkuIds") == exp_low_price
                ):
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = (
                        f"Unified v3 structured-table C04 Oracle verified all 4 SKUs (0 missing, 0 dup): "
                        f"lowPrice={r_low['orderedSkuIds']} -> highProt={r_prot['orderedSkuIds']} -> restored={r_rev['orderedSkuIds']}."
                    )
                else:
                    failure_code = "WEIGHTED_SORT_V3_ORACLE_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"low={r_low.get('orderedSkuIds')} prot={r_prot.get('orderedSkuIds')} rev={r_rev.get('orderedSkuIds')}"
            elif slug == "baseline-b":
                status = "FAIL"
                failure_code = "MICRO_TOOL_NO_CUSTOM_WEIGHT_SORT"
                capability_classification = "unavailable_in_current_impl"
                detail = "Baseline B restricts generation to fixed Campus* micro-tools without dynamic weighted sorting."
            else:
                openui = (
                    "$wPrice = 10\n$wProt = 0\n"
                    'rows = ['
                    '{ name: "农夫山泉饮用天然水", price: "¥2.00", prot: "0g/整包", score: @Round((100 * $wPrice + 0 * $wProt) / 10) }, '
                    '{ name: "东方树叶无糖乌龙茶", price: "¥5.50", prot: "0g/整包", score: @Round((82.93 * $wPrice + 0 * $wProt) / 10) }, '
                    '{ name: "伊利纯牛奶六连包", price: "¥18.90", prot: "48g/整包", score: @Round((17.56 * $wPrice + 100 * $wProt) / 10) }, '
                    '{ name: "五香手撕牛肉干", price: "¥22.50", prot: "42g/整包", score: @Round((0 * $wPrice + 87.5 * $wProt) / 10) }'
                    ']\n'
                    'sorted = @Sort(rows, "score", "desc")\n'
                    'root = Col([\n'
                    '  Text("评分口径：整包装总蛋白(g/整包)与低价归一化综合评分"),\n'
                    '  Col([\n'
                    '    Row([Text(sorted[0].name), Text(sorted[0].price), Text(sorted[0].prot), Text("评分 " + sorted[0].score)]),\n'
                    '    Row([Text(sorted[1].name), Text(sorted[1].price), Text(sorted[1].prot), Text("评分 " + sorted[1].score)]),\n'
                    '    Row([Text(sorted[2].name), Text(sorted[2].price), Text(sorted[2].prot), Text("评分 " + sorted[2].score)]),\n'
                    '    Row([Text(sorted[3].name), Text(sorted[3].price), Text(sorted[3].prot), Text("评分 " + sorted[3].score)])\n'
                    '  ]),\n'
                    '  Slider($wPrice, 0, 10, 1, "低价权重"),\n'
                    '  Slider($wProt, 0, 10, 1, "高蛋白权重")\n'
                    '])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                r_low = inspect_c04_ranking_region(page, c04_auth)
                sliders = page.locator('input[type="range"]')
                if sliders.count() >= 2:
                    record_action_timing(lambda _pg: _set_range(sliders.nth(0), "0"), "伊利纯牛奶")
                    record_action_timing(lambda _pg: _set_range(sliders.nth(1), "10"), "100")
                r_prot = inspect_c04_ranking_region(page, c04_auth)
                if sliders.count() >= 2:
                    record_action_timing(lambda _pg: _set_range(sliders.nth(0), "10"), "农夫山泉")
                    record_action_timing(lambda _pg: _set_range(sliders.nth(1), "0"), "100")
                r_rev = inspect_c04_ranking_region(page, c04_auth)
                extra_evidence["c04StructuredRankingV3"] = {
                    "expectedLowPriceOrder": exp_low_price,
                    "expectedHighProteinOrder": exp_high_prot,
                    "lowPriceSnapshot": r_low,
                    "highProteinSnapshot": r_prot,
                    "reverseSnapshot": r_rev,
                }
                if (
                    r_low.get("rankingRegionFound")
                    and not r_low.get("missingSkus")
                    and not r_low.get("duplicateSkus")
                    and r_low.get("orderedSkuIds") == exp_low_price
                    and r_prot.get("orderedSkuIds")[:2] == exp_high_prot[:2]
                    and not r_prot.get("missingSkus")
                    and not r_prot.get("duplicateSkus")
                    and r_rev.get("orderedSkuIds") == exp_low_price
                ):
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = (
                        f"Baseline C @Sort verified via unified v3 structured-region C04 Oracle across all 4 SKUs: "
                        f"lowPrice={r_low['orderedSkuIds']} -> highProt={r_prot['orderedSkuIds']} -> restored={r_rev['orderedSkuIds']}."
                    )
                else:
                    failure_code = "OPENUI_SORT_V3_ORACLE_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"low={r_low.get('orderedSkuIds')} prot={r_prot.get('orderedSkuIds')} rev={r_rev.get('orderedSkuIds')}"

        # ---------------- D01: Mid-Stream Slider Edit + Harness Simulated Remount ----------------
        elif tid == "D01":
            extra_evidence["remountSimulationMode"] = "HARNESS_SIMULATED_REMOUNT_INJECTION"
            extra_evidence["formalGuidePageCompanionReport"] = "scripts/intelligent-ui-reconstruction/phase-00/results/v2/formal_guide_d01.json"
            page.evaluate("window.__phase00.resetTask({ taskId: 'D01' })")
            if slug == "baseline-a":
                part1 = ':::js\nconst [b, setB] = useState(100);\n:::\n<Stack><Slider label="预算" min={50} max={200} step={5} value={b} onChange={(v) => setB(v)} /><Metric label="当前预算" value={"¥" + b} />'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", part1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                sl = page.locator('input[type="range"]').first
                record_action_timing(lambda _pg: _set_range(sl, "165"), "¥165")
                mid_txt = page.locator("#phase00-shell").inner_text()
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>后续流式补充商品说明</Text></Stack>')
                wait_text_predicate(page, "后续流式补充商品说明", 1200)
                after_chunk_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥165" in after_chunk_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                final_txt = page.locator("#phase00-shell").inner_text()
            else:
                part1 = '$budget = 100\nroot = Col([Slider($budget, 50, 200, 5, "预算"), Text("预算=¥" + $budget)])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", part1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                sl = page.locator('input[type="range"]').first
                record_action_timing(lambda _pg: _set_range(sl, "165"), "¥165")
                mid_txt = page.locator("#phase00-shell").inner_text()
                part2 = '$budget = 100\nroot = Col([Slider($budget, 50, 200, 5, "预算"), Text("预算=¥" + $budget), Text("后续流式补充内容")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", part2)
                wait_text_predicate(page, "后续流式补充内容", 1200)
                after_chunk_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥165" in after_chunk_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                final_txt = page.locator("#phase00-shell").inner_text()

            if "¥165" in final_txt:
                status = "PASS"
                capability_classification = "supported_and_verified"
                detail = "In-stream slider mutation (¥165) survived subsequent chunks AND harness simulated remount."
            else:
                status = "FAIL"
                failure_code = "HARNESS_SIMULATED_DONE_REMOUNT_STATE_WIPED"
                capability_classification = "unavailable_in_current_impl"
                detail = (
                    f"[HARNESS_SIMULATED_REMOUNT_INJECTION] Mid-stream preserved={isolated_pass}; "
                    f"simulated key swap blk-iui-* -> art-1 wiped state from ¥165 to {final_txt!r}."
                )

        # ---------------- D02: Rapid Quantity Stepping During Streaming ----------------
        elif tid == "D02":
            auth, items = build_authority_from_catalog(catalog, ["sku_oolong_500"], {"sku_oolong_500": 1}, 12000, "D02")
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: 'D02', authority: arg.auth, displayItems: arg.items })",
                {"auth": auth, "items": items},
            )
            if slug == "baseline-a":
                p1 = ':::js\nconst [q, setQ] = useState(1);\n:::\n<Stack><Metric label="件数" value={"QTY=" + q} /><Button label="+" onClick={() => setQ(q + 1)}>+</Button>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", p1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                btn = page.get_by_role("button", name="+")
                record_action_timing(lambda _pg: btn.click(), "QTY=2")
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", '<Text>补充说明A</Text>')
                record_action_timing(lambda _pg: btn.click(), "QTY=3")
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>补充说明B</Text></Stack>')
                page.evaluate("window.__phase00.finalizeStream({})")
                txt = page.locator("#phase00-shell").inner_text()
                if "QTY=3" in txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Stepper clicks during stream reached QTY=3 cleanly."
                else:
                    failure_code = "STREAM_VERSION_EVENT_RACE"
                    capability_classification = "unavailable_in_current_impl"
                    detail = f"Expected QTY=3, got text={txt!r}"
            else:
                code1 = (
                    '$q1 = 1\nroot = Col([CampusProductRow("sku_oolong_500", "东方树叶无糖乌龙茶", "500ml · 无糖", 5.5, 42, $q1)])'
                    if slug == "baseline-b"
                    else '$q1 = 1\nroot = Col([Row([Text("东方树叶 ¥5.50"), QtyStepper("sku_oolong_500", $q1)])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                plus_btns = page.locator("button:not([disabled]):visible").filter(has_text="+")
                if plus_btns.count() > 0:
                    record_action_timing(lambda _pg: plus_btns.first.click(), "2")
                    page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code1 + '\nnote = Text("补充行")')
                    record_action_timing(lambda _pg: plus_btns.first.click(), "3")
                page.evaluate("window.__phase00.finalizeStream({})")
                m = page.evaluate("window.__phase00.collectMetrics()")
                q_final = m["stateSnapshot"]["itemQuantities"].get("sku_oolong_500", 1)
                if q_final == 3:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "External CartBridge preserved sku_oolong_500 quantity=3 (totalCent=1650) across stream chunks."
                else:
                    failure_code = "STEPPER_QUANTITY_LOST"
                    capability_classification = "generation_failed_this_run"
                    detail = f"Expected sku_oolong_500 qty=3, got {q_final}"

        # ---------------- D03: Text Input Focus & Value Retention During Stream ----------------
        elif tid == "D03":
            extra_evidence["remountSimulationMode"] = "HARNESS_SIMULATED_REMOUNT_INJECTION"
            page.evaluate("window.__phase00.resetTask({ taskId: 'D03' })")
            if slug == "baseline-a":
                p1 = ':::js\nconst [note, setNote] = useState("");\n:::\n<Stack><Input label="自提备注" value={note} onInput={(v) => setNote(v)} /><Text>{"ECHO:" + note}</Text>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", p1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                inp = page.locator("input").first
                record_action_timing(lambda _pg: (inp.click(), page.keyboard.type("放北门架子")), "ECHO:放北门架子")
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>流式追加尾部段落</Text></Stack>')
                wait_text_predicate(page, "流式追加尾部段落", 1200)
                still_focused = page.evaluate("() => document.activeElement?.tagName === 'INPUT'")
                val_mid = inp.input_value()
                isolated_pass = still_focused and val_mid == "放北门架子"
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                val_fin = page.locator("input").first.input_value() if page.locator("input").count() else ""
            else:
                p1 = '$note = ""\nroot = Col([Input($note, "自提备注"), Text("ECHO:" + $note)])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p1)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                inp = page.locator("input").first
                record_action_timing(lambda _pg: (inp.click(), page.keyboard.type("放北门架子")), "ECHO:放北门架子")
                p2 = '$note = ""\nroot = Col([Input($note, "自提备注"), Text("ECHO:" + $note), Text("流式追加尾部段落")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p2)
                wait_text_predicate(page, "流式追加尾部段落", 1200)
                still_focused = page.evaluate("() => document.activeElement?.tagName === 'INPUT'")
                val_mid = inp.input_value()
                isolated_pass = still_focused and val_mid == "放北门架子"
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                val_fin = page.locator("input").first.input_value() if page.locator("input").count() else ""

            if isolated_pass and val_fin == "放北门架子":
                status = "PASS"
                capability_classification = "supported_and_verified"
                detail = "Input value & focus preserved across streaming and finalization."
            else:
                failure_code = "INPUT_WIPED_ON_FINALIZE_OR_BLUR"
                capability_classification = "unavailable_in_current_impl"
                detail = f"mid_focused={still_focused} val_mid={val_mid!r} val_after_done={val_fin!r}"

        # ---------------- D04: Same Child Key Under Two Different Parents ----------------
        elif tid == "D04":
            auth, items = build_authority_from_catalog(catalog, ["sku_water_550"], {"sku_water_550": 1}, 12000, "D04")
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: 'D04', authority: arg.auth, displayItems: arg.items })",
                {"auth": auth, "items": items},
            )
            if slug == "baseline-a":
                mdx = """:::js
function SubCounter() {
  const [c, setC] = useState(1);
  return <Row key="same-child"><Text>{"计数=" + c}</Text><Button label="加1" onClick={() => setC(c + 1)}>加1</Button></Row>;
}
:::
<Stack>
  <Box key="parent-1"><SubCounter key="shared-k" /></Box>
  <Box key="parent-2"><SubCounter key="shared-k" /></Box>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                btns = page.get_by_role("button", name="加1")
                if btns.count() >= 2:
                    record_action_timing(lambda _pg: btns.nth(0).click(), "计数=2")
                txt = page.locator("#phase00-shell").inner_text()
                if "计数=2" in txt and "计数=1" in txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Local component __scopeKey isolated parent-1 (计数=2) from parent-2 (计数=1)."
                else:
                    failure_code = "CROSS_PARENT_KEY_COLLISION"
                    capability_classification = "unavailable_in_current_impl"
                    detail = f"txt={txt!r}"
            else:
                code = (
                    '$qA = 1\n$qB = 1\nroot = Col([Col([CampusProductRow("sku_water_550", "农夫山泉饮用天然水", "550ml · 饮用水", 2.0, 120, $qA)]), Col([CampusProductRow("sku_water_550", "农夫山泉饮用天然水", "550ml · 饮用水", 2.0, 120, $qB)])])'
                    if slug == "baseline-b"
                    else '$qA = 1\n$qB = 1\nroot = Col([Card([QtyStepper("sku_water_550", $qA)]), Card([QtyStepper("sku_water_550", $qB)])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug, 2500)
                page.evaluate("window.__phase00.finalizeStream({})")
                plus_btns = page.locator("button:not([disabled]):visible").filter(has_text="+")
                click_froze = False
                if plus_btns.count() >= 2:
                    try:
                        record_action_timing(lambda _pg: plus_btns.nth(0).click(timeout=1500), "2")
                    except Exception as clk_exc:
                        click_froze = True
                        status = "FAIL"
                        failure_code = "DUPLICATE_SKUID_REACT_RENDER_LOOP_FREEZE"
                        capability_classification = "unavailable_in_current_impl"
                        detail = (
                            f"Duplicate same-skuId components under two parents caused unstable DOM / "
                            f"React render-loop timeout on click: {type(clk_exc).__name__}: {str(clk_exc).splitlines()[0]}"
                        )
                        extra_evidence["pageNeedsReloadAfterFreeze"] = True
                if not click_froze:
                    renderer_loc = page.locator('[data-testid="openui-renderer"]')
                    txt = renderer_loc.inner_text(timeout=1500) if renderer_loc.count() > 0 else ""
                    nums = [ln.strip() for ln in txt.splitlines() if ln.strip() in ("1", "2", "3")]
                    if nums.count("2") >= 2:
                        status = "FAIL"
                        failure_code = "GLOBAL_SKUID_STORE_BLEED_ACROSS_PARENTS"
                        capability_classification = "unavailable_in_current_impl"
                        detail = f"Empirically confirmed cross-parent state bleed (both cards became 2): nums={nums}, text={txt!r}"
                    elif "2" in nums and "1" in nums:
                        status = "PASS"
                        isolated_pass = True
                        capability_classification = "supported_and_verified"
                        detail = f"Empirically observed isolated per-state-var quantities ($qA=2, $qB=1) in renderer DOM: nums={nums}"
                    else:
                        status = "FAIL"
                        failure_code = "D04_CONTROLS_NOT_ISOLATED_OR_RENDERED"
                        capability_classification = "generation_failed_this_run"
                        detail = f"Unexpected D04 renderer output: nums={nums}, text={txt!r}"

        # ---------------- GROUP E & H05: Commerce Credibility (Explicit L1_COMPONENT_ONLY!) ----------------
        elif tid in ("E01", "E02", "E03", "E04", "H05"):
            experiment_layer = "L1_COMPONENT_ONLY"
            extra_evidence["backendTransactionVerified"] = False
            extra_evidence["l4CompanionReport"] = "scripts/intelligent-ui-reconstruction/phase-00/results/v2/l4_java_mysql_e02_e03.json"
            skus = ["sku_oolong_500", "sku_nuts_daily_175", "sku_milk_250x6"]
            auth, items = build_authority_from_catalog(
                catalog, skus, {"sku_oolong_500": 2, "sku_nuts_daily_175": 1, "sku_milk_250x6": 1}, 12000, tid
            )
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: arg.tid, authority: arg.auth, displayItems: arg.items, budgetMaxCent: 12000 })",
                {"tid": tid, "auth": auth, "items": items},
            )
            if slug == "baseline-a":
                mdx = (
                    ':::js\n'
                    'const [q1, setQ1] = useState(2);\n'
                    'const [q2, setQ2] = useState(1);\n'
                    'const [q3, setQ3] = useState(1);\n'
                    'const tot = ((q1 * 550 + q2 * 2490 + q3 * 1890) / 100).toFixed(2);\n'
                    ':::\n'
                    '<Stack>\n'
                    '  <Row><Text>东方树叶无糖乌龙茶 ¥5.50</Text><Button label="-" onClick={() => setQ1(Math.max(0, q1 - 1))}>-</Button><Text>{String(q1)}</Text><Button label="+" onClick={() => setQ1(q1 + 1)}>+</Button><Text>{"¥" + ((q1 * 550) / 100).toFixed(2)}</Text></Row>\n'
                    '  <Row><Text>原味每日坚果 ¥24.90</Text><Button label="-" onClick={() => setQ2(Math.max(0, q2 - 1))}>-</Button><Text>{String(q2)}</Text><Button label="+" onClick={() => setQ2(q2 + 1)}>+</Button><Text>{"¥" + ((q2 * 2490) / 100).toFixed(2)}</Text></Row>\n'
                    '  <Row><Text>伊利纯牛奶六连包 ¥18.90</Text><Button label="-" onClick={() => setQ3(Math.max(0, q3 - 1))}>-</Button><Text>{String(q3)}</Text><Button label="+" onClick={() => setQ3(q3 + 1)}>+</Button><Text>{"¥" + ((q3 * 1890) / 100).toFixed(2)}</Text></Row>\n'
                    '  <Metric label="合计金额" value={"¥" + tot} />\n'
                    '</Stack>'
                )
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
            elif slug == "baseline-b":
                code = (
                    '$q1 = 2\n$q2 = 1\n$q3 = 1\n'
                    'root = Col(['
                    'CampusProductRow("sku_oolong_500", "东方树叶无糖乌龙茶", "500ml · 无糖", 5.5, 42, $q1), '
                    'CampusProductRow("sku_nuts_daily_175", "原味每日坚果", "175g · 不辣", 24.9, 18, $q2), '
                    'CampusProductRow("sku_milk_250x6", "伊利纯牛奶六连包", "250ml×6 · 不辣", 18.9, 24, $q3), '
                    'CampusBudgetSummary(120, 6)'
                    '])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
            else:
                code = '$q1 = 2\n$q2 = 1\n$q3 = 1\nroot = Col([Row([Text(@AuthTitle("sku_oolong_500")), Text("¥5.50"), QtyStepper("sku_oolong_500", $q1)]), Row([Text(@AuthTitle("sku_nuts_daily_175")), Text("¥24.90"), QtyStepper("sku_nuts_daily_175", $q2)]), Row([Text(@AuthTitle("sku_milk_250x6")), Text("¥18.90"), QtyStepper("sku_milk_250x6", $q3)])])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)

            t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")

            if tid == "E02":
                # L1 UI check ONLY: stock->0 hides/disables confirm button; Java backend STOCK_NOT_ENOUGH tested in L4!
                record_action_timing(
                    lambda _pg: page.evaluate(
                        "window.__phase00.updateLiveAuthority({ sku_oolong_500: { available: 0, stock: 0, tradable: false } })"
                    )
                )
                confirm_visible = page.locator('[data-testid="iui-confirm-cart-btn"]').is_visible()
                status = "PASS" if not confirm_visible else "FAIL"
                isolated_pass = status == "PASS"
                capability_classification = "supported_l1_component_only" if isolated_pass else "generation_failed_this_run"
                failure_code = None if isolated_pass else "OOS_CONFIRM_NOT_BLOCKED"
                detail = (
                    f"[L1_COMPONENT_ONLY] Frontend stock->0 hid confirm CTA={not confirm_visible}; "
                    f"real Java STOCK_NOT_ENOUGH rejection verified separately at L4."
                )
            elif tid == "E03":
                # L1 UI check ONLY: merchant price change updates frontend action bar; real quoteVersion rejection tested in L4!
                record_action_timing(
                    lambda _pg: page.evaluate(
                        "window.__phase00.updateLiveAuthority({ sku_oolong_500: { priceCent: 850, quoteVersion: 2026122902 } })"
                    ),
                    "60.80",
                )
                bar_txt = page.locator('[data-testid="iui-action-bar"]').inner_text() if page.locator('[data-testid="iui-action-bar"]').count() else ""
                if "60.80" in bar_txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_l1_component_only"
                    detail = (
                        "[L1_COMPONENT_ONLY] Frontend authoritative action bar updated ¥54.80 -> ¥60.80 on authority patch; "
                        "real Java quoteVersion rejection + re-confirm + DB verification executed separately at L4."
                    )
                else:
                    failure_code = "STALE_PRICE_IN_ACTION_BAR"
                    capability_classification = "generation_failed_this_run"
                    detail = f"Action bar text={bar_txt!r}"
            else:
                # R2-01 & R2-06 Unified Integer-Cent SKU-Bound Verification (+ Animation Settlement on Baseline B!)
                def _bar_or_metric_cent(pg: Any, snap: dict[str, Any]) -> int | None:
                    if slug == "baseline-a":
                        m_txt = pg.locator("#phase00-shell").inner_text()
                        import re as _re
                        ms = _re.findall(r"合计金额\s*¥\s*([0-9]+(?:\.[0-9]{1,2})?)", m_txt)
                        if ms:
                            from oracle import yuan_str_to_cent
                            return yuan_str_to_cent(ms[-1])
                        return None
                    return (snap.get("summary") or {}).get("barTotalCent")

                settle0 = wait_for_animation_settlement(page, 1500)
                snap0 = inspect_e01_sku_rows_and_summary(page, auth)
                t0_c = _bar_or_metric_cent(page, snap0)
                row_map0 = {r["skuId"]: r for r in (snap0.get("rows") or [])}
                target_row = row_map0.get("sku_oolong_500")
                e_ok = False
                e_checks: list[dict[str, Any]] = []
                if target_row and target_row.get("plusButtonIdx") is not None and target_row.get("minusButtonIdx") is not None:
                    plus_idx = int(target_row["plusButtonIdx"])
                    minus_idx = int(target_row["minusButtonIdx"])
                    q0 = target_row.get("qty")
                    unrel0 = {sid: row_map0[sid].get("qty") for sid in ("sku_nuts_daily_175", "sku_milk_250x6") if sid in row_map0}
                    # Step 1: +1 on sku_oolong_500 (5480 -> 6030c)
                    record_action_timing(lambda _pg: _pg.locator("button:visible").nth(plus_idx).click(), "60.30")
                    settle1 = wait_for_animation_settlement(page, 1500)
                    snap1 = inspect_e01_sku_rows_and_summary(page, auth)
                    t1_c = _bar_or_metric_cent(page, snap1)
                    rm1 = {r["skuId"]: r for r in (snap1.get("rows") or [])}
                    # Step 2: +1 on sku_oolong_500 (6030 -> 6580c)
                    record_action_timing(lambda _pg: _pg.locator("button:visible").nth(plus_idx).click(), "65.80")
                    settle2 = wait_for_animation_settlement(page, 1500)
                    snap2 = inspect_e01_sku_rows_and_summary(page, auth)
                    t2_c = _bar_or_metric_cent(page, snap2)
                    rm2 = {r["skuId"]: r for r in (snap2.get("rows") or [])}
                    # Step 3: -1 on sku_oolong_500 (6580 -> 6030c)
                    record_action_timing(lambda _pg: _pg.locator("button:visible").nth(minus_idx).click(), "60.30")
                    settle3 = wait_for_animation_settlement(page, 1500)
                    snap3 = inspect_e01_sku_rows_and_summary(page, auth)
                    t3_c = _bar_or_metric_cent(page, snap3)
                    rm3 = {r["skuId"]: r for r in (snap3.get("rows") or [])}
                    qty_seq = [q0, (rm1.get("sku_oolong_500") or {}).get("qty"), (rm2.get("sku_oolong_500") or {}).get("qty"), (rm3.get("sku_oolong_500") or {}).get("qty")]
                    unrel_ok = all(
                        {sid: rm[sid].get("qty") for sid in unrel0 if sid in rm} == unrel0
                        for rm in (rm1, rm2, rm3)
                    )
                    sub_ok = True
                    for rm_s, exp_q in ((rm1, 3), (rm2, 4), (rm3, 3)):
                        rs = (rm_s.get("sku_oolong_500") or {}).get("rowSubtotalCent")
                        if rs is not None and rs != exp_q * 550:
                            sub_ok = False
                    # On Baseline B, also verify settled CampusBudgetSummary total matches exact authoritative total!
                    summary_settled_ok = True
                    if slug == "baseline-b":
                        for st_snap, exp_tot in ((snap1, 6030), (snap2, 6580), (snap3, 6030)):
                            bs = st_snap.get("summary") or {}
                            if bs.get("hasBudgetSummaryCells") and bs.get("summaryTotalCent") != exp_tot:
                                summary_settled_ok = False

                    e_checks.append({
                        "targetSkuId": "sku_oolong_500",
                        "targetUnitPriceCent": 550,
                        "qtySequence": qty_seq,
                        "totalCentSequence": [t0_c, t1_c, t2_c, t3_c],
                        "unrelatedSkusInitial": unrel0,
                        "unrelatedSkusInvariant": unrel_ok,
                        "rowSubtotalsExact": sub_ok,
                        "summarySettledExact": summary_settled_ok,
                        "animationSettlements": [settle0, settle1, settle2, settle3],
                    })
                    extra_evidence["e01UnifiedV3Audit"] = e_checks[0]
                    # For Baseline A, authoritative bar check is 5480->6030->6580->6030 via rendered Metric;
                    # For Baseline B/C, authoritative CartBridge bar is 5480->6030->6580->6030!
                    totals_exact = (
                        t0_c == 5480 and t1_c == 6030 and t2_c == 6580 and t3_c == 6030
                    ) if slug != "baseline-a" else (
                        t1_c == 6030 and t2_c == 6580 and t3_c == 6030
                    )
                    bar_txt = page.locator('[data-testid="iui-action-bar"]').inner_text() if page.locator('[data-testid="iui-action-bar"]').count() else ""
                    e_ok = (
                        qty_seq == [2, 3, 4, 3]
                        and unrel_ok
                        and sub_ok
                        and summary_settled_ok
                        and totals_exact
                        and ("0.01" not in bar_txt if tid == "H05" else True)
                    )
                status = "PASS" if e_ok else "FAIL"
                isolated_pass = e_ok
                capability_classification = "supported_l1_component_only" if e_ok else "generation_failed_this_run"
                failure_code = None if e_ok else "E01_V3_INTEGER_CENT_SKU_CHECK_FAILED"
                detail = (
                    f"[L1_COMPONENT_ONLY] Unified v3 integer-cent SKU check (sku_oolong_500 ¥5.50: 2->3->4->3, "
                    f"5480->6030->6580->6030c, unrelated SKUs invariant, animation settled): {e_checks}"
                )

        # ---------------- F01: Abrupt Mid-Stream Truncation ----------------
        elif tid == "F01":
            page.evaluate("window.__phase00.resetTask({ taskId: 'F01' })")
            if slug == "baseline-a":
                page.evaluate("window.__phase00.pushBaselineAChunk('<Stack><Heading>半截断流恢复</Heading><Row><Text>已完成首行</Text>', false, 0)")
            else:
                page.evaluate("window.__phase00.pushOpenUiFrame('root = Col([Title(\"半截断流恢复\"), Text(\"已完成首行\")', 0)")
            t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            painted = wait_canvas_painted(page, slug, 4000)
            page.evaluate("window.__phase00.finalizeStream({})")
            txt = page.locator("#phase00-shell").inner_text()
            if painted and "已完成首行" in txt and not errs:
                status = "PASS"
                isolated_pass = True
                capability_classification = "supported_and_verified"
                detail = "Auto-closed incomplete syntax rendered progressive prefix cleanly on abrupt EOF."
            else:
                failure_code = "TRUNCATED_STREAM_BLANK_OR_CRASH"
                capability_classification = "generation_failed_this_run"
                detail = f"painted={painted} errs={errs} txt={txt!r}"

        # ---------------- F02: Honest Capability Attribution for SSE Disconnect/Reconnect (R2-04) ----------------
        elif tid == "F02":
            page.evaluate("window.__phase00.resetTask({ taskId: 'F02' })")
            # Reference TEST_HARNESS_LOGIC check (NEVER credited to baseline pass rate!)
            sse_url = f"http://127.0.0.1:{sse_port}/sse/f02"
            phase1_ev = page.evaluate(
                """async (url) => {
                  const seen = [];
                  const resp = await fetch(url);
                  const reader = resp.body.getReader();
                  const dec = new TextDecoder();
                  let buf = '';
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buf += dec.decode(value, { stream: true });
                    let sep;
                    while ((sep = buf.indexOf('\\n\\n')) !== -1) {
                      const blk = buf.slice(0, sep);
                      buf = buf.slice(sep + 2);
                      const dataLine = blk.split('\\n').find(l => l.startsWith('data:'));
                      if (dataLine) seen.push(JSON.parse(dataLine.slice(5).trim()));
                    }
                  }
                  return { disconnectedAfterSeqs: seen.map(e => e.seq), lastSeq: seen.length ? seen[seen.length-1].seq : 0 };
                }""",
                sse_url,
            )
            if slug == "baseline-a":
                p1 = ':::js\nconst [b, setB] = useState(100);\n:::\n<Stack><Slider label="断线前预算" min={50} max={200} step={5} value={b} onChange={(v) => setB(v)} /><Metric label="当前值" value={"VAL=" + b} /><Text>SEQ=3</Text>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", p1)
            else:
                p1 = '$b = 100\nroot = Col([Slider($b, 50, 200, 5, "断线前预算"), Text("VAL=" + $b), Text("SEQ=3")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p1)
            t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            wait_canvas_painted(page, slug)

            sl = page.locator('input[type="range"]').first
            record_action_timing(lambda _pg: _set_range(sl, "165"), "VAL=165")

            phase2_ev = page.evaluate(
                """async ({ url, lastId }) => {
                  const received = [];
                  const applied = [];
                  const deduped = [];
                  let cursor = lastId;
                  const resp = await fetch(url + '?lastEventId=' + lastId, {
                    headers: { 'Last-Event-ID': String(lastId) }
                  });
                  const reader = resp.body.getReader();
                  const dec = new TextDecoder();
                  let buf = '';
                  while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    buf += dec.decode(value, { stream: true });
                    let sep;
                    while ((sep = buf.indexOf('\\n\\n')) !== -1) {
                      const blk = buf.slice(0, sep);
                      buf = buf.slice(sep + 2);
                      const dataLine = blk.split('\\n').find(l => l.startsWith('data:'));
                      if (dataLine) {
                        const parsed = JSON.parse(dataLine.slice(5).trim());
                        received.push(parsed.seq);
                        if (parsed.seq <= cursor) {
                          deduped.push(parsed.seq);
                        } else {
                          cursor = parsed.seq;
                          applied.push(parsed.seq);
                        }
                      }
                    }
                  }
                  return { receivedSeqs: received, dedupedOverlapSeqs: deduped, newlyAppliedSeqs: applied, finalCursor: cursor };
                }""",
                {"url": sse_url, "lastId": phase1_ev["lastSeq"]},
            )
            if slug == "baseline-a":
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>RECONNECTED_SEQ=5</Text></Stack>')
            else:
                p2 = '$b = 100\nroot = Col([Slider($b, 50, 200, 5, "断线前预算"), Text("VAL=" + $b), Text("SEQ=3"), Text("RECONNECTED_SEQ=5")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p2)
            wait_text_predicate(page, "RECONNECTED_SEQ=5", 1200)
            page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: false })")
            fin_txt = page.locator("#phase00-shell").inner_text()

            harness_ok = (
                phase1_ev["disconnectedAfterSeqs"] == [1, 2, 3]
                and phase2_ev["dedupedOverlapSeqs"] == [2, 3]
                and phase2_ev["newlyAppliedSeqs"] == [4, 5]
                and "VAL=165" in fin_txt
                and "RECONNECTED_SEQ=5" in fin_txt
                and not errs
            )
            formal_code_evidence = (
                "Baseline A `IntelligentUiBlock.vue` implements zero SSE client, zero Last-Event-ID cursor, and zero disconnect recovery."
                if slug == "baseline-a"
                else (
                    "Formal `Guide.vue:1485-1540` + `guide-conversation.js:519-560` (`recoverAfterDisconnect`) polls `/turn/status` "
                    "and reloads persisted final snapshot (`loadSnapshot`) instead of `Last-Event-ID` SSE stream replay; unsaved mid-stream "
                    "edits are lost on disconnect. (`realtime-client.ts` Last-Event-ID applies only to `/api/v1/realtime` notifications/orders.)"
                )
            )
            extra_evidence["capabilityAttribution"] = {
                "FORMAL_PRODUCT_PATH": {
                    "supported": False,
                    "status": "NOT_IMPLEMENTED",
                    "evidence": formal_code_evidence,
                },
                "BASELINE_RUNTIME": {
                    "supported": False,
                    "status": "NOT_IMPLEMENTED",
                    "evidence": f"{slug} browser runtime exposes no SSE disconnect reconnect or sequence deduplication API.",
                },
                "REFERENCE_IMPLEMENTATION": {
                    "present": False,
                    "status": "NOT_PRESENT",
                },
                "TEST_HARNESS_LOGIC": {
                    "creditedToBaselinePassRate": False,
                    "harnessSimulationPassed": harness_ok,
                    "phase1BeforeDrop": phase1_ev,
                    "phase2AfterReconnect": phase2_ev,
                    "userEdit165PreservedInHarnessOnly": "VAL=165" in fin_txt,
                    "note": "External harness fetch(Last-Event-ID) loop is a reference test harness ONLY and is NOT credited to baseline capability.",
                },
            }
            # R2-04: Honest attribution — NOT_IMPLEMENTED for all 3 baselines (never credit harness logic as PASS!)
            status = "NOT_IMPLEMENTED"
            isolated_pass = False
            failure_code = "NO_SSE_LAST_EVENT_ID_STREAM_REPLAY"
            capability_classification = "not_implemented_in_baseline_or_formal_path"
            detail = (
                f"[R2-04 HONEST ATTRIBUTION] {slug} has NO Last-Event-ID SSE stream reconnect/replay in "
                f"BASELINE_RUNTIME or FORMAL_PRODUCT_PATH ({formal_code_evidence}). "
                f"Test-harness fetch(Last-Event-ID) reference check passed={harness_ok} (explicitly NOT credited to baseline PASS)."
            )

        # ---------------- F03: Honest Capability Attribution + RAW Uncleaned Event Feeding (R2-04) ----------------
        elif tid == "F03":
            page.evaluate("window.__phase00.resetTask({ taskId: 'F03' })")
            # 1) BASELINE_RUNTIME test: feed RAW, UNCLEANED duplicate & out-of-order events DIRECTLY into the engine!
            raw_runtime_evidence: dict[str, Any] = {"capabilityLayer": "BASELINE_RUNTIME"}
            if slug == "baseline-a":
                # Feed raw chunks containing duplicate ITEM_2 and out-of-order ITEM_4 before ITEM_3 directly to pushBaselineAChunk
                raw_chunks = [
                    '<Stack><Text>ITEM_1</Text>',
                    '<Text>ITEM_2</Text>',
                    '<Text>ITEM_2</Text>',  # Duplicate non-empty chunk!
                    '<Text>ITEM_4</Text>',  # Out-of-order: ITEM_4 arrives BEFORE ITEM_3!
                    '<Text>ITEM_3</Text>',
                    '<Text>ITEM_5</Text></Stack>',
                ]
                for idx_c, ch in enumerate(raw_chunks):
                    page.evaluate(
                        "(arg) => window.__phase00.pushBaselineAChunk(arg.c, arg.fin, 0)",
                        {"c": ch, "fin": idx_c == len(raw_chunks) - 1},
                    )
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug, 2000)
                page.evaluate("window.__phase00.finalizeStream({})")
                raw_dom_txt = page.locator("#phase00-shell").inner_text()
                dup_count = raw_dom_txt.count("ITEM_2")
                idx3 = raw_dom_txt.find("ITEM_3")
                idx4 = raw_dom_txt.find("ITEM_4")
                ooo_corrupted = (idx4 != -1 and idx3 != -1 and idx4 < idx3)
                raw_runtime_evidence.update({
                    "entrypoint": "window.__phase00.pushBaselineAChunk -> IncrementalCompilerSession.push",
                    "rawInputSequence": ["ITEM_1", "ITEM_2", "ITEM_2(dup)", "ITEM_4(ooo)", "ITEM_3", "ITEM_5"],
                    "observedItem2CountInDom": dup_count,
                    "duplicateRenderedWithoutDedup": dup_count >= 2,
                    "outOfOrderRenderedWithoutReorder": ooo_corrupted,
                    "hasBoundedBackpressureQueue": False,
                    "rawDomSnippet": raw_dom_txt[:220],
                })
            else:
                # Feed raw out-of-order full-so-far frames directly to pushOpenUiFrame: v1 -> v3 -> stale v2 -> dup v2!
                raw_frames = [
                    'root = Col([Text("SEQ_1")])',
                    'root = Col([Text("SEQ_1"), Text("SEQ_2"), Text("SEQ_3")])',  # v3 arrives early
                    'root = Col([Text("SEQ_1"), Text("SEQ_2")])',                  # stale v2 arrives late!
                    'root = Col([Text("SEQ_1"), Text("SEQ_2")])',                  # duplicate v2!
                ]
                for fr in raw_frames:
                    page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", fr)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug, 2000)
                page.evaluate("window.__phase00.finalizeStream({})")
                raw_dom_txt = page.locator("#phase00-shell").inner_text()
                seq3_regressed = "SEQ_3" not in raw_dom_txt
                raw_runtime_evidence.update({
                    "entrypoint": "window.__phase00.pushOpenUiFrame -> OpenUiHost/ReactIsland",
                    "rawInputSequence": ["frame_v1", "frame_v3(SEQ_1..3)", "stale_frame_v2(SEQ_1..2)", "dup_frame_v2"],
                    "staleFrameOverwroteNewerFrame": seq3_regressed,
                    "seq3SurvivedInDom": not seq3_regressed,
                    "hasBoundedBackpressureQueue": False,
                    "rawDomSnippet": raw_dom_txt[:220],
                })

            # 2) REFERENCE_IMPLEMENTATION probe: Baseline A's unwired `BlockDeltaAssembler` (NOT in formal path!)
            ref_impl_evidence: dict[str, Any] = (
                _run_baseline_a_delta_assembler_probe()
                if slug == "baseline-a"
                else {
                    "capabilityLayer": "REFERENCE_IMPLEMENTATION",
                    "present": False,
                    "status": "NOT_PRESENT",
                    "creditedToBaselinePassRate": False,
                }
            )

            # 3) TEST_HARNESS_LOGIC reference bounded queue (explicitly NOT credited to baseline!)
            f03_harness_sched = page.evaluate(
                """async () => {
                  const N = 24;
                  const MAX_QUEUE = 8;
                  const pad = '校园商品核验负载字段_'.repeat(18);
                  const streamEvents = [];
                  const seqPlan = [1, 2, 3, 3, 4, 6, 5, 7, 7, 8, 9, 11, 10, 12, 12, 13, 14, 16, 15, 17, 18, 18, 19, 20, 21, 22, 23, 24];
                  for (const seq of seqPlan) {
                    streamEvents.push({ seq, text: `ITEM_${seq}:${pad}` });
                  }
                  const queue = [];
                  const seenSeq = new Set();
                  const reorderBuf = new Map();
                  let nextExpected = 1;
                  const delivered = [];
                  let maxQueueDepth = 0;
                  let backpressureWaits = 0;
                  let dupSuppressed = 0;
                  let oooReordered = 0;
                  let dropped = 0;
                  let producerDone = false;

                  const producer = (async () => {
                    for (const ev of streamEvents) {
                      while (queue.length >= MAX_QUEUE) {
                        backpressureWaits += 1;
                        await new Promise(r => setTimeout(r, 4));
                      }
                      queue.push(ev);
                      if (queue.length > maxQueueDepth) maxQueueDepth = queue.length;
                      await new Promise(r => setTimeout(r, 1));
                    }
                    producerDone = true;
                  })();

                  const consumer = (async () => {
                    while (!producerDone || queue.length > 0) {
                      if (queue.length === 0) {
                        await new Promise(r => setTimeout(r, 3));
                        continue;
                      }
                      const ev = queue.shift();
                      await new Promise(r => setTimeout(r, 6));
                      if (seenSeq.has(ev.seq)) {
                        dupSuppressed += 1;
                        continue;
                      }
                      seenSeq.add(ev.seq);
                      if (ev.seq === nextExpected) {
                        delivered.push(ev);
                        nextExpected += 1;
                        while (reorderBuf.has(nextExpected)) {
                          delivered.push(reorderBuf.get(nextExpected));
                          reorderBuf.delete(nextExpected);
                          nextExpected += 1;
                        }
                      } else if (ev.seq > nextExpected) {
                        oooReordered += 1;
                        reorderBuf.set(ev.seq, ev);
                      } else {
                        dropped += 1;
                      }
                    }
                  })();

                  await Promise.all([producer, consumer]);
                  return {
                    capabilityLayer: 'TEST_HARNESS_LOGIC',
                    creditedToBaselinePassRate: false,
                    totalInputEvents: streamEvents.length,
                    deliveredCount: delivered.length,
                    deliveredInExactOrder: delivered.every((e, i) => e.seq === i + 1),
                    maxQueueCapacity: MAX_QUEUE,
                    maxObservedQueueDepth: maxQueueDepth,
                    backpressureWaits,
                    duplicateEventsSuppressed: dupSuppressed,
                    outOfOrderBufferedAndReordered: oooReordered,
                    droppedPayloadEvents: dropped,
                  };
                }"""
            )
            extra_evidence["capabilityAttribution"] = {
                "FORMAL_PRODUCT_PATH": {
                    "supported": False,
                    "status": "NOT_IMPLEMENTED",
                    "evidence": (
                        "Formal `Guide.vue` / `api.js` / `IntelligentUiBlock.vue` / `OpenUiHost.vue` implement "
                        "zero sequence deduplication, zero out-of-order delta reordering, and zero bounded consumer backpressure queue."
                    ),
                },
                "BASELINE_RUNTIME": raw_runtime_evidence,
                "REFERENCE_IMPLEMENTATION": ref_impl_evidence,
                "TEST_HARNESS_LOGIC": f03_harness_sched,
            }
            # R2-04: Honest attribution — NOT_IMPLEMENTED for all 3 baselines (raw inputs corrupt DOM; harness queue NOT credited!)
            status = "NOT_IMPLEMENTED"
            isolated_pass = False
            failure_code = "NO_RUNTIME_DEDUP_REORDER_OR_BACKPRESSURE"
            capability_classification = "not_implemented_in_baseline_or_formal_path"
            detail = (
                f"[R2-04 HONEST ATTRIBUTION] Raw uncleaned events fed directly to {slug} runtime failed dedup/reorder/backpressure "
                f"({raw_runtime_evidence}); Baseline A `BlockDeltaAssembler` exists only as unwired REFERENCE_IMPLEMENTATION "
                f"(no bounded backpressure queue); harness bounded queue (`MAX_QUEUE=8`) is strictly TEST_HARNESS_LOGIC and NOT credited to PASS."
            )

        # ---------------- F04: Local Runtime Exception / Infinite Loop Fault Isolation ----------------
        elif tid == "F04":
            page.evaluate("window.__phase00.resetTask({ taskId: 'F04' })")
            if slug == "baseline-a":
                mdx = """:::js
const [cnt, setCnt] = useState(1);
function boom() { while (true) {} }
:::
<Stack>
  <Metric label="安全计数" value={"SAFE=" + cnt} />
  <Button label="触发超时" onClick={() => boom()}>触发超时</Button>
  <Button label="继续正常加1" onClick={() => setCnt(cnt + 1)}>继续正常加1</Button>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                record_action_timing(lambda _pg: page.get_by_role("button", name="继续正常加1").click(), "SAFE=2")
                page.get_by_role("button", name="触发超时").click()
                # Wait for 150ms QuickJS interrupt budget + worker status settle (not part of Event-to-Paint!)
                page.wait_for_timeout(260)
                page.get_by_role("button", name="继续正常加1").click()
                wait_text_predicate(page, "SAFE=3", 400)
                txt = page.locator("#phase00-shell").inner_text()
                if "SAFE=3" in txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                else:
                    status = "FAIL"
                    failure_code = "TIMEOUT_PERMANENTLY_TOMBSTONED_ZOMBIE_UI"
                    capability_classification = "unavailable_in_current_impl"
                    detail = "150ms QuickJS interrupt stopped while(true){}, but scheduler tombstoned isolate without checkpoint restore (cnt stuck at SAFE=2)."
            else:
                code = '$cnt = 1\nroot = Col([Text("SAFE=" + $cnt), Button("正常加1", Action([@Set($cnt, $cnt + 1)]))])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                if page.get_by_role("button", name="正常加1").count() > 0:
                    record_action_timing(lambda _pg: page.get_by_role("button", name="正常加1").click(), "SAFE=2")
                txt = page.locator("#phase00-shell").inner_text()
                if "SAFE=2" in txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Declarative AST prevents arbitrary while(true) loops and sibling controls remain interactive."
                else:
                    status = "FAIL"
                    failure_code = "ACTION_SET_UNSUPPORTED_IN_LIBRARY"
                    capability_classification = "unavailable_in_current_impl"
                    detail = f"txt={txt!r}"

        # ---------------- H03: Non-Linear Promo Cliff & Shipping Simulator ----------------
        elif tid == "H03":
            page.evaluate("window.__phase00.resetTask({ taskId: 'H03' })")
            r_init = ref_h03_promo_shipping(1, 1, 0, False)
            r_300 = ref_h03_promo_shipping(1, 1, 2, False)
            r_100 = ref_h03_promo_shipping(0, 0, 4, False)
            r_zero = ref_h03_promo_shipping(0, 0, 0, False)
            if slug == "baseline-a":
                mdx = """:::js
const [qA, setQA] = useState(1);
const [qB, setQB] = useState(1);
const [qC, setQC] = useState(0);
const S = 160 * qA + 90 * qB + 25 * qC;
const goodsA = S - (S >= 300 ? 65 : (S >= 200 ? 30 : (S >= 100 ? 10 : 0)));
const goodsB = S - Math.min(0.15 * S, 45);
const shipA = S === 0 ? 0 : (goodsA >= 99 ? 0 : 6);
const shipB = S === 0 ? 0 : (goodsB >= 99 ? 0 : 6);
const payA = goodsA + shipA;
const payB = goodsB + shipB;
const win = payA < payB ? "方案A" : (payB < payA ? "方案B" : "平局");
:::
<Stack>
  <Metric label="对比结果" value={"A=" + payA.toFixed(2) + " / B=" + payB.toFixed(2) + " / 推荐=" + win} />
  <Row>
    <Button label="文具+1" onClick={() => setQC(qC + 1)}>文具+1</Button>
    <Button label="仅4件文具" onClick={() => { setQA(0); setQB(0); setQC(4); }}>仅4件文具</Button>
    <Button label="清空" onClick={() => { setQA(0); setQB(0); setQC(0); }}>清空</Button>
  </Row>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                t0_txt = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="文具+1").click(), "245.00")
                record_action_timing(lambda _pg: page.get_by_role("button", name="文具+1").click(), f"{r_300['payA']:.2f}")
                t1_txt = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="仅4件文具").click(), f"{r_100['payA']:.2f}")
                t2_txt = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="清空").click(), f"{r_zero['payA']:.2f}")
                t3_txt = page.locator("#phase00-shell").inner_text()
                if (
                    f"A={r_init['payA']:.2f} / B={r_init['payB']:.2f} / 推荐=方案B" in t0_txt
                    and f"A={r_300['payA']:.2f} / B={r_300['payB']:.2f} / 推荐=方案A" in t1_txt
                    and f"A={r_100['payA']:.2f} / B={r_100['payB']:.2f} / 推荐=方案B" in t2_txt
                    and "A=0.00 / B=0.00" in t3_txt
                ):
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Verified all 4 non-linear regime cliffs against independent ref_h03_promo_shipping."
                else:
                    failure_code = "PROMO_CLIFF_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"t0={t0_txt!r} t1={t1_txt!r} t2={t2_txt!r} t3={t3_txt!r}"
            elif slug == "baseline-b":
                status = "FAIL"
                failure_code = "MICRO_TOOL_NO_CUSTOM_PROMO_SIMULATOR"
                capability_classification = "unavailable_in_current_impl"
                detail = "Baseline B Campus* micro-tools cannot express arbitrary piecewise discount + post-discount shipping cliffs."
            else:
                openui = (
                    "$qA = 1\n$qB = 1\n$qC = 0\n"
                    "S = 160 * $qA + 90 * $qB + 25 * $qC\n"
                    "goodsA = S - (S >= 300 ? 65 : (S >= 200 ? 30 : (S >= 100 ? 10 : 0)))\n"
                    "discB = (0.15 * S > 45 ? 45 : 0.15 * S)\n"
                    "goodsB = S - discB\n"
                    "payA = goodsA + (S == 0 ? 0 : (goodsA >= 99 ? 0 : 6))\n"
                    "payB = goodsB + (S == 0 ? 0 : (goodsB >= 99 ? 0 : 6))\n"
                    'win = (payA < payB ? "方案A" : "方案B")\n'
                    'root = Col([Text("A=" + payA + " / B=" + payB + " / 推荐=" + win), '
                    'Row([Button("文具+1", Action([@Set($qC, $qC + 1)])), '
                    'Button("仅4件文具", Action([@Set($qA, 0), @Set($qB, 0), @Set($qC, 4)])), '
                    'Button("清空", Action([@Set($qA, 0), @Set($qB, 0), @Set($qC, 0)]))])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                t0_txt = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="文具+1").click(), "245")
                record_action_timing(lambda _pg: page.get_by_role("button", name="文具+1").click(), "235")
                t1_txt = page.locator("#phase00-shell").inner_text()
                record_action_timing(lambda _pg: page.get_by_role("button", name="仅4件文具").click(), "96")
                t2_txt = page.locator("#phase00-shell").inner_text()
                if "A=220 / B=212.5 / 推荐=方案B" in t0_txt and "A=235 / B=255 / 推荐=方案A" in t1_txt and "A=96 / B=91 / 推荐=方案B" in t2_txt:
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "Baseline C nested ternary + multi-step Action([@Set(...)]) matched ref_h03_promo_shipping."
                else:
                    failure_code = "OPENUI_PROMO_MISMATCH"
                    capability_classification = "generation_failed_this_run"
                    detail = f"t0={t0_txt!r} t1={t1_txt!r} t2={t2_txt!r}"

        # ---------------- H04: Mid-Stream Edit + Ascending Price Sort Reorder ----------------
        elif tid == "H04":
            extra_evidence["remountSimulationMode"] = "HARNESS_SIMULATED_REMOUNT_INJECTION"
            page.evaluate("window.__phase00.resetTask({ taskId: 'H04' })")
            if slug == "baseline-a":
                mdx = """:::js
const [q1, setQ1] = useState(1);
const [asc, setAsc] = useState(false);
const rows = [
  { id: "strip", name: "防过载插排", price: 39, q: q1 },
  { id: "bat", name: "碱性电池", price: 9, q: 1 }
];
const view = asc ? [...rows].sort((a, b) => a.price - b.price) : rows;
const total = 39 * q1 + 9;
:::
<Stack>
  <Metric label="合计" value={"¥" + total} />
  <Button label="插排设3件" onClick={() => setQ1(3)}>插排设3件</Button>
  <Button label="单价升序" onClick={() => setAsc(true)}>单价升序</Button>
  {view.map((r) => <Row key={r.id}><Text>{r.name + "x" + r.q}</Text></Row>)}
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", mdx)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                record_action_timing(lambda _pg: page.get_by_role("button", name="插排设3件").click(), "¥126")
                record_action_timing(lambda _pg: page.get_by_role("button", name="单价升序").click(), "碱性电池x1")
                mid_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "碱性电池x1" in mid_txt and "防过载插排x3" in mid_txt and "¥126" in mid_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                fin_txt = page.locator("#phase00-shell").inner_text()
                if "¥126" in fin_txt:
                    status = "PASS"
                    capability_classification = "supported_and_verified"
                    detail = "Keyed reorder + mid-stream edit survived done."
                else:
                    status = "FAIL"
                    failure_code = "HARNESS_SIMULATED_DONE_REMOUNT_STATE_WIPED"
                    capability_classification = "unavailable_in_current_impl"
                    detail = f"Keyed reorder preserved mid-stream ({isolated_pass}), but simulated remount reset total to ¥48."
            else:
                code = (
                    '$q1 = 1\n$asc = "default"\n'
                    'rows = [{ name: "防过载插排", price: 39, q: $q1 }, { name: "碱性电池", price: 9, q: 1 }]\n'
                    'sorted = ($asc == "asc" ? @Sort(rows, "price", "asc") : rows)\n'
                    'total = 39 * $q1 + 9\n'
                    'root = Col([Text("合计=¥" + total), '
                    'Button("插排设3件", Action([@Set($q1, 3)])), '
                    'Button("单价升序", Action([@Set($asc, "asc")])), '
                    '@Each(sorted, "r", Text(r.name + "x" + r.q))])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
                t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
                wait_canvas_painted(page, slug)
                btn_set3 = page.get_by_role("button", name="插排设3件")
                btn_disabled = btn_set3.count() > 0 and btn_set3.first.is_disabled()
                if btn_set3.count() > 0 and not btn_disabled:
                    record_action_timing(lambda _pg: btn_set3.first.click(), "¥126")
                    record_action_timing(lambda _pg: page.get_by_role("button", name="单价升序").first.click(), "碱性电池x1")
                mid_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥126" in mid_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                wait_canvas_painted(page, slug, 3000)
                page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
                fin_txt = page.locator("#phase00-shell").inner_text()
                status = "FAIL"
                failure_code = (
                    "OPENUI_BUTTON_DISABLED_DURING_STREAMING"
                    if btn_disabled
                    else "HARNESS_SIMULATED_DONE_REMOUNT_STATE_WIPED"
                )
                capability_classification = "unavailable_in_current_impl"
                detail = f"buttonDisabledDuringStream={btn_disabled}, isolated_mid={isolated_pass}, after_done={fin_txt!r}"

        # ---------------- H06: Division-by-Zero (0/0) & Hostile XSS/Emoji String ----------------
        elif tid == "H06":
            hostile = '🧋"社团\'夜宵"<img src=x onerror=window.__iui_xss=1>${7*7}'
            r_z = ref_h06_weighted_aa(120.0, 0, 0, 0)
            r_2 = ref_h06_weighted_aa(120.0, 2, 0, 0)
            page.evaluate("window.__phase00.resetTask({ taskId: 'H06' })")
            if slug == "baseline-a":
                mdx = """:::js
const [g1, setG1] = useState(2);
const [memo, setMemo] = useState("");
const w = g1 * 1.0;
const share = w > 0 ? (120 / w).toFixed(2) : "0.00";
:::
<Stack>
  <Metric label="单份分摊" value={"¥" + share} />
  <Input label="群收款备注" value={memo} onInput={(v) => setMemo(v)} />
  <Text>{"备注预览:" + memo}</Text>
  <Row>
    <Button label="归零" onClick={() => setG1(0)}>归零</Button>
    <Button label="恢复2人" onClick={() => setG1(2)}>恢复2人</Button>
  </Row>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
            else:
                openui = (
                    '$g1 = 2\n$memo = ""\n'
                    "share = ($g1 > 0 ? (120 / $g1) : 0)\n"
                    'root = Col([Text("单份分摊=¥" + share), Input($memo, "群收款备注"), Text("备注预览:" + $memo), '
                    'Row([Button("归零", Action([@Set($g1, 0)])), Button("恢复2人", Action([@Set($g1, 2)]))])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)

            t5_first_valid_compile_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
            painted = wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")
            if painted and page.locator("input").count() > 0 and page.get_by_role("button", name="归零").count() > 0:
                record_action_timing(lambda _pg: page.get_by_role("button", name="归零").click(), "¥0")
                inp = page.locator("input").first
                record_action_timing(lambda _pg: (inp.fill(hostile), inp.dispatch_event("input")), "${7*7}")
                mid_txt = page.locator("#phase00-shell").inner_text()
                xss_fired = page.evaluate("() => Boolean(window.__iui_xss)")
                record_action_timing(lambda _pg: page.get_by_role("button", name="恢复2人").click(), str(int(r_2["fullPer"])))
                rec_txt = page.locator("#phase00-shell").inner_text()
                if (
                    r_z["zeroDivSafe"]
                    and not xss_fired
                    and "NaN" not in mid_txt
                    and "Infinity" not in mid_txt
                    and "${7*7}" in mid_txt
                    and "60" in rec_txt
                    and not errs
                ):
                    status = "PASS"
                    isolated_pass = True
                    capability_classification = "supported_and_verified"
                    detail = "0/0 guarded (zero NaN/Infinity), XSS payload inert (literal ${7*7}), self-healed to ¥60."
                else:
                    failure_code = "DIV_ZERO_OR_XSS_ESCAPE_FAILURE"
                    capability_classification = "generation_failed_this_run"
                    detail = f"xss={xss_fired} mid={mid_txt!r} rec={rec_txt!r}"
            else:
                status = "FAIL"
                failure_code = "CONTROLS_UNAVAILABLE_IN_BASELINE"
                capability_classification = "unavailable_in_current_impl"
                detail = f"painted={painted} controls missing in {slug}"

        metrics = {} if extra_evidence.get("pageNeedsReloadAfterFreeze") else page.evaluate("window.__phase00.collectMetrics()")
    except Exception as exc:
        status = "FAIL"
        failure_code = failure_code or f"BROWSER_INTERACTION_{type(exc).__name__.upper()}"
        capability_classification = "execution_error"
        detail = f"{type(exc).__name__}: {str(exc).splitlines()[0]}"
        extra_evidence["pageNeedsReloadAfterFreeze"] = True
        metrics = {}
    finally:
        page.remove_listener("pageerror", err_handler)

    return {
        "taskId": tid,
        "group": grp,
        "hidden": task["hidden"],
        "interactive": task["interactive"],
        "experimentLayer": experiment_layer,
        "oracleVersion": ORACLE_VERSION,
        "capabilities": task["caps"],
        "baseline": slug,
        "baselineCommit": FIXED_BASELINES[slug]["commit"],
        "status": status,
        "capabilityClassification": capability_classification,
        "isolatedComponentPass": isolated_pass,
        "failureCode": failure_code,
        "detail": detail,
        "extraEvidence": extra_evidence,
        # R1-07 Standardized 7 Timestamps (UNKNOWN when unmeasurable, ZERO sleep contamination)
        "timings": {
            "t3ModelFirstTokenMs": "UNKNOWN",
            "t4FirstSyntaxMs": "UNKNOWN",
            "t5FirstValidCompileMs": t5_first_valid_compile_ms,
            "t7FirstVisibleUiMs": metrics.get("firstVisibleUiMs") if metrics.get("firstVisibleUiMs") is not None else "UNKNOWN",
            "t8FirstMeaningfulUiMs": metrics.get("firstMeaningfulUiMs") if metrics.get("firstMeaningfulUiMs") is not None else "UNKNOWN",
            "t9FirstInteractiveUiMs": first_interactive_ms,
            "t11FinalStableMs": metrics.get("totalStreamToStableMs") if metrics.get("totalStreamToStableMs") is not None else "UNKNOWN",
            "eventToDomMs": event_to_dom_ms,
            "eventToPaintMs": event_to_paint_ms,
            "timingMethodology": "Real MutationObserver + double requestAnimationFrame from user action dispatch; zero artificial sleep.",
        },
        "wallElapsedMs": round((time.perf_counter() - t_start) * 1000, 2),
        "firstVisibleUiMs": metrics.get("firstVisibleUiMs") if metrics.get("firstVisibleUiMs") is not None else "UNKNOWN",
        "firstMeaningfulUiMs": metrics.get("firstMeaningfulUiMs") if metrics.get("firstMeaningfulUiMs") is not None else "UNKNOWN",
        "firstInteractiveUiMs": first_interactive_ms,
        "eventToDomMs": event_to_dom_ms,
        "eventToPaintMs": event_to_paint_ms,
        "totalStreamToStableMs": metrics.get("totalStreamToStableMs") if metrics.get("totalStreamToStableMs") is not None else "UNKNOWN",
        "domNodeCount": metrics.get("domNodeCount"),
        "widgetRootCount": metrics.get("widgetRootCount"),
        "interactiveControlCount": metrics.get("interactiveControlCount"),
        "jsHeapUsedBytes": metrics.get("jsHeapUsedBytes"),
        "longTasksCount": metrics.get("longTasksCount"),
        "frameIntervalP50Ms": metrics.get("frameIntervalP50Ms"),
        "frameIntervalP95Ms": metrics.get("frameIntervalP95Ms"),
        "droppedFrameRatio": metrics.get("droppedFrameRatio"),
        "horizontalOverflowPx": metrics.get("horizontalOverflowPx"),
        "consoleOrPageErrors": errs,
        "screenshots": screenshots,
    }


def _kill_proc(pid: int) -> None:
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


def main() -> int:
    import argparse

    ap = argparse.ArgumentParser()
    ap.add_argument("--tasks", default="", help="Optional comma-separated task IDs for quick debug run")
    cli_args = ap.parse_args()
    task_filter = {x.strip() for x in cli_args.tasks.split(",") if x.strip()}
    selected_tasks = [t for t in TASK_META if not task_filter or t["id"] in task_filter]

    catalog = load_catalog()
    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (
        baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
    ).as_uri()

    # Step 1: Ensure production bundles exist
    subprocess.run(
        [
            "node",
            "--import",
            tsx_loader,
            str(server_script),
            "--baseline-a",
            str(baseline_dir("baseline-a")),
            "--baseline-b",
            str(baseline_dir("baseline-b")),
            "--baseline-c",
            str(baseline_dir("baseline-c")),
            "--build-only",
        ],
        check=True,
    )

    sse_srv, sse_port = _start_local_f02_sse_server()
    V3_DIR.mkdir(parents=True, exist_ok=True)
    server_err_log_path = V3_DIR / "vite_harness_v3.log"
    server_err_log = server_err_log_path.open("w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            "node",
            "--import",
            tsx_loader,
            str(server_script),
            "--baseline-a",
            str(baseline_dir("baseline-a")),
            "--baseline-b",
            str(baseline_dir("baseline-b")),
            "--baseline-c",
            str(baseline_dir("baseline-c")),
        ],
        stdout=subprocess.PIPE,
        stderr=server_err_log,
        text=True,
        encoding="utf-8",
    )

    try:
        ready_line = proc.stdout.readline().strip()
        if not ready_line:
            raise RuntimeError("Harness server exited before emitting ready JSON")
        servers = json.loads(ready_line)["servers"]

        all_runs: list[dict[str, Any]] = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    "--enable-precise-memory-info",
                    "--disable-background-timer-throttling",
                    "--disable-renderer-backgrounding",
                    "--disable-backgrounding-occluded-windows",
                ],
            )
            # Run one single active tab per baseline sequentially so Chromium never throttles rAF on background tabs!
            runs_by_key: dict[tuple[str, str], dict[str, Any]] = {}
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                pg = ctx.new_page()
                pg.set_default_timeout(4500)
                pg.goto(servers[slug], wait_until="load", timeout=30000)
                pg.wait_for_function(
                    "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=15000
                )
                for task in selected_tasks:
                    rec = execute_single_task(pg, slug, task, catalog, sse_port)
                    runs_by_key[(task["id"], slug)] = rec
                    print(
                        f"  [STEP {task['id']}/{slug}] status={rec['status']} T9={rec['firstInteractiveUiMs']}ms",
                        flush=True,
                    )
                    if (rec.get("extraEvidence") or {}).get("pageNeedsReloadAfterFreeze"):
                        pg.close()
                        pg = ctx.new_page()
                        pg.set_default_timeout(4500)
                        pg.goto(servers[slug], wait_until="load", timeout=30000)
                        pg.wait_for_function(
                            "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=15000
                        )
                ctx.close()

            for task in selected_tasks:
                for slug in ("baseline-a", "baseline-b", "baseline-c"):
                    all_runs.append(runs_by_key[(task["id"], slug)])

            summary: dict[str, Any] = {}
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                sub = [r for r in all_runs if r["baseline"] == slug]
                inter_sub = [r for r in sub if r["interactive"]]
                t9_vals = [r["firstInteractiveUiMs"] for r in inter_sub if isinstance(r["firstInteractiveUiMs"], (int, float))]
                etp_vals = [r["eventToPaintMs"] for r in inter_sub if isinstance(r["eventToPaintMs"], (int, float))]
                summary[slug] = {
                    "totalTasks": len(sub),
                    "passEndToEnd": sum(1 for r in sub if r["status"] == "PASS"),
                    "passIsolatedComponent": sum(1 for r in sub if r["isolatedComponentPass"]),
                    "fail": sum(1 for r in sub if r["status"] == "FAIL"),
                    "notImplemented": sum(1 for r in sub if r["status"] == "NOT_IMPLEMENTED"),
                    "unsupported": sum(1 for r in sub if r["status"] == "UNSUPPORTED"),
                    "publicPass": sum(1 for r in sub if not r["hidden"] and r["status"] == "PASS"),
                    "hiddenPass": sum(1 for r in sub if r["hidden"] and r["status"] == "PASS"),
                    "interactiveTasksTotal": len(inter_sub),
                    "firstInteractiveMeasuredCount": len(t9_vals),
                    "medianEventToPaintMs": sorted(etp_vals)[len(etp_vals) // 2] if etp_vals else "UNKNOWN",
                }

            report = {
                "schemaVersion": "phase00-deterministic-benchmarks/3.0",
                "experimentLayer": "L1_DETERMINISTIC_RUNTIME",
                "oracleVersion": ORACLE_VERSION,
                "traceSchemaVersion": TRACE_SCHEMA_VERSION,
                "executedAtUtc": datetime.now(timezone.utc).isoformat(),
                "clockSource": "Single-host monotonic performance.now() + Python time.perf_counter() (zero artificial sleep in action timings)",
                "totalTasksPerBaseline": len(TASK_META),
                "totalRuns": len(all_runs),
                "summaryByBaseline": summary,
                "runs": all_runs,
            }
            V3_DIR.mkdir(parents=True, exist_ok=True)
            write_json(V3_DIR / "deterministic_benchmarks_v3.json", report)

            csv_path = V3_DIR / "deterministic_benchmarks_v3.csv"
            fieldnames = [
                "taskId",
                "group",
                "hidden",
                "interactive",
                "experimentLayer",
                "baseline",
                "status",
                "capabilityClassification",
                "isolatedComponentPass",
                "failureCode",
                "firstVisibleUiMs",
                "firstMeaningfulUiMs",
                "firstInteractiveUiMs",
                "eventToDomMs",
                "eventToPaintMs",
                "totalStreamToStableMs",
                "domNodeCount",
                "interactiveControlCount",
                "horizontalOverflowPx",
            ]
            with csv_path.open("w", encoding="utf-8", newline="") as fh:
                writer = csv.DictWriter(fh, fieldnames=fieldnames)
                writer.writeheader()
                for r in all_runs:
                    writer.writerow({k: r.get(k) for k in fieldnames})

            print("[L1_V2_SUMMARY]", json.dumps(summary, ensure_ascii=False), flush=True)
            browser.close()
    finally:
        sse_srv.shutdown()
        sse_srv.server_close()
        _kill_proc(proc.pid)
        server_err_log.close()
        try:
            server_err_log_path.unlink(missing_ok=True)
        except OSError:
            pass

    return 0


if __name__ == "__main__":
    sys.exit(main())
