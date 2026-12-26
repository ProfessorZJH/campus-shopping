"""23-Case Dual-Mode Benchmark Fixture Gate + Multi-Layout Routing + Concurrency Admission Gate."""
from __future__ import annotations

import threading
import time
from typing import Any

from fastapi.testclient import TestClient

from app.config import Settings
from app.intelligent_ui import (
    build_single_stream_interleaved_prompt,
    select_layout_archetype_guidance,
)
from app.main import create_app
from app.provider_stream import AgentStreamChunk
from evaluation.iui_23_benchmark import run_fixture_suite


def test_iui_23_cases_fixture_suite_passes_100_percent():
    summary = run_fixture_suite()
    assert summary["mode"] == "fixture"
    assert summary["total"] == 23
    failures = [r for r in summary["results"] if not r["passed"]]
    assert failures == [], f"23-case fixture failures: {failures}"
    assert summary["passed"] == 23
    assert summary["passRate"] == 1.0
    assert summary["fastPathHits"] == summary["fastPathExpected"]


def test_multi_layout_routing_lifts_single_white_card_constraint():
    assert select_layout_archetype_guidance("用柱状图对比几款饮料的单价", item_count=4)["archetype"] == "chart_focus_canvas"
    assert select_layout_archetype_guidance("对比两款无糖茶哪个更划算", item_count=2)["archetype"] == "side_by_side_editorial"
    assert select_layout_archetype_guidance("推荐一款好喝的乌龙茶", item_count=1)["archetype"] == "inline_prose_calc"
    assert select_layout_archetype_guidance("宿舍 6 人 120 元看球买零食饮料，做个预算滑块", item_count=6)["archetype"] == "budget_workbench_card"

    draft = {
        "draftId": "drf_layout_1",
        "planTitle": "无糖茶横评",
        "totalCent": 1780,
        "totalYuan": "¥17.80",
        "items": [
            {"slot": 1, "skuId": "s1", "title": "乌龙茶", "specKey": "1.5L", "priceCent": 1200, "priceYuan": "¥12.00", "quantity": 1},
            {"slot": 2, "skuId": "s2", "title": "绿茶", "specKey": "500ml", "priceCent": 580, "priceYuan": "¥5.80", "quantity": 1},
        ],
    }
    authority = {
        "draftId": "drf_layout_1",
        "planTitle": "无糖茶横评",
        "totalCent": 1780,
        "defaultSkuIds": ["s1", "s2"],
        "proposalQuantities": {"s1": 1, "s2": 1},
        "items": draft["items"],
    }
    prompt = build_single_stream_interleaved_prompt("对比两款无糖茶哪个更划算", draft, authority)
    assert "side_by_side_editorial" in prompt
    assert "<Grid columns={2}" in prompt
    assert "无需千篇一律套厚白底卡片" in prompt


def test_agent_run_concurrency_gate_enforces_429_when_max_admitted_4_is_full(monkeypatch):
    """验证默认 max_concurrent_requests=4 并发准入门禁：4 路占满时第 5 路立即 Fail-Closed 返回 429，释放后恢复 200。"""
    settings = Settings(
        api_key="test-conc-gate-key-0123456789",
        max_concurrent_requests=4,
        agent_catalog_prefetch_enabled=False,
    )
    app = create_app(settings)

    entered = threading.Barrier(4, timeout=5.0)
    release = threading.Event()

    class _BlockingProvider:
        is_chat_configured = True

        def stream_agent_messages(self, messages, *, tools=None, tool_choice=None, meta_sink=None, cancel_check=None, call_role="primary"):
            try:
                entered.wait()
            except threading.BrokenBarrierError:
                pass
            release.wait(timeout=5.0)
            return iter([AgentStreamChunk(kind="content", text="ok"), AgentStreamChunk(kind="done", finish_reason="stop")])

    monkeypatch.setattr(app.state.store, "provider", _BlockingProvider())

    statuses: list[int] = []

    def _hit(client: TestClient) -> int:
        resp = client.post(
            "/v1/agent/run",
            headers={"X-Service-Key": "test-conc-gate-key-0123456789"},
            json={
                "question": "你好",
                "history": [],
                "javaToolBaseUrl": "http://127.0.0.1:8091",
                "capabilityToken": "cap-token-conc-gate-12345",
                "enableIntelligentUi": False,
            },
        )
        return resp.status_code

    with TestClient(app) as client:
        threads = [threading.Thread(target=lambda: statuses.append(_hit(client))) for _ in range(4)]
        for t in threads:
            t.start()
        # Wait briefly until all 4 slots are acquired inside provider
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline and entered.n_waiting == 0 and len(statuses) == 0:
            time.sleep(0.02)
        time.sleep(0.15)

        overflow_status = _hit(client)
        release.set()
        for t in threads:
            t.join(timeout=5.0)

        recovered_status = _hit(client)

    assert overflow_status == 429
    assert statuses == [200, 200, 200, 200]
    assert recovered_status == 200
