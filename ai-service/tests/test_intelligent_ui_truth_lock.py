"""验证 Intelligent UI 严格绑定 LockedDraftSnapshot 真相锁与失败时优雅回退（Task 5.1）。"""
from __future__ import annotations

from app import intelligent_ui as iui


def _sample_locked_draft():
    return {
        "draftId": "drf_iui_1",
        "draftHash": "hash-xyz",
        "planTitle": "无糖饮品糖度价格对比",
        "renderMode": "intelligent_ui",
        "totalCent": 1350,
        "totalYuan": "¥13.50",
        "budgetCent": 2000,
        "items": [
            {
                "slot": 1,
                "skuId": "sku-1",
                "title": "东方树叶乌龙茶",
                "specKey": "500ml",
                "priceCent": 450,
                "priceYuan": "¥4.50",
                "quantity": 1,
                "available": 10,
                "merchantName": "东区便利店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "none", "flavor": "tea"},
            },
            {
                "slot": 2,
                "skuId": "sku-2",
                "title": "元气森林白桃气泡水",
                "specKey": "480ml",
                "priceCent": 900,
                "priceYuan": "¥9.00",
                "quantity": 1,
                "available": 6,
                "merchantName": "东区便利店",
                "attributes": {"sugarLevel": "sugar_free", "caffeine": "none", "flavor": "peach"},
            },
        ],
    }


def test_authority_preserves_locked_slot_order_and_prices():
    auth = iui.build_authority_from_locked_draft(_sample_locked_draft())
    assert auth["draftId"] == "drf_iui_1"
    assert [it["skuId"] for it in auth["items"]] == ["sku-1", "sku-2"]
    assert [it["slot"] for it in auth["items"]] == [1, 2]
    assert [it["priceCent"] for it in auth["items"]] == [450, 900]
    assert auth["budgetMaxCent"] == 2000


def test_build_locked_iui_gracefully_returns_none_when_compiler_unavailable(monkeypatch):
    monkeypatch.setattr(iui, "compiler_available", lambda: False)
    assert iui.build_locked_intelligent_ui_program(object(), _sample_locked_draft(), "对比饮品") is None


def test_build_locked_iui_repairs_once_and_falls_back_on_persistent_failure(monkeypatch):
    monkeypatch.setattr(iui, "compiler_available", lambda: True)

    class _FakeProvider:
        def __init__(self):
            self.calls = 0

        def stream_complete(self, _prompt, _payload, json_mode=False):
            self.calls += 1
            return iter(["<Box><Text>demo</Text></Box>"])

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def push_chunk(self, chunk, is_final=False):
            return {"program": {"code": "export default () => null;"}}

        def dispose(self):
            pass

    monkeypatch.setattr(iui, "IncrementalCompileClient", _FakeClient)

    # 1) 首次预检失败，修复后通过
    verify_calls = {"n": 0}

    def _verify_once_fail(prog, auth):
        verify_calls["n"] += 1
        assert [it["skuId"] for it in auth["items"]] == ["sku-1", "sku-2"]
        return {"ok": True} if verify_calls["n"] >= 2 else {"ok": False, "errorCode": "REF_ERROR", "message": "x not defined"}

    monkeypatch.setattr(iui, "verify_program_in_quickjs", _verify_once_fail)
    prov = _FakeProvider()
    built = iui.build_locked_intelligent_ui_program(prov, _sample_locked_draft(), "对比饮品")
    assert built is not None
    assert built["draftId"] == "drf_iui_1"
    assert prov.calls == 2

    # 2) 修复后仍失败 -> 返回 None（由调用方回退原生 Artifact）
    monkeypatch.setattr(iui, "verify_program_in_quickjs", lambda _p, _a: {"ok": False, "errorCode": "REF_ERROR", "message": "still broken"})
    assert iui.build_locked_intelligent_ui_program(_FakeProvider(), _sample_locked_draft(), "对比饮品") is None
