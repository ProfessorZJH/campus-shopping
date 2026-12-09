"""多模态以图搜商品端点与降级排序单测。"""
from __future__ import annotations

import base64
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.config import Settings
from app.image_search import detect_image_mime, search_products_by_image
from app.main import create_app

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
SERVICE_KEY = "unit-test-service-key-24-chars"

SAMPLE_OFFERS = [
    {
        "productId": "prod-tea",
        "title": "无糖原叶乌龙茶 500ml",
        "categoryCode": "drink",
        "description": "冷泡原叶无糖茶饮，自习室解渴首选",
        "specs": ["500ml 冰镇"],
        "minPriceCent": 600,
        "totalAvailable": 30,
    },
    {
        "productId": "prod-ramen",
        "title": "日式浓汤叉烧拉面杯面",
        "categoryCode": "food",
        "description": "宿舍夜宵豚骨杯面，热水3分钟即食",
        "specs": ["浓汤豚骨"],
        "minPriceCent": 750,
        "totalAvailable": 20,
    },
    {
        "productId": "prod-pen",
        "title": "考试顺滑黑色中性笔套装",
        "categoryCode": "stationery",
        "description": "0.5mm速干子弹头，刷题考试必备",
        "specs": ["12支装"],
        "minPriceCent": 990,
        "totalAvailable": 40,
    },
]


def _make_settings(tmp_path: Path, **overrides) -> Settings:
    kwargs = dict(api_key=SERVICE_KEY, db_path=str(tmp_path / "knowledge.sqlite3"))
    kwargs.update(overrides)
    return Settings(**kwargs)


def test_detect_image_mime_accepts_valid_magic_and_rejects_forged_bytes():
    assert detect_image_mime(TINY_PNG) == "image/png"
    assert detect_image_mime(b"\xff\xd8\xff\xe0" + b"0" * 16) == "image/jpeg"
    assert detect_image_mime(b"RIFF\x10\x00\x00\x00WEBP" + b"0" * 16) == "image/webp"
    assert detect_image_mime(b"GIF89a" + b"0" * 16) == "image/gif"
    try:
        detect_image_mime(b"<html>not an image</html>")
        raise AssertionError("expected ValueError for non-image bytes")
    except ValueError as err:
        assert "JPG" in str(err)


def test_resolved_vision_config_reuses_gemini_embedding_key(tmp_path: Path):
    s = _make_settings(
        tmp_path,
        embedding_url="https://generativelanguage.googleapis.com/v1beta/openai",
        embedding_key="fake-gemini-key-for-test",
        embedding_model="gemini-embedding-001",
    )
    url, key, model = s.resolved_vision_config
    assert url == "https://generativelanguage.googleapis.com/v1beta/openai"
    assert key == "fake-gemini-key-for-test"
    assert model == "gemini-flash-lite-latest"


def test_image_search_uses_vision_llm_when_available_and_ranks_matching_offer(tmp_path: Path):
    settings = _make_settings(
        tmp_path,
        vision_url="https://generativelanguage.googleapis.com/v1beta/openai",
        vision_key="fake-vision-key",
        vision_model="gemini-flash-latest",
    )
    mocked_vision = {
        "recognizedName": "无糖乌龙茶",
        "recognizedCategory": "drink",
        "keywords": ["乌龙茶", "无糖", "茶饮"],
        "summary": "瓶装无糖原叶乌龙茶饮品",
    }
    with patch("app.image_search.vision_analyze_image", return_value=mocked_vision):
        res = search_products_by_image(
            settings=settings,
            provider=None,
            product_index=None,
            image_base64=base64.b64encode(TINY_PNG).decode("ascii"),
            content_type="image/png",
            filename="drink.png",
            hint="要冰镇无糖的",
            offers=SAMPLE_OFFERS,
            limit=5,
        )
    assert res["mode"] == "VISION_LLM"
    assert res["recognizedName"] == "无糖乌龙茶"
    assert res["recognizedCategory"] == "drink"
    assert res["productIds"][0] == "prod-tea"
    assert res["warning"] == ""


def test_image_search_endpoint_auth_validation_and_local_fallback(tmp_path: Path):
    app = create_app(_make_settings(tmp_path))
    client = TestClient(app)
    payload = {
        "filename": "exam_pen_set.png",
        "contentType": "image/png",
        "base64": base64.b64encode(TINY_PNG).decode("ascii"),
        "hint": "考试中性笔",
        "limit": 5,
        "offers": SAMPLE_OFFERS,
    }
    unauth = client.post("/v1/products/image-search", json=payload)
    assert unauth.status_code == 401

    bad = client.post(
        "/v1/products/image-search",
        headers={"X-Service-Key": SERVICE_KEY},
        json={**payload, "base64": base64.b64encode(b"plain-text-not-image").decode("ascii")},
    )
    assert bad.status_code == 400

    ok = client.post("/v1/products/image-search", headers={"X-Service-Key": SERVICE_KEY}, json=payload)
    assert ok.status_code == 200
    body = ok.json()
    assert body["mode"] == "LOCAL_FALLBACK"
    assert body["recognizedCategory"] == "stationery"
    assert body["productIds"][0] == "prod-pen"
    assert body["warning"]
