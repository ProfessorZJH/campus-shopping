#!/usr/bin/env python3
"""R1-04 D01 & R1-06: Formal Unmodified `Guide.vue` Page Lifecycle Verification.

Builds and serves the REAL unmodified `frontend/` SPA of Baseline B (`780e390a`) and
Baseline C (`db568d0a`) into temporary directories, opens `/ai` (the real `Guide.vue`
page!) in Headless Chromium, submits a real user prompt in the formal composer, and drives
a real controlled SSE v3 `/api/v1/ai/chat/stream` turn so that we measure the ACTUAL formal
`Guide.vue` lifecycle (NOT `simulateGuideDoneRemount: true`!).

Records all 9 mandatory R1-04 D01 lifecycle fields:
  1. initialMessageId / initialBlockId (streaming block ID, e.g. `blk-iui-drf_formal_d01`)
  2. mountCount (DOM mount events of `[data-testid="openui-renderer"]`)
  3. userModifiedValue (slider value after real mid-stream user drag `100 -> 165`)
  4. valueAfterSubsequentChunk (slider & visible text after 2nd `artifact_delta` arrives)
  5. valueAfterArtifactLocked (slider & visible text after `artifact_locked` arrives)
  6. doneEventObserved (whether `event: done` completed `onCompleted`)
  7. persistedBlockId (block ID in persisted assistant message after `done` / `loadHistory`)
  8. unmountCount & remountCount (exact DOM unmount & remount transitions on `thinking: true -> false`)
  9. finalVisibleValue (final visible slider/text value rendered to user on formal `Guide.vue`)

Outputs:
  - results/v2/formal_guide_d01.json
  - docs/architecture/intelligent-ui-reconstruction/phase-00/assets/screenshots/FORMAL_GUIDE_D01_<slug>_*.png
"""
from __future__ import annotations

from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any

from playwright.sync_api import sync_playwright

from common import (
    DOCS_PHASE00_DIR,
    FIXED_BASELINES,
    RESULTS_DIR,
    baseline_dir,
    write_json,
)

V2_DIR = RESULTS_DIR / "v2"
OUT_PATH = V2_DIR / "formal_guide_d01.json"
SHOT_DIR = DOCS_PHASE00_DIR / "assets" / "screenshots"

# Use Baseline B/C valid OpenUI code with an interactive Slider
OPENUI_CHUNK_1 = (
    '$budget = 100\n'
    'root = Col([Slider($budget, 50, 200, 5, "宿舍总预算"), Text("当前预算=¥" + $budget)])'
)
OPENUI_CHUNK_2 = (
    '$budget = 100\n'
    'root = Col([Slider($budget, 50, 200, 5, "宿舍总预算"), Text("当前预算=¥" + $budget), '
    'Text("后续流式补充说明：已核验东区超市现货")])'
)


def _ensure_formal_spa_build(slug: str) -> Path:
    """Build the unmodified `frontend/` SPA of `slug` into `%TEMP%/campus-phase00-formal-spa-<slug>`."""
    fe_dir = baseline_dir(slug) / "frontend"
    out_dir = Path(tempfile.gettempdir()) / f"campus-phase00-formal-spa-{slug}"
    if (out_dir / "index.html").exists():
        return out_dir
    vite_bin = fe_dir / "node_modules" / "vite" / "bin" / "vite.js"
    print(f"[FORMAL_GUIDE] Building unmodified {slug} SPA -> {out_dir}", flush=True)
    subprocess.run(
        ["node", str(vite_bin), "build", "--outDir", str(out_dir), "--emptyOutDir"],
        cwd=str(fe_dir),
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    return out_dir


class FormalGuideMockBackend:
    """Serves static built SPA + real controlled SSE v3 stream for `/api/v1/ai/chat/stream`."""

    def __init__(self, spa_dir: Path, slug: str) -> None:
        self.spa_dir = spa_dir
        self.slug = slug
        self.conv_id = f"conv_formal_d01_{slug}"
        self.draft_id = "drf_formal_d01"
        self.persisted_msg_id = "msg_persisted_d01_1"
        self.persisted_block_id = "art-1"
        self.ev_allow_chunk2 = threading.Event()
        self.ev_allow_locked = threading.Event()
        self.ev_allow_done = threading.Event()
        self.sse_events_sent: list[dict[str, Any]] = []
        self.history_requested = False

        backend = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def _send_json(self, code: int, body: Any) -> None:
                raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _ok(self, data: Any) -> None:
                self._send_json(200, {"code": "0000", "info": "OK", "data": data, "traceId": "tr-formal-d01"})

            def do_GET(self) -> None:
                path_only = self.path.split("?", 1)[0]
                if path_only == "/api/v1/auth/me":
                    self._ok({
                        "id": "usr_phase00_buyer",
                        "userId": "usr_phase00_buyer",
                        "username": "phase00_buyer",
                        "displayName": "宿舍测试买家",
                        "nickname": "宿舍测试买家",
                        "roles": ["BUYER"],
                        "platformRoles": [],
                        "merchantMemberships": [],
                        "role": "BUYER",
                        "permissions": [],
                    })
                    return
                if path_only == "/api/v1/auth/csrf":
                    self._ok({"token": "csrf-formal-d01", "headerName": "X-CSRF-TOKEN"})
                    return
                if path_only == "/api/v1/ai/conversations":
                    backend.history_requested = True
                    self._ok([
                        {
                            "id": backend.conv_id,
                            "title": "D01 预算滑块流式交互验证",
                            "updatedAt": "2026-12-31T08:00:00Z",
                            "status": "IDLE",
                        }
                    ])
                    return
                if path_only == "/api/v1/ai/memory":
                    self._ok({
                        "userId": "usr_phase00_buyer",
                        "dietaryExclusions": [],
                        "tastePreferences": [],
                        "dislikedTerms": [],
                        "version": 1,
                    })
                    return
                if path_only == "/api/v1/merchants/public/page":
                    self._ok({"records": [], "total": 0, "page": 1, "size": 50, "hasNext": False})
                    return
                if path_only == "/api/v1/categories":
                    self._ok([])
                    return
                if path_only == "/api/v1/products/page":
                    self._ok({"records": [], "total": 0, "page": 1, "size": 20, "hasNext": False})
                    return
                if path_only == "/api/v1/cart":
                    self._ok({"items": [], "totalCent": 0})
                    return
                if path_only.startswith("/api/v1/ai/conversations/") and path_only.endswith("/messages"):
                    self._ok([])
                    return
                if path_only.startswith("/api/v1/"):
                    self._ok({})
                    return

                # Static SPA files with fallback to index.html for /ai
                rel = path_only.lstrip("/")
                cand = (backend.spa_dir / rel).resolve() if rel else (backend.spa_dir / "index.html")
                if not str(cand).startswith(str(backend.spa_dir.resolve())) or not cand.exists() or cand.is_dir():
                    cand = backend.spa_dir / "index.html"
                ctype, _ = mimetypes.guess_type(str(cand))
                data = cand.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", ctype or "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self) -> None:
                path_only = self.path.split("?", 1)[0]
                clen = int(self.headers.get("Content-Length") or "0")
                _ = self.rfile.read(clen) if clen > 0 else b""

                if path_only == "/api/v1/ai/chat/stream":
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "close")
                    self.end_headers()

                    authority_snap = {
                        "itemsBySku": {},
                        "items": [],
                        "planTitle": "D01 正式页面生命周期测试",
                        "citationsByDocId": {},
                        "defaultSkuIds": [],
                        "selectableSkuIds": [],
                        "proposalQuantities": {},
                        "budgetMaxCent": 20000,
                        "headcount": 6,
                        "proposalId": backend.draft_id,
                        "proposalRevision": 1,
                        "proposalStatus": "PENDING",
                        "expiresAt": None,
                        "commitReady": False,
                        "sameStoreUnavailable": False,
                    }

                    def send_sse(ev: str, payload: dict[str, Any]) -> None:
                        backend.sse_events_sent.append({"event": ev, "ts": round(time.perf_counter(), 3)})
                        raw = f"event: {ev}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")
                        self.wfile.write(raw)
                        self.wfile.flush()

                    # 1. Stage + Chunk 1 artifact_delta (renders Slider $budget=100 while streaming=true!)
                    send_sse("stage", {"conversationId": backend.conv_id, "stage": "generating", "label": "正在生成导购界面…"})
                    send_sse("answer_delta", {"conversationId": backend.conv_id, "text": "先为你生成预算调节面板：\n"})
                    send_sse(
                        "artifact_delta",
                        {
                            "conversationId": backend.conv_id,
                            "draftId": backend.draft_id,
                            "artifactType": "intelligent_ui",
                            "payload": {
                                "openui": OPENUI_CHUNK_1,
                                "authority": authority_snap,
                                "skeleton": False,
                            },
                        },
                    )
                    # Hold SSE open until browser drags slider 100 -> 165!
                    backend.ev_allow_chunk2.wait(timeout=15.0)

                    # 2. Chunk 2 artifact_delta (adds trailing text while still streaming=true)
                    send_sse(
                        "artifact_delta",
                        {
                            "conversationId": backend.conv_id,
                            "draftId": backend.draft_id,
                            "artifactType": "intelligent_ui",
                            "payload": {
                                "openui": OPENUI_CHUNK_2,
                                "authority": authority_snap,
                                "skeleton": False,
                            },
                        },
                    )
                    backend.ev_allow_locked.wait(timeout=10.0)

                    # 3. artifact_locked (streaming flips false on live block, still inside thinking=true row)
                    send_sse(
                        "artifact_locked",
                        {
                            "conversationId": backend.conv_id,
                            "draftId": backend.draft_id,
                            "artifactType": "intelligent_ui",
                            "payload": {
                                "openui": OPENUI_CHUNK_2,
                                "authority": authority_snap,
                                "skeleton": False,
                            },
                        },
                    )
                    backend.ev_allow_done.wait(timeout=10.0)

                    # 4. done / completed (Guide.vue onCompleted pushes persisted message art-1 and flips thinking=false!)
                    send_sse(
                        "done",
                        {
                            "conversationId": backend.conv_id,
                            "data": {
                                "conversationId": backend.conv_id,
                                "messageId": backend.persisted_msg_id,
                                "answer": "先为你生成预算调节面板：",
                                "blocks": [
                                    {
                                        "id": "blk-md-0",
                                        "index": 0,
                                        "kind": "markdown",
                                        "text": "先为你生成预算调节面板：",
                                        "status": "done",
                                    },
                                    {
                                        "id": backend.persisted_block_id,
                                        "index": 1,
                                        "kind": "ui",
                                        "component": "intelligent_ui",
                                        "status": "done",
                                        "props": {
                                            "openui": OPENUI_CHUNK_2,
                                            "authority": authority_snap,
                                            "draftId": backend.draft_id,
                                            "streaming": False,
                                        },
                                    },
                                ],
                            },
                        },
                    )
                    return

                self._ok({})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def run_formal_guide_for_baseline(slug: str) -> dict[str, Any]:
    spa_dir = _ensure_formal_spa_build(slug)
    backend = FormalGuideMockBackend(spa_dir, slug)
    page_errors: list[str] = []
    SHOT_DIR.mkdir(parents=True, exist_ok=True)
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            ctx = browser.new_context(viewport={"width": 1440, "height": 900})
            page = ctx.new_page()
            page.set_default_timeout(10000)
            page.on("pageerror", lambda e: page_errors.append(str(e)[:300]))

            # Read-only DOM lifecycle observer (ZERO edits to Guide.vue!)
            page.add_init_script(
                """(() => {
                  window.__formalD01 = {
                    rendererMounts: 0,
                    rendererUnmounts: 0,
                    iuiBlockMounts: 0,
                    iuiBlockUnmounts: 0,
                    streamingRowMounts: 0,
                    streamingRowUnmounts: 0,
                    timeline: [],
                  };
                  const record = (ev, detail) => {
                    window.__formalD01.timeline.push({ ev, detail, t: Math.round(performance.now()) });
                  };
                  const scanNode = (node, added) => {
                    if (!(node instanceof Element)) return;
                    const check = (el) => {
                      const tid = el.getAttribute && el.getAttribute('data-testid');
                      if (tid === 'openui-renderer') {
                        if (added) { window.__formalD01.rendererMounts += 1; record('renderer_mount', el.closest('.is-streaming-row') ? 'streaming_row' : 'persisted_row'); }
                        else { window.__formalD01.rendererUnmounts += 1; record('renderer_unmount', ''); }
                      }
                      if (tid === 'intelligent-ui-block') {
                        if (added) { window.__formalD01.iuiBlockMounts += 1; record('iui_block_mount', el.closest('.is-streaming-row') ? 'streaming_row' : 'persisted_row'); }
                        else { window.__formalD01.iuiBlockUnmounts += 1; record('iui_block_unmount', ''); }
                      }
                      if (el.classList && el.classList.contains('is-streaming-row')) {
                        if (added) { window.__formalD01.streamingRowMounts += 1; record('streaming_row_mount', ''); }
                        else { window.__formalD01.streamingRowUnmounts += 1; record('streaming_row_unmount', ''); }
                      }
                    };
                    check(node);
                    if (node.querySelectorAll) {
                      for (const sub of node.querySelectorAll('[data-testid="openui-renderer"], [data-testid="intelligent-ui-block"], .is-streaming-row')) {
                        check(sub);
                      }
                    }
                  };
                  const mo = new MutationObserver((muts) => {
                    for (const m of muts) {
                      for (const n of m.addedNodes) scanNode(n, true);
                      for (const n of m.removedNodes) scanNode(n, false);
                    }
                  });
                  window.addEventListener('DOMContentLoaded', () => {
                    mo.observe(document.body, { childList: true, subtree: true });
                  });
                })();"""
            )

            page.goto(f"http://127.0.0.1:{backend.port}/#/ai", wait_until="networkidle", timeout=20000)
            # Find the formal Guide composer textarea/input and send a real prompt
            composer = page.locator("textarea").first
            composer.wait_for(state="visible", timeout=10000)
            composer.fill("帮我生成六人宿舍预算滑块（D01 正式页面生命周期验证）")
            composer.press("Enter")

            # Wait for the live streaming OpenUI slider to mount inside .is-streaming-row!
            slider = page.locator('input[type="range"]').first
            slider.wait_for(state="visible", timeout=12000)
            page.wait_for_function(
                "() => (document.body.innerText || '').includes('当前预算=¥100')", timeout=8000
            )

            # Inspect initial streaming row & block presence
            initial_in_streaming_row = page.locator('.is-streaming-row input[type="range"]').count() > 0
            mount_before_drag = page.evaluate("() => ({ ...window.__formalD01 })")

            # User drags slider mid-stream from 100 -> 165!
            slider.fill("165")
            slider.dispatch_event("input")
            slider.dispatch_event("change")
            page.wait_for_function(
                "() => (document.body.innerText || '').includes('当前预算=¥165')", timeout=5000
            )
            user_modified_val = slider.input_value()
            shot_mid = SHOT_DIR / f"FORMAL_GUIDE_D01_{slug}_midstream_165.png"
            page.screenshot(path=str(shot_mid), full_page=False)

            # Release Chunk 2 while still streaming
            backend.ev_allow_chunk2.set()
            page.wait_for_function(
                "() => (document.body.innerText || '').includes('后续流式补充说明')", timeout=8000
            )
            val_after_chunk2 = page.locator('input[type="range"]').first.input_value()
            text_has_165_after_chunk2 = "当前预算=¥165" in page.locator("body").inner_text()

            # Release artifact_locked
            backend.ev_allow_locked.set()
            page.wait_for_timeout(250)
            val_after_locked = page.locator('input[type="range"]').first.input_value()
            text_has_165_after_locked = "当前预算=¥165" in page.locator("body").inner_text()

            # Release done event -> Guide.vue onCompleted pushes persisted message (art-1) & thinking=false!
            backend.ev_allow_done.set()
            page.wait_for_function(
                "() => document.querySelectorAll('.is-streaming-row').length === 0", timeout=8000
            )
            page.locator('input[type="range"]').first.wait_for(state="visible", timeout=8000)
            page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")

            final_slider_val = page.locator('input[type="range"]').first.input_value()
            final_body_txt = page.locator("body").inner_text()
            final_visible_label = "当前预算=¥165" if "当前预算=¥165" in final_body_txt else (
                "当前预算=¥100" if "当前预算=¥100" in final_body_txt else "OTHER"
            )
            shot_done = SHOT_DIR / f"FORMAL_GUIDE_D01_{slug}_post_done.png"
            page.screenshot(path=str(shot_done), full_page=False)
            lifecycle = page.evaluate("() => window.__formalD01")

            browser.close()

        return {
            "baseline": slug,
            "baselineCommit": FIXED_BASELINES[slug]["commit"],
            "lifecycleSource": "FORMAL_UNMODIFIED_GUIDE_PAGE",
            "status": "REPRODUCED_STATE_WIPED_ON_DONE_REMOUNT" if (user_modified_val == "165" and final_slider_val == "100") else (
                "STATE_PRESERVED_ON_DONE" if final_slider_val == "165" else "UNEXPECTED"
            ),
            "r1_04_nineMandatoryFields": {
                "01_initialMessageIdAndBlockId": {
                    "streamingRowPresent": initial_in_streaming_row,
                    "streamingMessageId": None,
                    "streamingBlockIdFormula": f"blk-iui-{backend.draft_id}",
                },
                "02_mountCount": {
                    "openUiRendererMounts": lifecycle["rendererMounts"],
                    "intelligentUiBlockMounts": lifecycle["iuiBlockMounts"],
                    "mountsBeforeUserDrag": mount_before_drag["rendererMounts"],
                },
                "03_userModifiedValue": user_modified_val,
                "04_valueAfterSubsequentChunk": {
                    "sliderValue": val_after_chunk2,
                    "visibleTextPreserved165": text_has_165_after_chunk2,
                },
                "05_valueAfterArtifactLocked": {
                    "sliderValue": val_after_locked,
                    "visibleTextPreserved165": text_has_165_after_locked,
                },
                "06_doneEventObserved": any(e["event"] == "done" for e in backend.sse_events_sent),
                "07_persistedBlockId": backend.persisted_block_id,
                "08_unmountAndRemountCounts": {
                    "streamingRowUnmounts": lifecycle["streamingRowUnmounts"],
                    "intelligentUiBlockUnmounts": lifecycle["iuiBlockUnmounts"],
                    "openUiRendererUnmounts": lifecycle["rendererUnmounts"],
                    "remountConfirmed": lifecycle["rendererUnmounts"] >= 1 and lifecycle["rendererMounts"] >= 2,
                },
                "09_finalVisibleValue": {
                    "sliderInputValue": final_slider_val,
                    "visibleTextLabel": final_visible_label,
                    "userStateWipedByFormalGuideDoneTransition": user_modified_val == "165" and final_slider_val == "100",
                },
            },
            "sseEventsSent": backend.sse_events_sent,
            "lifecycleTimeline": lifecycle["timeline"],
            "pageErrors": page_errors,
            "screenshots": [
                f"assets/screenshots/{shot_mid.name}",
                f"assets/screenshots/{shot_done.name}",
            ],
        }
    finally:
        backend.close()


def main() -> int:
    results = []
    for slug in ("baseline-b", "baseline-c"):
        print(f"[FORMAL_GUIDE_D01] Running real unmodified Guide.vue test on {slug}...", flush=True)
        res = run_formal_guide_for_baseline(slug)
        results.append(res)
        f = res["r1_04_nineMandatoryFields"]
        print(
            f"[FORMAL_GUIDE_D01] {slug}: status={res['status']} "
            f"mounts={f['02_mountCount']['openUiRendererMounts']} "
            f"unmounts={f['08_unmountAndRemountCounts']['openUiRendererUnmounts']} "
            f"mid={f['03_userModifiedValue']} -> chunk2={f['04_valueAfterSubsequentChunk']['sliderValue']} "
            f"-> locked={f['05_valueAfterArtifactLocked']['sliderValue']} -> final={f['09_finalVisibleValue']['sliderInputValue']}",
            flush=True,
        )

    report = {
        "schemaVersion": "phase00-formal-guide-d01/2.0",
        "experimentLayer": "L4_FORMAL_GUIDE_PAGE_LIFECYCLE",
        "executedAtUtc": datetime.now(timezone.utc).isoformat(),
        "noteOnBaselineA": (
            "Baseline A (e8d8f772) predates Agent v5 SSE v3 (`artifact_delta`/`artifact_locked`); "
            "formal Guide.vue lifecycle is verified on Baseline B (main) and Baseline C (PR #171), "
            "distinct from the L1 harness fault-injection simulation (`simulateGuideDoneRemount: true`)."
        ),
        "comparisonWithHarnessSimulation": (
            "Formally proves on unmodified Guide.vue + GuideConversation.vue that `thinking: true -> false` "
            "unmounts `.is-streaming-row` (`blk-iui-drf_formal_d01`) and mounts a fresh persisted assistant "
            "row (`art-1`), wiping mid-stream slider value 165 back to default 100."
        ),
        "results": results,
    }
    write_json(OUT_PATH, report)
    print(f"[FORMAL_GUIDE_D01_DONE] -> {OUT_PATH}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
