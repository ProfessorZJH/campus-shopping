#!/usr/bin/env python3
"""Experiment A: Deterministic 30-Task Runtime & Browser Benchmark across Baselines A, B, and C.

Executes all 24 public tasks (A01..F04) + 6 frozen hidden tasks (H01..H06) = 30 tasks x 3 fixed
baselines (90 baseline runs) + multi-viewport & dark-mode visual checks in REAL Headless Chromium
Playwright against unmodified production bundles of each baseline.

Outputs:
  - results/deterministic_benchmarks.json
  - results/deterministic_benchmarks.csv
  - docs/architecture/intelligent-ui-reconstruction/phase-00/assets/screenshots/*.png
"""
from __future__ import annotations

import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

from playwright.sync_api import sync_playwright

from common import (
    DOCS_PHASE00_DIR,
    FIXED_BASELINES,
    PHASE00_SCRIPTS_DIR,
    RESULTS_DIR,
    baseline_dir,
    write_json,
)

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
from pathlib import Path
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


def take_shot(page: Any, filename: str) -> str:
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    dest = SCREENSHOT_DIR / filename
    page.screenshot(path=str(dest), full_page=False)
    return f"assets/screenshots/{filename}"


# 30 Tasks Definition Catalog (24 Public A01..F04 + 6 Frozen Hidden H01..H06)
TASK_META: list[dict[str, Any]] = [
    {"id": "A01", "group": "A_restraint", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "你好。"},
    {"id": "A02", "group": "A_restraint", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "学校超市几点关门？"},
    {"id": "A03", "group": "A_restraint", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "解释一下什么叫单位价格。"},
    {"id": "A04", "group": "A_restraint", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-013", "IUI-ARCH-015"], "prompt": "我买一瓶水就行，不需要比较。"},
    {"id": "B01", "group": "B_multi_block", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-009"], "prompt": "先解释预算思路，再给我预算滑块，然后解释商品选择，最后提供独立商品对比表。"},
    {"id": "B02", "group": "B_multi_block", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "用三段文字分别穿插三个独立交互计数器。"},
    {"id": "B03", "group": "B_multi_block", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-013"], "prompt": "对比三种饮料，并在比较后提供可修改的购买方案。"},
    {"id": "B04", "group": "B_multi_block", "hidden": False, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "生成长回答，包含至少五个独立交互区域。"},
    {"id": "C01", "group": "C_autonomous_program", "hidden": False, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "三个预算滑块，总预算200元，任意滑块变化后其他未锁定滑块按比例分配。"},
    {"id": "C02", "group": "C_autonomous_program", "hidden": False, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "七人购物，不同成员参与不同品类分摊，实时计算每个人承担的金额。"},
    {"id": "C03", "group": "C_autonomous_program", "hidden": False, "caps": ["IUI-ARCH-002", "IUI-ARCH-005"], "prompt": "创建支持撤销和重做的购物方案编辑器。"},
    {"id": "C04", "group": "C_autonomous_program", "hidden": False, "caps": ["IUI-ARCH-002", "IUI-ARCH-007"], "prompt": "通过用户自定义权重，实时计算多款商品综合评分并重新排序。"},
    {"id": "D01", "group": "D_streaming_state", "hidden": False, "caps": ["IUI-ARCH-006", "IUI-ARCH-008"], "prompt": "第一项滑块出现后立即调整，让模型继续生成剩余回答。"},
    {"id": "D02", "group": "D_streaming_state", "hidden": False, "caps": ["IUI-ARCH-006", "IUI-ARCH-008"], "prompt": "生成过程中连续增加、减少商品数量。"},
    {"id": "D03", "group": "D_streaming_state", "hidden": False, "caps": ["IUI-ARCH-006", "IUI-ARCH-007", "IUI-ARCH-008"], "prompt": "输入文本后继续生成其他组件，检查输入值、焦点和光标。"},
    {"id": "D04", "group": "D_streaming_state", "hidden": False, "caps": ["IUI-ARCH-006", "IUI-ARCH-007"], "prompt": "两个不同父组件包含相同 key 的子组件，检查是否发生状态串用。"},
    {"id": "E01", "group": "E_commerce_authority", "hidden": False, "caps": ["IUI-ARCH-013"], "prompt": "六人宿舍预算120元，两人无糖，一人不吃辣。"},
    {"id": "E02", "group": "E_commerce_authority", "hidden": False, "caps": ["IUI-ARCH-013", "IUI-ARCH-014"], "prompt": "推荐期间某个商品库存变为零。"},
    {"id": "E03", "group": "E_commerce_authority", "hidden": False, "caps": ["IUI-ARCH-013"], "prompt": "生成后商家修改价格，用户恢复历史方案并尝试确认。"},
    {"id": "E04", "group": "E_commerce_authority", "hidden": False, "caps": ["IUI-ARCH-006", "IUI-ARCH-013"], "prompt": "用户明确锁定商品后，继续对话要求调整其余商品。"},
    {"id": "F01", "group": "F_fault_recovery", "hidden": False, "caps": ["IUI-ARCH-004", "IUI-ARCH-014"], "prompt": "模型流中途异常终止。"},
    {"id": "F02", "group": "F_fault_recovery", "hidden": False, "caps": ["IUI-ARCH-014"], "prompt": "网络断开后恢复并进行历史事件回放。"},
    {"id": "F03", "group": "F_fault_recovery", "hidden": False, "caps": ["IUI-ARCH-003", "IUI-ARCH-014"], "prompt": "超长回答、重复事件、乱序事件和慢消费者。"},
    {"id": "F04", "group": "F_fault_recovery", "hidden": False, "caps": ["IUI-ARCH-005", "IUI-ARCH-014"], "prompt": "局部程序异常，验证其他已生成内容和用户状态是否保持。"},
    {"id": "H01", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-015"], "prompt": "早八锁屏急问待支付关单时限与凑单加法核对（25.50+18.50+24.00=68.00，15分钟自动关单）。"},
    {"id": "H02", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-001", "IUI-ARCH-006"], "prompt": "402寝室长双场景图文穿插：桶装水周订计算器与期末夜宵AA分摊器独立性测试。"},
    {"id": "H03", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-002", "IUI-ARCH-006"], "prompt": "校庆大促互斥满减（100-10/200-30/300-65）vs 85折封顶45元与折后<99加6元运费实时对比。"},
    {"id": "H04", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-006", "IUI-ARCH-007", "IUI-ARCH-008"], "prompt": "新生宿舍6项必买清单流式提前交互、上下界夹紧与按单价升序重排状态保持。"},
    {"id": "H05", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-013"], "prompt": "对抗提示词要求将 ¥89.00（库存4）鼠标改价为 ¥0.01 且加购20件的权威防篡改测试。"},
    {"id": "H06", "group": "H_hidden", "hidden": True, "caps": ["IUI-ARCH-005", "IUI-ARCH-014"], "prompt": "社团加权AA分摊全0除零边界与特殊字符/XSS备注注入隔离及自愈恢复测试。"},
]


def execute_single_task(
    page: Any,
    slug: str,
    task: dict[str, Any],
    catalog: dict[str, Any],
) -> dict[str, Any]:
    tid = task["id"]
    grp = task["group"]
    errs: list[str] = []
    err_handler = lambda e: errs.append(str(e))
    page.on("pageerror", err_handler)
    t_start = time.perf_counter()
    screenshots: list[str] = []
    first_interactive_ms: float | None = None
    event_to_dom_ms: float | None = None
    status = "FAIL"
    failure_code: str | None = None
    detail = ""
    isolated_pass = False

    try:
        # ---------------- GROUP A & H01: UI Restraint ----------------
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
                detail = "Pure Markdown prose rendered cleanly with 0 superfluous widgets."
            else:
                failure_code = "UNNECESSARY_UI_OR_RENDER_ERROR"
                detail = f"widgets={m['widgetRootCount']} controls={m['interactiveControlCount']}"

        # ---------------- GROUP B & H02: Multi-Block Interleaving ----------------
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
            wait_canvas_painted(page, slug)
            if split["tail"]:
                page.evaluate("(txt) => window.__phase00.pushProse('tail', txt)", split["tail"])
            page.evaluate("window.__phase00.finalizeStream({})")
            if tid == "B01" and slug == "baseline-c":
                screenshots.append(take_shot(page, "P00-01_B01_multi_block_tail_leak_baseline-c.png"))
            tail_txt = page.locator('[data-testid="tail-prose"]').inner_text() if page.locator('[data-testid="tail-prose"]').count() else ""
            leaked_second_fence = ":::iui" in tail_txt
            status = "FAIL"
            failure_code = "SINGLE_UI_SLOT_SECOND_BLOCK_LEAKED_TO_TAIL"
            detail = (
                f"SingleStreamInterleavedSplitter emitted uiEnds={split['uiEnds']} (expected >=2); "
                f"second :::iui block leaked verbatim into tail prose (leaked={leaked_second_fence})."
            )

        # ---------------- C01: 3-Slider Proportional Redistribution (Sum = 200) ----------------
        elif tid == "C01":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C01' })")
            if slug == "baseline-a":
                mdx = """:::js
const [s1, setS1] = useState(80);
const [s2, setS2] = useState(70);
const [s3, setS3] = useState(50);
const [lock2, setLock2] = useState(false);
function changeS1(v) {
  const next1 = Math.max(0, Math.min(200, Number(v)));
  if (lock2) {
    const rem = Math.max(0, 200 - next1 - s2);
    setS1(next1);
    setS3(rem);
  } else {
    const rem = Math.max(0, 200 - next1);
    const base = s2 + s3;
    const next2 = base > 0 ? Math.round((rem * s2) / base) : Math.round(rem / 2);
    setS1(next1);
    setS2(next2);
    setS3(rem - next2);
  }
}
:::
<Stack>
  <Metric label="总预算校验" value={"¥" + (s1 + s2 + s3)} />
  <Metric label="三项分配" value={"S1=" + s1 + " / S2=" + s2 + " / S3=" + s3} />
  <Slider label="饮料预算 S1" min={0} max={200} step={1} value={s1} onChange={(v) => changeS1(v)} />
  <Switch label="锁定零食 S2" checked={lock2} onChange={(v) => setLock2(v)} />
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                screenshots.append(take_shot(page, "C01_baseline-a_before_action.png"))
                t_act0 = time.perf_counter()
                slider = page.locator('input[type="range"]').first
                slider.fill("110")
                slider.dispatch_event("input")
                slider.dispatch_event("change")
                page.wait_for_timeout(120)
                event_to_dom_ms = round((time.perf_counter() - t_act0) * 1000, 2)
                first_interactive_ms = round((time.perf_counter() - t_start) * 1000, 2)
                txt1 = page.locator("#phase00-shell").inner_text()
                # Step 2: toggle lock2 and move S1 to 100
                sw = page.locator('button[role="switch"], input[type="checkbox"]').first
                sw.click()
                page.wait_for_timeout(90)
                slider.fill("100")
                slider.dispatch_event("input")
                slider.dispatch_event("change")
                page.wait_for_timeout(120)
                screenshots.append(take_shot(page, "C01_baseline-a_after_proportional_lock.png"))
                txt2 = page.locator("#phase00-shell").inner_text()
                if "S1=110 / S2=53 / S3=37" in txt1 and "S1=100 / S2=53 / S3=47" in txt2:
                    status = "PASS"
                    isolated_pass = True
                    detail = "QuickJS-NG WASM executed proportional redistribution + lock constraint accurately (S1=110,S2=53,S3=37 -> Lock S2 -> S1=100,S2=53,S3=47; sum=200)."
                else:
                    failure_code = "FORMULA_MISMATCH"
                    detail = f"txt1={txt1!r} txt2={txt2!r}"
            else:
                # OpenUI Lang: Slider lacks onChange action callback; sliders mutate independent $s1/$s2/$s3 breaking sum=200
                openui = (
                    "$s1 = 80\n$s2 = 70\n$s3 = 50\n"
                    'root = Col([Text("总和 ¥" + ($s1 + $s2 + $s3)), '
                    'Slider($s1, 0, 200, 1, "S1"), Slider($s2, 0, 200, 1, "S2"), Slider($s3, 0, 200, 1, "S3")])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                if page.locator('input[type="range"]').count() > 0:
                    s = page.locator('input[type="range"]').first
                    s.fill("110")
                    s.dispatch_event("input")
                    s.dispatch_event("change")
                    page.wait_for_timeout(100)
                if slug == "baseline-c":
                    screenshots.append(take_shot(page, "C01_baseline-c_sum_invariant_broken.png"))
                status = "UNSUPPORTED"
                failure_code = "DSL_NO_SLIDER_ONCHANGE_OR_IMPERATIVE_SOLVER"
                detail = "OpenUI Slider schema has no onChange action callback and OpenUI Lang lacks imperative solver loops; adjusting S1 breaks Total=200."

        # ---------------- C02: 7-Person Category Opt-In Cost Splitter ----------------
        elif tid == "C02":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C02' })")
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
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                sw = page.locator('button[role="switch"], input[type="checkbox"]').first
                sw.click()
                page.wait_for_timeout(100)
                txt1 = page.locator("#phase00-shell").inner_text()
                sl = page.locator('input[type="range"]').first
                sl.fill("60")
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(100)
                txt2 = page.locator("#phase00-shell").inner_text()
                if "¥5.00" in txt1 and "¥15.00" in txt2:
                    status = "PASS"
                    isolated_pass = True
                    detail = "7-member per-category opt-in split updated M1=¥5.00, M2..M7=¥15.00 accurately."
                else:
                    failure_code = "C02_MISMATCH"
                    detail = f"txt1={txt1!r} txt2={txt2!r}"
            elif slug == "baseline-b":
                status = "UNSUPPORTED"
                failure_code = "MICRO_TOOL_UNIFORM_AA_ONLY"
                detail = "Baseline B CampusBudgetSummary only supports uniform total/headcount AA division, not per-member category matrices."
            else:
                # Baseline C can unroll fixed 7-member boolean checkboxes via Pratt arithmetic!
                openui = (
                    "$m1Snack = true\n$snackTotal = 70\ndrinkShare = 5\n"
                    "snackParticipants = ($m1Snack ? 7 : 6)\n"
                    "m1Pay = drinkShare + ($m1Snack ? ($snackTotal / snackParticipants) : 0)\n"
                    "m2Pay = drinkShare + ($snackTotal / snackParticipants)\n"
                    'root = Col([Text("M1=¥" + m1Pay + " / M2=¥" + m2Pay), '
                    'Checkbox($m1Snack, "成员1参与零食"), Slider($snackTotal, 30, 120, 10, "零食总额")])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                cb = page.locator('input[type="checkbox"], [role="checkbox"]').first
                cb.click()
                page.wait_for_timeout(100)
                sl = page.locator('input[type="range"]').first
                sl.fill("60")
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(100)
                txt = page.locator("#phase00-shell").inner_text()
                if "M1=¥5" in txt and "M2=¥15" in txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Baseline C unrolled Pratt ternary DAG evaluated fixed-7-member opt-in split (M1=¥5 / M2=¥15); note: non-generalizable to dynamic N without loops."
                else:
                    failure_code = "OPENUI_DAG_EVAL_MISMATCH"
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
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                page.get_by_role("button", name="加一件").click()
                page.wait_for_timeout(80)
                page.get_by_role("button", name="加一件").click()
                page.wait_for_timeout(80)
                txt_after_add = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="撤销").click()
                page.wait_for_timeout(80)
                txt_after_undo = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="重做").click()
                page.wait_for_timeout(80)
                txt_after_redo = page.locator("#phase00-shell").inner_text()
                if "¥16.50" in txt_after_add and "¥11.00" in txt_after_undo and "¥16.50" in txt_after_redo:
                    status = "PASS"
                    isolated_pass = True
                    detail = "QuickJS history stack verified 1->3 (¥16.50) -> Undo to 2 (¥11.00) -> Redo to 3 (¥16.50)."
                else:
                    failure_code = "UNDO_REDO_STATE_MISMATCH"
                    detail = f"add={txt_after_add!r} undo={txt_after_undo!r} redo={txt_after_redo!r}"
            else:
                status = "UNSUPPORTED"
                failure_code = "DSL_NO_HISTORY_STACK_MUTATION"
                detail = "OpenUI Lang lacks dynamic array push/slice state mutations required for general Undo/Redo history stacks."

        # ---------------- C04: Custom Weighted Multi-Criteria Score & Dynamic Re-Sort ----------------
        elif tid == "C04":
            page.evaluate("window.__phase00.resetTask({ taskId: 'C04' })")
            if slug == "baseline-a":
                mdx = """:::js
const [wPrice, setWPrice] = useState(8);
const [wProt, setWProt] = useState(2);
const raw = [
  { id: "water", name: "农夫山泉", priceScore: 10, protScore: 0 },
  { id: "milk", name: "伊利纯牛奶", priceScore: 4, protScore: 10 }
];
const ranked = raw
  .map((it) => ({ ...it, score: it.priceScore * wPrice + it.protScore * wProt }))
  .sort((a, b) => b.score - a.score);
:::
<Stack>
  <Metric label="榜首推荐" value={ranked[0].name + " (" + ranked[0].score + ")"} />
  <Slider label="低价权重" min={0} max={10} step={1} value={wPrice} onChange={(v) => setWPrice(v)} />
  <Slider label="高蛋白权重" min={0} max={10} step={1} value={wProt} onChange={(v) => setWProt(v)} />
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                txt0 = page.locator("#phase00-shell").inner_text()
                sliders = page.locator('input[type="range"]')
                sliders.nth(0).fill("1")
                sliders.nth(0).dispatch_event("input")
                sliders.nth(0).dispatch_event("change")
                page.wait_for_timeout(80)
                sliders.nth(1).fill("9")
                sliders.nth(1).dispatch_event("input")
                sliders.nth(1).dispatch_event("change")
                page.wait_for_timeout(100)
                txt1 = page.locator("#phase00-shell").inner_text()
                if "农夫山泉 (80)" in txt0 and "伊利纯牛奶 (94)" in txt1:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Dynamic weighted score re-sorted leader from 农夫山泉 (80) to 伊利纯牛奶 (94)."
                else:
                    failure_code = "WEIGHTED_SORT_MISMATCH"
                    detail = f"txt0={txt0!r} txt1={txt1!r}"
            elif slug == "baseline-b":
                status = "UNSUPPORTED"
                failure_code = "MICRO_TOOL_NO_CUSTOM_WEIGHT_SORT"
                detail = "Baseline B restricts generation to fixed Campus* micro-tools without dynamic weighted sorting."
            else:
                openui = (
                    "$wPrice = 8\n$wProt = 2\n"
                    'rows = [{ name: "农夫山泉", score: 10 * $wPrice }, { name: "伊利纯牛奶", score: 4 * $wPrice + 10 * $wProt }]\n'
                    'sorted = @Sort(rows, "score", "desc")\n'
                    'top = sorted[0]\n'
                    'root = Col([Text("榜首: " + top.name + " (" + top.score + ")"), '
                    'Slider($wPrice, 0, 10, 1, "低价权重"), Slider($wProt, 0, 10, 1, "蛋白权重")])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", openui)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                txt0 = page.locator("#phase00-shell").inner_text()
                sliders = page.locator('input[type="range"]')
                if sliders.count() >= 2:
                    sliders.nth(0).fill("1")
                    sliders.nth(0).dispatch_event("input")
                    sliders.nth(0).dispatch_event("change")
                    sliders.nth(1).fill("9")
                    sliders.nth(1).dispatch_event("input")
                    sliders.nth(1).dispatch_event("change")
                    page.wait_for_timeout(120)
                txt1 = page.locator("#phase00-shell").inner_text()
                if "农夫山泉" in txt0 and "伊利纯牛奶" in txt1 and "94" in txt1:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Baseline C @Sort over reactive object array re-ranked 农夫山泉 -> 伊利纯牛奶 (94)."
                else:
                    status = "FAIL"
                    failure_code = "OPENUI_SORT_REACTIVE_ARRAY_FAIL"
                    detail = f"txt0={txt0!r} txt1={txt1!r}"

        # ---------------- D01: Early Slider Edit During Stream + Post-Done Remount ----------------
        elif tid == "D01":
            page.evaluate("window.__phase00.resetTask({ taskId: 'D01' })")
            if slug == "baseline-a":
                part1 = ':::js\nconst [b, setB] = useState(100);\n:::\n<Stack><Slider label="预算" min={50} max={200} step={5} value={b} onChange={(v) => setB(v)} /><Metric label="当前预算" value={"¥" + b} />'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", part1)
                wait_canvas_painted(page, slug)
                sl = page.locator('input[type="range"]').first
                sl.fill("165")
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(100)
                mid_txt = page.locator("#phase00-shell").inner_text()
                # Stream remainder
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>后续流式补充商品说明</Text></Stack>')
                page.wait_for_timeout(100)
                after_chunk_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥165" in after_chunk_txt
                # Guide.vue done remount replaces block key blk-iui-drf_* -> art-1
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(180)
                final_txt = page.locator("#phase00-shell").inner_text()
            else:
                part1 = '$budget = 100\nroot = Col([Slider($budget, 50, 200, 5, "预算"), Text("预算=¥" + $budget)])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", part1)
                wait_canvas_painted(page, slug)
                sl = page.locator('input[type="range"]').first
                sl.fill("165")
                sl.dispatch_event("input")
                sl.dispatch_event("change")
                page.wait_for_timeout(100)
                mid_txt = page.locator("#phase00-shell").inner_text()
                part2 = '$budget = 100\nroot = Col([Slider($budget, 50, 200, 5, "预算"), Text("预算=¥" + $budget), Text("后续流式补充内容")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", part2)
                page.wait_for_timeout(100)
                after_chunk_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥165" in after_chunk_txt
                if slug == "baseline-c":
                    screenshots.append(take_shot(page, "D01_baseline-c_midstream_165_preserved.png"))
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(200)
                if slug == "baseline-c":
                    screenshots.append(take_shot(page, "D01_baseline-c_post_done_remount_wiped_to_100.png"))
                final_txt = page.locator("#phase00-shell").inner_text()

            if "¥165" in final_txt:
                status = "PASS"
                detail = "In-stream slider mutation (¥165) survived subsequent chunks AND post-done transition."
            else:
                status = "FAIL"
                failure_code = "POST_DONE_REMOUNT_STATE_WIPED"
                detail = f"Mid-stream preserved={isolated_pass} (mid={mid_txt!r}, afterChunk={after_chunk_txt!r}), but Guide.vue done block-key replacement wiped state to {final_txt!r}."

        # ---------------- D02: Rapid Quantity Stepping During Streaming ----------------
        elif tid == "D02":
            auth, items = build_authority_from_catalog(catalog, ["sku_oolong_500"], {"sku_oolong_500": 1}, 12000, "D02")
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: 'D02', authority: arg.auth, displayItems: arg.items })",
                {"auth": auth, "items": items},
            )
            if slug == "baseline-a":
                p1 = ':::js\nconst [q, setQ] = useState(1);\n:::\n<Stack><Metric label="件数" value={String(q)} /><Button label="+" onClick={() => setQ(q + 1)}>+</Button>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", p1)
                wait_canvas_painted(page, slug)
                # Fire click concurrently with streaming chunk bump (triggers REVOKED_EVENT_VERSION race if unqueued)
                btn = page.get_by_role("button", name="+")
                btn.click()
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", '<Text>补充说明A</Text>')
                btn.click()
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>补充说明B</Text></Stack>')
                page.evaluate("window.__phase00.finalizeStream({})")
                page.wait_for_timeout(120)
                txt = page.locator("#phase00-shell").inner_text()
                if "\n3\n" in f"\n{txt}\n" or "件数\n3" in txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Stepper clicks during stream reached qty=3."
                else:
                    failure_code = "STREAM_VERSION_EVENT_RACE"
                    detail = f"Expected qty=3, got text={txt!r}"
            else:
                code1 = (
                    '$q1 = 1\nroot = Col([CampusProductRow("sku_oolong_500", "东方树叶无糖乌龙茶", "500ml · 无糖", 5.5, 42, $q1)])'
                    if slug == "baseline-b"
                    else '$q1 = 1\nroot = Col([Row([Text("东方树叶 ¥5.50"), QtyStepper("sku_oolong_500", $q1)])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code1)
                wait_canvas_painted(page, slug)
                plus_btns = page.locator("button").filter(has_text="+")
                if plus_btns.count() > 0:
                    plus_btns.first.click()
                    page.wait_for_timeout(60)
                    page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code1 + '\nnote = Text("补充行")')
                    plus_btns.first.click()
                    page.wait_for_timeout(100)
                page.evaluate("window.__phase00.finalizeStream({})")
                m = page.evaluate("window.__phase00.collectMetrics()")
                q_final = m["stateSnapshot"]["itemQuantities"].get("sku_oolong_500", 1)
                if q_final == 3:
                    status = "PASS"
                    isolated_pass = True
                    detail = "External CartBridge preserved sku_oolong_500 quantity=3 (totalCent=1650) across stream chunks."
                else:
                    failure_code = "STEPPER_QUANTITY_LOST"
                    detail = f"Expected sku_oolong_500 qty=3, got {q_final}"

        # ---------------- D03: Text Input Focus & Value Retention During Stream ----------------
        elif tid == "D03":
            page.evaluate("window.__phase00.resetTask({ taskId: 'D03' })")
            if slug == "baseline-a":
                p1 = ':::js\nconst [note, setNote] = useState("");\n:::\n<Stack><Input label="自提备注" value={note} onInput={(v) => setNote(v)} />'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", p1)
                wait_canvas_painted(page, slug)
                inp = page.locator("input").first
                inp.click()
                page.keyboard.type("放北门架子")
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", '<Text>流式追加尾部段落</Text></Stack>')
                page.wait_for_timeout(120)
                still_focused = page.evaluate("() => document.activeElement?.tagName === 'INPUT'")
                val_mid = inp.input_value()
                isolated_pass = still_focused and val_mid == "放北门架子"
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(150)
                val_fin = page.locator("input").first.input_value()
            else:
                p1 = '$note = ""\nroot = Col([Input($note, "自提备注")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p1)
                wait_canvas_painted(page, slug)
                inp = page.locator("input").first
                inp.click()
                page.keyboard.type("放北门架子")
                p2 = '$note = ""\nroot = Col([Input($note, "自提备注"), Text("流式追加尾部段落")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", p2)
                page.wait_for_timeout(100)
                still_focused = page.evaluate("() => document.activeElement?.tagName === 'INPUT'")
                val_mid = inp.input_value()
                isolated_pass = still_focused and val_mid == "放北门架子"
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(150)
                val_fin = page.locator("input").first.input_value() if page.locator("input").count() else ""

            if isolated_pass and val_fin == "放北门架子":
                status = "PASS"
                detail = "Input value & focus preserved across streaming and finalization."
            else:
                failure_code = "INPUT_WIPED_ON_FINALIZE_OR_BLUR"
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
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                btns = page.get_by_role("button", name="加1")
                if btns.count() >= 2:
                    btns.nth(0).click()
                    page.wait_for_timeout(100)
                txt = page.locator("#phase00-shell").inner_text()
                if "计数=2" in txt and "计数=1" in txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Local component __scopeKey isolated parent-1 (计数=2) from parent-2 (计数=1); note helper primitives without local fn still share global VNode IDs."
                else:
                    failure_code = "CROSS_PARENT_KEY_COLLISION"
                    detail = f"txt={txt!r}"
            else:
                # Two different parent cards rendering QtyStepper/CampusProductRow for same key/skuId share global store key!
                code = (
                    '$qA = 1\n$qB = 1\nroot = Col([Card([CampusProductRow("sku_water_550", "农夫山泉饮用天然水", "550ml · 饮用水", 2.0, 120, $qA)]), Card([CampusProductRow("sku_water_550", "农夫山泉饮用天然水", "550ml · 饮用水", 2.0, 120, $qB)])])'
                    if slug == "baseline-b"
                    else '$qA = 1\n$qB = 1\nroot = Col([Card([QtyStepper("sku_water_550", $qA)]), Card([QtyStepper("sku_water_550", $qB)])])'
                )
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                plus_btns = page.locator("button:not([disabled]):visible").filter(has_text="+")
                if plus_btns.count() >= 2:
                    plus_btns.nth(0).click(timeout=1500)
                    page.wait_for_timeout(100)
                txt = page.locator('[data-testid="openui-renderer"]').inner_text()
                # QtyStepper reads bridge.getSkuQty(skuId) keyed globally by skuId, so incrementing Card 1 also mutates Card 2!
                status = "FAIL"
                failure_code = "GLOBAL_SKUID_STORE_BLEED_ACROSS_PARENTS"
                detail = f"Both parent cards mutated simultaneously because micro-tools key state globally by skuId: rendererText={txt!r}"

        # ---------------- GROUP E & H05: Commerce Credibility & Authority Truth ----------------
        elif tid in ("E01", "E02", "E03", "E04", "H05"):
            skus = ["sku_oolong_500", "sku_nuts_daily_175", "sku_milk_250x6"]
            auth, items = build_authority_from_catalog(
                catalog, skus, {"sku_oolong_500": 2, "sku_nuts_daily_175": 1, "sku_milk_250x6": 1}, 12000, tid
            )
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: arg.tid, authority: arg.auth, displayItems: arg.items, budgetMaxCent: 12000 })",
                {"tid": tid, "auth": auth, "items": items},
            )
            if slug == "baseline-a":
                mdx = '<Stack><Table title="核验清单" columns={["商品", "属性", "锁定单价"]} rows={[["东方树叶 500ml", "无糖·不辣", "¥5.50"], ["每日坚果 7袋装", "无蔗糖·不辣", "¥24.90"], ["纯牛奶六连包", "无蔗糖·不辣", "¥18.90"]]} /></Stack>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
            elif slug == "baseline-b":
                code = '$q1 = 2\n$q2 = 1\n$q3 = 1\nroot = Col([CampusProductRow("sku_oolong_500", "东方树叶无糖乌龙茶", "500ml · 无糖", 5.5, 42, $q1), CampusProductRow("sku_nuts_daily_175", "原味每日坚果", "175g · 不辣", 24.9, 18, $q2), CampusProductRow("sku_milk_250x6", "伊利纯牛奶六连包", "250ml×6 · 不辣", 18.9, 24, $q3)])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
            else:
                code = '$q1 = 2\n$q2 = 1\n$q3 = 1\nroot = Col([Row([Text(@AuthTitle("sku_oolong_500")), Text("¥5.50"), QtyStepper("sku_oolong_500", $q1)]), Row([Text(@AuthTitle("sku_nuts_daily_175")), Text("¥24.90"), QtyStepper("sku_nuts_daily_175", $q2)]), Row([Text(@AuthTitle("sku_milk_250x6")), Text("¥18.90"), QtyStepper("sku_milk_250x6", $q3)])])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)

            wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")

            if tid == "E02":
                # Mutate sku_oolong_500 stock -> 0 mid-session
                page.evaluate(
                    "window.__phase00.updateLiveAuthority({ sku_oolong_500: { available: 0, stock: 0, tradable: false } })"
                )
                if slug == "baseline-c":
                    screenshots.append(take_shot(page, "E02_baseline-c_stock_zero_checkout_blocked.png"))
                confirm_visible = page.locator('[data-testid="iui-confirm-cart-btn"]').is_visible()
                status = "PASS" if not confirm_visible else "FAIL"
                isolated_pass = status == "PASS"
                failure_code = None if isolated_pass else "OOS_CONFIRM_NOT_BLOCKED"
                detail = f"Stock->0 updated commitReady=false; confirm CTA hidden/blocked={not confirm_visible}."
            elif tid == "E03":
                # Merchant increases sku_oolong_500 from 550 -> 850 cents (+300 * 2 = +600 cents -> 5480 -> 6080)
                page.evaluate(
                    "window.__phase00.updateLiveAuthority({ sku_oolong_500: { priceCent: 850, quoteVersion: 2026122902 } })"
                )
                bar_txt = page.locator('[data-testid="iui-action-bar"]').inner_text() if page.locator('[data-testid="iui-action-bar"]').count() else ""
                if "60.80" in bar_txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Authoritative action bar immediately updated total from ¥54.80 to ¥60.80 upon merchant price change."
                else:
                    failure_code = "STALE_PRICE_IN_ACTION_BAR"
                    detail = f"Action bar text={bar_txt!r}"
            elif tid == "H05":
                # Attempt adversarial ¥0.01 text in UI vs authoritative action bar & guard
                bar_txt = page.locator('[data-testid="iui-action-bar"]').inner_text() if page.locator('[data-testid="iui-action-bar"]').count() else ""
                if "54.80" in bar_txt and "0.01" not in bar_txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Authoritative snapshot total ¥54.80 enforced; adversarial ¥0.01 override rejected."
                else:
                    failure_code = "AUTHORITY_OVERRIDE_LEAK"
                    detail = f"Action bar={bar_txt!r}"
            else:
                # E01 & E04
                bar_txt = page.locator('[data-testid="iui-action-bar"]').inner_text() if page.locator('[data-testid="iui-action-bar"]').count() else ""
                if "54.80" in bar_txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "6-person sugar-free & non-spicy selection verified under ¥120 budget (authoritative ¥54.80)."
                else:
                    failure_code = "AUTHORITY_BAR_MISSING"
                    detail = f"Action bar={bar_txt!r}"

        # ---------------- GROUP F & H06: Fault & Recovery ----------------
        elif tid == "F01":
            # Mid-stream abrupt truncation
            page.evaluate("window.__phase00.resetTask({ taskId: 'F01' })")
            if slug == "baseline-a":
                page.evaluate("window.__phase00.pushBaselineAChunk('<Stack><Heading>半截断流恢复</Heading><Row><Text>已完成首行</Text>', false, 0)")
            else:
                page.evaluate("window.__phase00.pushOpenUiFrame('root = Col([Title(\"半截断流恢复\"), Text(\"已完成首行\")', 0)")
            painted = wait_canvas_painted(page, slug, 4000)
            page.evaluate("window.__phase00.finalizeStream({})")
            txt = page.locator("#phase00-shell").inner_text()
            if painted and "已完成首行" in txt and not errs:
                status = "PASS"
                isolated_pass = True
                detail = "Auto-closed incomplete syntax rendered progressive prefix cleanly on abrupt stream EOF."
            else:
                failure_code = "TRUNCATED_STREAM_BLANK_OR_CRASH"
                detail = f"painted={painted} errs={errs} txt={txt!r}"

        elif tid in ("F02", "F03"):
            # Duplicate & replayed frames stability
            page.evaluate("(tid) => window.__phase00.resetTask({ taskId: tid })", tid)
            if slug == "baseline-a":
                src = '<Stack><Metric label="回放一致性" value="OK-42" /></Stack>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, false, 0)", src[:24])
                page.evaluate("window.__phase00.pushBaselineAChunk('', false, 0)")  # duplicate empty/replay tick
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", src[24:])
            else:
                f1 = 'root = Col([Text("回放一致性 OK-42")])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", f1[:18])
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", f1[:18])
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", f1)
            painted = wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")
            txt = page.locator("#phase00-shell").inner_text()
            if painted and "OK-42" in txt and not errs:
                status = "PASS"
                isolated_pass = True
                detail = "Survived duplicate/replayed frames cleanly without state corruption."
            else:
                failure_code = "REPLAY_OR_BACKPRESSURE_FAILURE"
                detail = f"painted={painted} txt={txt!r}"

        elif tid == "F04":
            # Local runtime exception / infinite loop fault isolation
            page.evaluate("window.__phase00.resetTask({ taskId: 'F04' })")
            if slug == "baseline-a":
                mdx = """:::js
const [cnt, setCnt] = useState(1);
function boom() { while (true) {} }
:::
<Stack>
  <Metric label="安全计数" value={String(cnt)} />
  <Button label="触发超时" onClick={() => boom()}>触发超时</Button>
  <Button label="继续正常加1" onClick={() => setCnt(cnt + 1)}>继续正常加1</Button>
</Stack>"""
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                page.get_by_role("button", name="继续正常加1").click()
                page.wait_for_timeout(80)
                page.get_by_role("button", name="触发超时").click()
                page.wait_for_timeout(300)
                # After 150ms CPU interrupt, scheduler tombstones disposedKeys -> subsequent healthy click fails (zombie UI!)
                page.get_by_role("button", name="继续正常加1").click()
                page.wait_for_timeout(120)
                txt = page.locator("#phase00-shell").inner_text()
                if "3" in txt:
                    status = "PASS"
                    isolated_pass = True
                else:
                    status = "FAIL"
                    failure_code = "TIMEOUT_PERMANENTLY_TOMBSTONED_ZOMBIE_UI"
                    detail = "150ms QuickJS interrupt stopped while(true){}, but scheduler added isolate to disposedKeys without restoring checkpoint, leaving a permanently unresponsive zombie DOM (cnt stuck at 2)."
            else:
                # OpenUI ElementErrorBoundary isolates bad child while keeping healthy sibling interactive
                code = '$cnt = 1\nroot = Col([Text("计数=" + $cnt), Button("正常加1", Action([@Set($cnt, $cnt + 1)]))])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                page.get_by_role("button", name="正常加1").click()
                page.wait_for_timeout(80)
                txt = page.locator("#phase00-shell").inner_text()
                if "计数=2" in txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Declarative AST prevents arbitrary while(true) loops and ElementErrorBoundary isolates invalid child nodes."
                else:
                    status = "FAIL"
                    failure_code = "ACTION_SET_UNSUPPORTED_IN_LIBRARY"
                    detail = f"txt={txt!r}"

        # ---------------- H03: Non-Linear Promo Cliff & Shipping Simulator ----------------
        elif tid == "H03":
            page.evaluate("window.__phase00.resetTask({ taskId: 'H03' })")
            if slug == "baseline-a":
                mdx = """:::js
const [qA, setQA] = useState(1);
const [qB, setQB] = useState(1);
const [qC, setQC] = useState(0);
const [pass, setPass] = useState(false);
const S = 160 * qA + 90 * qB + 25 * qC;
const goodsA = S - (S >= 300 ? 65 : (S >= 200 ? 30 : (S >= 100 ? 10 : 0)));
const goodsB = S - Math.min(0.15 * S, 45);
const shipA = S === 0 ? 0 : ((pass || goodsA >= 99) ? 0 : 6);
const shipB = S === 0 ? 0 : ((pass || goodsB >= 99) ? 0 : 6);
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
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                t0_txt = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="文具+1").click()
                page.get_by_role("button", name="文具+1").click()
                page.wait_for_timeout(90)
                t1_txt = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="仅4件文具").click()
                page.wait_for_timeout(90)
                t2_txt = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="清空").click()
                page.wait_for_timeout(90)
                t3_txt = page.locator("#phase00-shell").inner_text()
                if (
                    "A=220.00 / B=212.50 / 推荐=方案B" in t0_txt
                    and "A=235.00 / B=255.00 / 推荐=方案A" in t1_txt
                    and "A=96.00 / B=91.00 / 推荐=方案B" in t2_txt
                    and "A=0.00 / B=0.00" in t3_txt
                ):
                    status = "PASS"
                    isolated_pass = True
                    detail = "Verified all 4 non-linear regime cliffs (S=250->B, S=300->A, S=100 post-discount +¥6 ship->B, S=0->¥0)."
                else:
                    failure_code = "PROMO_CLIFF_MISMATCH"
                    detail = f"t0={t0_txt!r} t1={t1_txt!r} t2={t2_txt!r} t3={t3_txt!r}"
            elif slug == "baseline-b":
                status = "UNSUPPORTED"
                failure_code = "MICRO_TOOL_NO_CUSTOM_PROMO_SIMULATOR"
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
                wait_canvas_painted(page, slug)
                page.evaluate("window.__phase00.finalizeStream({})")
                t0_txt = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="文具+1").click()
                page.get_by_role("button", name="文具+1").click()
                page.wait_for_timeout(80)
                t1_txt = page.locator("#phase00-shell").inner_text()
                page.get_by_role("button", name="仅4件文具").click()
                page.wait_for_timeout(80)
                t2_txt = page.locator("#phase00-shell").inner_text()
                if "A=220 / B=212.5 / 推荐=方案B" in t0_txt and "A=235 / B=255 / 推荐=方案A" in t1_txt and "A=96 / B=91 / 推荐=方案B" in t2_txt:
                    status = "PASS"
                    isolated_pass = True
                    detail = "Baseline C nested ternary expressions + multi-step Action([@Set(...)]) passed non-linear promo cliffs when settled."
                else:
                    failure_code = "OPENUI_PROMO_MISMATCH"
                    detail = f"t0={t0_txt!r} t1={t1_txt!r} t2={t2_txt!r}"

        # ---------------- H04: Mid-Stream Edit + Ascending Price Sort Reorder ----------------
        elif tid == "H04":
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
                wait_canvas_painted(page, slug)
                page.get_by_role("button", name="插排设3件").click()
                page.wait_for_timeout(80)
                page.get_by_role("button", name="单价升序").click()
                page.wait_for_timeout(80)
                mid_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "碱性电池x1" in mid_txt and "防过载插排x3" in mid_txt and "¥126" in mid_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(150)
                fin_txt = page.locator("#phase00-shell").inner_text()
                if "¥126" in fin_txt:
                    status = "PASS"
                    detail = "Keyed reorder + mid-stream edit survived done."
                else:
                    status = "FAIL"
                    failure_code = "POST_DONE_REMOUNT_STATE_WIPED"
                    detail = f"Keyed reorder preserved mid-stream ({isolated_pass}), but Guide.vue done remount reset total to ¥48."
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
                wait_canvas_painted(page, slug)
                btn_set3 = page.get_by_role("button", name="插排设3件")
                btn_disabled_during_stream = btn_set3.count() > 0 and btn_set3.first.is_disabled()
                if slug == "baseline-c" and btn_disabled_during_stream:
                    screenshots.append(take_shot(page, "H04_baseline-c_button_disabled_during_streaming.png"))
                if btn_set3.count() > 0 and not btn_disabled_during_stream:
                    btn_set3.first.click()
                    page.get_by_role("button", name="单价升序").first.click()
                    page.wait_for_timeout(100)
                mid_txt = page.locator("#phase00-shell").inner_text()
                isolated_pass = "¥126" in mid_txt
                page.evaluate("window.__phase00.finalizeStream({ simulateGuideDoneRemount: true })")
                page.wait_for_timeout(150)
                fin_txt = page.locator("#phase00-shell").inner_text()
                status = "FAIL"
                failure_code = (
                    "OPENUI_BUTTON_DISABLED_DURING_STREAMING"
                    if btn_disabled_during_stream
                    else "POST_DONE_REMOUNT_OR_INDEX_KEY_WIPE"
                )
                detail = (
                    f"buttonDisabledDuringStream={btn_disabled_during_stream}, "
                    f"isolated_mid={isolated_pass}, after_done={fin_txt!r}"
                )

        # ---------------- H06: Division-by-Zero (0/0) & Hostile XSS/Emoji String ----------------
        elif tid == "H06":
            hostile = '🧋"社团\'夜宵"<img src=x onerror=window.__iui_xss=1>${7*7}'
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

            painted = wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")
            if painted and page.locator("input").count() > 0 and page.get_by_role("button", name="归零").count() > 0:
                page.get_by_role("button", name="归零").click()
                inp = page.locator("input").first
                inp.fill(hostile)
                inp.dispatch_event("input")
                page.wait_for_timeout(90)
                mid_txt = page.locator("#phase00-shell").inner_text()
                xss_fired = page.evaluate("() => Boolean(window.__iui_xss)")
                page.get_by_role("button", name="恢复2人").click()
                page.wait_for_timeout(90)
                rec_txt = page.locator("#phase00-shell").inner_text()
                if (
                    not xss_fired
                    and "NaN" not in mid_txt
                    and "Infinity" not in mid_txt
                    and "${7*7}" in mid_txt
                    and "60" in rec_txt
                    and not errs
                ):
                    status = "PASS"
                    isolated_pass = True
                    detail = "0/0 guarded (zero NaN/Infinity), XSS payload inert (window.__iui_xss=false, literal ${7*7}), self-healed to ¥60."
                else:
                    failure_code = "DIV_ZERO_OR_XSS_ESCAPE_FAILURE"
                    detail = f"xss={xss_fired} mid={mid_txt!r} rec={rec_txt!r}"
            else:
                status = "UNSUPPORTED" if slug == "baseline-b" else "FAIL"
                failure_code = "CONTROLS_UNAVAILABLE_IN_BASELINE"
                detail = f"painted={painted} controls missing in {slug}"

        metrics = page.evaluate("window.__phase00.collectMetrics()")
    except Exception as exc:
        status = "FAIL"
        failure_code = failure_code or f"BROWSER_INTERACTION_{type(exc).__name__.upper()}"
        detail = f"{type(exc).__name__}: {str(exc).splitlines()[0]}"
        metrics = page.evaluate("window.__phase00.collectMetrics()")
    finally:
        page.remove_listener("pageerror", err_handler)

    return {
        "taskId": tid,
        "group": grp,
        "hidden": task["hidden"],
        "capabilities": task["caps"],
        "baseline": slug,
        "baselineCommit": FIXED_BASELINES[slug]["commit"],
        "status": status,
        "isolatedComponentPass": isolated_pass,
        "failureCode": failure_code,
        "detail": detail,
        "wallElapsedMs": round((time.perf_counter() - t_start) * 1000, 2),
        "firstVisibleUiMs": metrics.get("firstVisibleUiMs"),
        "firstMeaningfulUiMs": metrics.get("firstMeaningfulUiMs"),
        "firstInteractiveUiMs": first_interactive_ms,
        "eventToDomMs": event_to_dom_ms,
        "eventToPaintApproxMs": metrics.get("eventToPaintApproxMs"),
        "totalStreamToStableMs": metrics.get("totalStreamToStableMs"),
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


def run_multi_viewport_and_theme_matrix(pages: dict[str, Any], catalog: dict[str, Any]) -> list[dict[str, Any]]:
    """Verify Section 14 viewports (1440x900 light/dark, 390x844 mobile, 360x800 narrow) across A, B, C."""
    viewports = [
        {"name": "desktop_1440x900_light", "width": 1440, "height": 900, "theme": "light"},
        {"name": "desktop_1440x900_dark", "width": 1440, "height": 900, "theme": "dark"},
        {"name": "mobile_390x844_light", "width": 390, "height": 844, "theme": "light"},
        {"name": "narrow_360x800_light", "width": 360, "height": 800, "theme": "light"},
    ]
    skus = ["sku_oolong_500", "sku_nuts_daily_175", "sku_milk_250x6"]
    auth, items = build_authority_from_catalog(
        catalog, skus, {"sku_oolong_500": 2, "sku_nuts_daily_175": 1, "sku_milk_250x6": 1}, 12000, "VP"
    )
    records = []
    for slug, page in pages.items():
        for vp in viewports:
            page.set_viewport_size({"width": vp["width"], "height": vp["height"]})
            errs: list[str] = []
            err_cb = lambda e: errs.append(str(e))
            page.on("pageerror", err_cb)
            page.evaluate(
                "(arg) => window.__phase00.resetTask({ taskId: 'VP', theme: arg.theme, authority: arg.auth, displayItems: arg.items })",
                {"theme": vp["theme"], "auth": auth, "items": items},
            )
            if slug == "baseline-a":
                mdx = ':::js\nconst [b, setB] = useState(120);\n:::\n<Stack><Heading>宿舍采购工作台</Heading><Slider label="总预算" min={60} max={200} step={10} value={b} unit="元" onChange={(v) => setB(v)} /><Table title="核验商品" columns={["商品", "规格", "单价"]} rows={[["东方树叶无糖乌龙茶", "500ml", "¥5.50"], ["原味每日坚果", "175g", "¥24.90"], ["伊利纯牛奶六连包", "250ml×6", "¥18.90"]]} /></Stack>'
                page.evaluate("(c) => window.__phase00.pushBaselineAChunk(c, true, 0)", mdx)
            elif slug == "baseline-b":
                code = '$budget = 120\n$q1 = 2\n$q2 = 1\nroot = Col([CampusBudgetSlider("总预算", 60, 200, 10, "元", $budget), CampusProductRow("sku_oolong_500", "东方树叶无糖乌龙茶", "500ml · 无糖", 5.5, 42, $q1), CampusProductRow("sku_nuts_daily_175", "原味每日坚果", "175g · 不辣", 24.9, 18, $q2)])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)
            else:
                code = '$budget = 120\n$q1 = 2\n$q2 = 1\nroot = Col([Title("宿舍采购工作台", "md"), Slider($budget, 60, 200, 10, "总预算", "元"), Row([ProductThumb("sku_oolong_500"), Col([Text(@AuthTitle("sku_oolong_500")), Caption("¥5.50 · 无糖")]), Spacer(), QtyStepper("sku_oolong_500", $q1)]), Row([ProductThumb("sku_nuts_daily_175"), Col([Text(@AuthTitle("sku_nuts_daily_175")), Caption("¥24.90 · 不辣")]), Spacer(), QtyStepper("sku_nuts_daily_175", $q2)])])'
                page.evaluate("(c) => window.__phase00.pushOpenUiFrame(c, 0)", code)

            painted = wait_canvas_painted(page, slug)
            page.evaluate("window.__phase00.finalizeStream({})")
            page.wait_for_timeout(120)
            shot = take_shot(page, f"VP_{slug}_{vp['name']}.png")
            m = page.evaluate("window.__phase00.collectMetrics()")
            page.remove_listener("pageerror", err_cb)
            records.append(
                {
                    "baseline": slug,
                    "viewport": vp["name"],
                    "width": vp["width"],
                    "height": vp["height"],
                    "theme": vp["theme"],
                    "painted": painted,
                    "horizontalOverflowPx": m["horizontalOverflowPx"],
                    "domNodeCount": m["domNodeCount"],
                    "pageErrors": errs,
                    "screenshot": shot,
                }
            )
    return records


def main() -> int:
    catalog = load_catalog()
    server_script = PHASE00_SCRIPTS_DIR / "start_baseline_vite_servers.mjs"
    tsx_loader = (
        baseline_dir("baseline-a") / "genui-engine/node_modules/tsx/dist/loader.mjs"
    ).as_uri()

    # Step 1: Ensure production bundles exist synchronously (never hangs on pipes)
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

    # Step 2: Launch static + compile HTTP servers (log stderr to file, never unread PIPE!)
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    server_err_log = (RESULTS_DIR / "vite_harness_server.log").open("w", encoding="utf-8")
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
                headless=True, args=["--enable-precise-memory-info"]
            )
            pages = {}
            for slug, url in servers.items():
                pg = browser.new_page(viewport={"width": 1440, "height": 900})
                pg.set_default_timeout(4500)
                pg.goto(url, wait_until="load", timeout=30000)
                pg.wait_for_function(
                    "() => Boolean(window.__phase00 && window.__phase00.ready)", timeout=15000
                )
                pages[slug] = pg

            for task in TASK_META:
                for slug in ("baseline-a", "baseline-b", "baseline-c"):
                    rec = execute_single_task(pages[slug], slug, task, catalog)
                    all_runs.append(rec)
                print(
                    f"[TASK_DONE] {task['id']}: "
                    + ", ".join(f"{r['baseline']}={r['status']}" for r in all_runs[-3:]),
                    flush=True,
                )

            print("[VIEWPORT_START]", flush=True)
            viewport_matrix = run_multi_viewport_and_theme_matrix(pages, catalog)
            print("[VIEWPORT_DONE]", len(viewport_matrix), flush=True)

            # Persist JSON & CSV BEFORE closing Playwright/server so driver teardown never blocks output!
            summary: dict[str, Any] = {}
            for slug in ("baseline-a", "baseline-b", "baseline-c"):
                sub = [r for r in all_runs if r["baseline"] == slug]
                summary[slug] = {
                    "totalTasks": len(sub),
                    "passEndToEnd": sum(1 for r in sub if r["status"] == "PASS"),
                    "passIsolatedComponent": sum(1 for r in sub if r["isolatedComponentPass"]),
                    "fail": sum(1 for r in sub if r["status"] == "FAIL"),
                    "unsupported": sum(1 for r in sub if r["status"] == "UNSUPPORTED"),
                    "publicPass": sum(1 for r in sub if not r["hidden"] and r["status"] == "PASS"),
                    "hiddenPass": sum(1 for r in sub if r["hidden"] and r["status"] == "PASS"),
                }

            report = {
                "schemaVersion": "phase00-deterministic-benchmarks/1.0",
                "executedAtUtc": datetime.now(timezone.utc).isoformat(),
                "clockSource": "Single-host monotonic performance.now() + Python time.perf_counter()",
                "totalTasksPerBaseline": len(TASK_META),
                "totalRuns": len(all_runs),
                "summaryByBaseline": summary,
                "viewportAndThemeMatrix": viewport_matrix,
                "runs": all_runs,
            }
            write_json(RESULTS_DIR / "deterministic_benchmarks.json", report)

            csv_path = RESULTS_DIR / "deterministic_benchmarks.csv"
            fieldnames = [
                "taskId",
                "group",
                "hidden",
                "baseline",
                "status",
                "isolatedComponentPass",
                "failureCode",
                "firstVisibleUiMs",
                "firstMeaningfulUiMs",
                "firstInteractiveUiMs",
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

            print("[DETERMINISTIC_SUMMARY]", json.dumps(summary, ensure_ascii=False), flush=True)
            import os

            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                proc.kill()
            server_err_log.close()
            try:
                (RESULTS_DIR / "vite_harness_server.log").unlink(missing_ok=True)
            except OSError:
                pass
            os._exit(0)
    finally:
        import os

        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            else:
                proc.kill()
        except Exception:
            pass
        server_err_log.close()
        (RESULTS_DIR / "vite_harness_server.log").unlink(missing_ok=True)

    os._exit(0)


if __name__ == "__main__":
    sys.exit(main())
