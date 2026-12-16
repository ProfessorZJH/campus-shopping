"""多模态以图搜商品引擎：校验真实图片魔数，优先调用多模态视觉模型识图，结合语义向量与词法特征在实时校内商品中排序。"""
from __future__ import annotations

import base64
import json
import math
import re
import time
from typing import Any

import httpx

from .config import Settings
from .egress import audit
from .observability import failure
from .provider_http import (
    MAX_LLM_RESPONSE_BYTES,
    _REAL_HTTPX_CLIENT,
    _is_real_httpx_client,
    build_outbound_headers,
    read_bounded_json,
    remaining_timeout,
    resolve_token_param_name,
    sanitized_http_error,
    tighten_deadline,
    validate_outbound_url,
)
from .provider_router import extract_usage_tokens

ALLOWED_IMAGE_TYPES = frozenset({"image/jpeg", "image/png", "image/webp", "image/gif"})
MAX_IMAGE_BYTES = 2_000_000
ALLOWED_CATEGORIES = frozenset({"drink", "fruit", "food", "stationery", "daily", "digital"})

_CATEGORY_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("drink", ("咖啡", "拿铁", "乌龙", "茶", "牛奶", "鲜奶", "酸奶", "奶茶", "饮料", "饮品", "可乐", "苏打", "果汁", "latte", "coffee", "tea", "milk", "drink")),
    ("fruit", ("水果", "果切", "草莓", "奇异果", "西瓜", "芒果", "橙子", "苹果", "葡萄", "蓝莓", "fruit", "berry", "orange")),
    ("food", ("泡面", "拉面", "杯面", "方便面", "速食", "夜宵", "零食", "坚果", "面包", "饼干", "卤味", "薯片", "巧克力", "ramen", "noodle", "snack", "food")),
    ("stationery", ("中性笔", "钢笔", "铅笔", "笔记本", "活页本", "文具", "尺子", "橡皮", "涂卡", "考试", "荧光笔", "便签", "pen", "notebook", "stationery")),
    ("daily", ("抽纸", "纸巾", "台灯", "护眼灯", "洗发", "沐浴", "牙膏", "衣架", "毛巾", "水杯", "保温杯", "宿舍", "tissue", "lamp", "daily")),
    ("digital", ("耳机", "降噪", "蓝牙", "充电", "快充", "数据线", "鼠标", "键盘", "音箱", "数码", "headphone", "earbud", "charger", "digital")),
)

_VISION_SYSTEM_PROMPT = (
    "你是校园即时零售商城的商品视觉识别助手。请根据用户上传的商品图片（及可选补充说明），"
    "严格输出一个 JSON 对象，不要输出 Markdown 代码块或多余解释。格式如下：\n"
    '{"itemName":"简短中文商品名称(2-20字)","categoryCode":"drink|fruit|food|stationery|daily|digital之一，不确定则空字符串",'
    '"keywords":["2到6个用于商城搜索的中文关键词"],"summary":"一句话客观描述图中商品类型与主要特征(不超过60字)"}\n'
    "严禁编造价格、优惠券或门店库存信息。"
)


def detect_image_mime(data: bytes) -> str:
    """校验真实文件头魔数，拒绝伪造扩展名或非图片字节流。"""
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise ValueError(f"图片大小须为 1 至 {MAX_IMAGE_BYTES} 字节")
    if len(data) >= 3 and data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if len(data) >= 6 and data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    raise ValueError("仅支持有效的 JPG、PNG、WebP 或 GIF 图片")


def _clean_text(raw: Any, max_len: int) -> str:
    text = str(raw or "").replace("\x00", " ").strip()
    text = re.sub(r"[\r\n\t]+", " ", text)
    text = re.sub(r"\s{2,}", " ", text)
    return text[:max_len].strip()


def _extract_tokens(text: str) -> list[str]:
    cleaned = _clean_text(text, 300).lower()
    if not cleaned:
        return []
    tokens: list[str] = []
    seen: set[str] = set()
    # 提取中文词段与英文数字词段
    for part in re.findall(r"[\u4e00-\u9fff]{2,8}|[a-z0-9]{2,20}", cleaned):
        if part not in seen:
            seen.add(part)
            tokens.append(part)
        # 对较长中文连续片段补充 2-gram，提高中文召回鲁棒性
        if re.fullmatch(r"[\u4e00-\u9fff]{3,8}", part):
            for idx in range(len(part) - 1):
                bi = part[idx : idx + 2]
                if bi not in seen:
                    seen.add(bi)
                    tokens.append(bi)
    return tokens[:24]


def _infer_category(text: str) -> str:
    lowered = text.lower()
    best_cat = ""
    best_hits = 0
    for cat, cues in _CATEGORY_HINTS:
        hits = sum(1 for cue in cues if cue in lowered)
        if hits > best_hits:
            best_hits = hits
            best_cat = cat
    return best_cat


def _sanitize_vision_payload(raw: dict[str, Any]) -> dict[str, Any]:
    name = _clean_text(raw.get("itemName"), 40)
    category = _clean_text(raw.get("categoryCode"), 24).lower()
    if category not in ALLOWED_CATEGORIES:
        category = _infer_category(name)
    raw_keywords = raw.get("keywords")
    keywords: list[str] = []
    seen: set[str] = set()
    if isinstance(raw_keywords, list):
        for item in raw_keywords:
            kw = _clean_text(item, 20)
            if kw and kw.lower() not in seen:
                seen.add(kw.lower())
                keywords.append(kw)
            if len(keywords) >= 6:
                break
    if name and not keywords:
        keywords = _extract_tokens(name)[:6]
    summary = _clean_text(raw.get("summary"), 100)
    if not summary and name:
        summary = f"识别为「{name}」，已在校内当前在售现货中匹配相似商品"
    return {
        "recognizedName": name or "校园商品",
        "recognizedCategory": category,
        "keywords": keywords,
        "summary": summary or "已完成图片特征识别，正在为你匹配校内相似现货",
    }


def _parse_vision_response(result: Any) -> dict[str, Any]:
    content = result["choices"][0]["message"]["content"]
    if not isinstance(content, str) or not content.strip():
        raise ValueError("视觉模型未返回文本内容")
    cleaned_json = content.strip()
    if cleaned_json.startswith("```"):
        cleaned_json = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", cleaned_json)
        cleaned_json = re.sub(r"\s*```$", "", cleaned_json).strip()
    parsed = json.loads(cleaned_json)
    if not isinstance(parsed, dict):
        raise ValueError("视觉模型返回结构不是 JSON 对象")
    return _sanitize_vision_payload(parsed)


def vision_analyze_image(
    settings: Settings,
    data: bytes,
    mime: str,
    hint: str = "",
    *,
    clock=time.monotonic,
    provider_router: Any = None,
) -> dict[str, Any] | None:
    """调用服务端配置的多模态视觉模型识别图片商品；支持多供应商动态路由与故障转移，未配置时返回 None 由上层走显式降级。"""
    b64 = base64.b64encode(data).decode("ascii")
    user_text = "请识别这张图片中的商品，输出 JSON 检索信息。"
    clean_hint = _clean_text(hint, 200)
    if clean_hint:
        user_text += f" 用户补充需求：{clean_hint}"

    if provider_router is not None:
        plan = provider_router.resolve_plan("VISION")
        if plan.mode == "UNCONFIGURED":
            return None
        if plan.mode == "ROUTED":
            if not plan.candidates:
                failure("vision.image_search", RuntimeError("视觉模型候选池均处于冷却或熔断状态"))
                return None
            max_attempts = max(1, plan.policy.max_attempts)
            selected = plan.candidates[:max_attempts]
            max_cand_read = max((max(1.0, float(c.read_timeout_ms) / 1000.0) for c in selected), default=12.0)
            deadline = tighten_deadline(clock() + max_cand_read, clock=clock)
            overall_started = time.perf_counter()
            hops_meta: list[tuple[str, int]] = []
            failed_cats: list[str] = []
            last_error: BaseException | None = None
            for idx, cand in enumerate(selected):
                remaining = deadline - clock()
                if remaining <= 0.05:
                    last_error = httpx.ReadTimeout("vision timeout")
                    break
                try:
                    is_probe, gen = provider_router.acquire_candidate(
                        cand, lambda: RuntimeError("远端视觉模型软熔断开启")
                    )
                except Exception as cb_err:
                    last_error = cb_err
                    continue

                recorded_outcome = False
                attempt_start = time.perf_counter()
                try:
                    chat_path = cand.endpoint_paths.get("chatPath") or "/chat/completions"
                    url = validate_outbound_url(
                        cand.base_url,
                        chat_path,
                        trusted_http_hosts=settings.trusted_http_hosts,
                        label="Vision",
                    )
                    headers = build_outbound_headers(cand.api_key, extra=cand.extra_headers or None)
                    token_key = resolve_token_param_name(cand.upstream_model, cand.compat_options.get("tokenParam", "AUTO"))
                    body: dict[str, Any] = {
                        "model": cand.upstream_model,
                        "temperature": 0.1,
                        token_key: 360,
                        "messages": [
                            {"role": "system", "content": _VISION_SYSTEM_PROMPT},
                            {
                                "role": "user",
                                "content": [
                                    {"type": "text", "text": user_text},
                                    {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
                                ],
                            },
                        ],
                    }
                    audit(cand.base_url, "vision.image_search", 1, {"model": cand.upstream_model})
                    cand_connect = max(0.5, float(cand.connect_timeout_ms) / 1000.0)
                    cand_read = min(remaining, max(1.0, float(cand.read_timeout_ms) / 1000.0))
                    cand_deadline = min(deadline, clock() + cand_read)
                    with provider_router.http_client_for(cand, read_timeout=cand_read, client_cls=httpx.Client) as client:
                        req_kwargs: dict[str, Any] = {"headers": headers, "json": body}
                        if isinstance(client, _REAL_HTTPX_CLIENT) and _is_real_httpx_client(httpx.Client):
                            rem = max(0.05, cand_deadline - clock())
                            req_kwargs["timeout"] = httpx.Timeout(
                                connect=min(cand_connect, rem),
                                read=rem,
                                write=rem,
                                pool=min(cand_connect, rem),
                            )
                        result = read_bounded_json(
                            client,
                            "POST",
                            url,
                            limit=MAX_LLM_RESPONSE_BYTES,
                            deadline=cand_deadline,
                            clock=clock,
                            **req_kwargs,
                        )
                    parsed = _parse_vision_response(result)
                    pt, ct, tt = extract_usage_tokens(result)
                    elapsed_ms = (time.perf_counter() - attempt_start) * 1000.0
                    provider_router.record_success(
                        cand,
                        is_probe=is_probe,
                        generation=gen,
                        ttft_ms=elapsed_ms,
                        prompt_tokens=pt,
                        completion_tokens=ct,
                        total_tokens=tt,
                    )
                    recorded_outcome = True
                    hops_meta.append((cand.provider_name, 200))
                    failover_occurred = len(hops_meta) > 1
                    provider_router.record_route_event(
                        capability=plan.capability,
                        strategy=plan.policy.strategy,
                        outcome="FAILOVER_OK" if failover_occurred else "OK",
                        failover_occurred=failover_occurred,
                        total_ms=(time.perf_counter() - overall_started) * 1000.0,
                        ttft_ms=elapsed_ms,
                        prompt_tokens=pt,
                        completion_tokens=ct,
                        winning_provider_name=cand.provider_name,
                        winning_key_mask=cand.key_mask,
                        winning_model=cand.upstream_model,
                        attempts_count=len(hops_meta),
                        hops=hops_meta,
                        failed_categories=failed_cats,
                    )
                    return parsed
                except Exception as err:
                    decision = provider_router.record_failure(cand, err, is_probe=is_probe, generation=gen)
                    recorded_outcome = True
                    last_error = err
                    hops_meta.append((cand.provider_name, decision.http_status))
                    failed_cats.append(decision.category)
                    has_more = (idx + 1) < len(selected) and (deadline - clock()) > 0.05
                    if decision.should_failover and has_more:
                        provider_router.record_failover(cand)
                        continue
                    provider_router.record_route_event(
                        capability=plan.capability,
                        strategy=plan.policy.strategy,
                        outcome="FAILED",
                        failover_occurred=len(hops_meta) > 1,
                        total_ms=(time.perf_counter() - overall_started) * 1000.0,
                        ttft_ms=None,
                        error_category=decision.category,
                        attempts_count=len(hops_meta),
                        hops=hops_meta,
                        failed_categories=failed_cats,
                    )
                    safe_err = sanitized_http_error(err, "vision") if isinstance(err, httpx.HTTPError) else err
                    failure("vision.image_search", safe_err)
                    return None
                finally:
                    if not recorded_outcome:
                        provider_router.release_candidate_probe(cand, is_probe=is_probe, generation=gen)
            provider_router.record_route_event(
                capability=plan.capability,
                strategy=plan.policy.strategy,
                outcome="FAILED",
                failover_occurred=len(hops_meta) > 1,
                total_ms=(time.perf_counter() - overall_started) * 1000.0,
                ttft_ms=None,
                error_category=failed_cats[-1] if failed_cats else "TRANSIENT",
                attempts_count=max(1, len(hops_meta)),
                hops=hops_meta,
                failed_categories=failed_cats,
            )
            if last_error is not None:
                safe_err = sanitized_http_error(last_error, "vision") if isinstance(last_error, httpx.HTTPError) else last_error
                failure("vision.image_search", safe_err)
            return None

    vision_url, vision_key, vision_model = settings.resolved_vision_config
    if not (vision_url and vision_key and vision_model):
        return None

    url = validate_outbound_url(vision_url, "/chat/completions", trusted_http_hosts=settings.trusted_http_hosts, label="Vision")
    headers = build_outbound_headers(vision_key)

    body = {
        "model": vision_model,
        "temperature": 0.1,
        "max_tokens": 360,
        "messages": [
            {"role": "system", "content": _VISION_SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_text},
                    {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
                ],
            },
        ],
    }

    timeout_sec = min(12.0, max(5.0, float(settings.llm_timeout_seconds)))
    deadline = tighten_deadline(clock() + timeout_sec, clock=clock)
    client_kwargs: dict[str, Any] = {
        "timeout": remaining_timeout(deadline, clock=clock, connect_cap=6.0),
        "follow_redirects": False,
        "trust_env": False,
    }
    if settings.embedding_proxy and vision_url == settings.embedding_url:
        client_kwargs["proxy"] = settings.embedding_proxy
    try:
        with httpx.Client(**client_kwargs) as client:
            result = read_bounded_json(
                client,
                "POST",
                url,
                limit=MAX_LLM_RESPONSE_BYTES,
                deadline=deadline,
                clock=clock,
                headers=headers,
                json=body,
            )
        return _parse_vision_response(result)
    except httpx.HTTPError as err:
        failure("vision.image_search", sanitized_http_error(err, "vision"))
        return None
    except Exception as err:
        failure("vision.image_search", err)
        return None


def _cosine(a: list[float], b: list[float]) -> float:
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    if na <= 0.0 or nb <= 0.0:
        return 0.0
    return dot / (math.sqrt(na) * math.sqrt(nb))


def _rank_offers(
    offers: list[dict[str, Any]],
    *,
    recognized_name: str,
    category_code: str,
    keywords: list[str],
    hint: str,
    provider: Any,
    product_index: Any,
    limit: int,
) -> list[str]:
    if not offers:
        return []

    query_parts = [recognized_name, *keywords, hint]
    query_text = " ".join(p for p in query_parts if p).strip()
    query_tokens = _extract_tokens(query_text)
    if not query_tokens and category_code:
        query_tokens = [category_code]

    # 1. 可选外部向量索引召回 rank
    semantic_ranks: dict[str, int] = {}
    if product_index is not None and query_text:
        try:
            idx_res = product_index.search(query_text, max(limit * 2, 16))
            for rank, pid in enumerate(idx_res.get("productIds") or [], start=1):
                if pid and pid not in semantic_ranks:
                    semantic_ranks[pid] = rank
        except Exception:
            semantic_ranks = {}

    # 2. 若词法与分类强命中不足 3 件且已配置远端 Embedding，才额外用语义余弦相似度补充召回，避免交互式识图多一次 20+ 商品批嵌入耗时
    strong_lex_hits = 0
    for offer in offers:
        title_l = str(offer.get("title") or "").lower()
        cat_l = str(offer.get("categoryCode") or "").lower()
        if (category_code and cat_l == category_code) or any(k.lower() in title_l for k in keywords if k):
            strong_lex_hits += 1

    embed_scores: dict[str, float] = {}
    has_remote_embed = bool(
        provider is not None
        and (
            getattr(provider, "is_embedding_configured", False)
            or getattr(getattr(provider, "settings", None), "embedding_key", "")
        )
    )
    if (
        not semantic_ranks
        and strong_lex_hits < 3
        and has_remote_embed
        and query_text
        and len(offers) <= 24
    ):
        try:
            q_vec = provider.embed([query_text], input_type="query")[0]
            offer_texts = [
                f"{o.get('title', '')} {o.get('categoryCode', '')} {' '.join(o.get('specs') or [])} {o.get('description', '')}"[:240]
                for o in offers
            ]
            o_vecs = provider.embed(offer_texts, input_type="passage")
            for offer, vec in zip(offers, o_vecs):
                pid = str(offer.get("productId") or "")
                if pid:
                    embed_scores[pid] = max(0.0, _cosine(q_vec, vec))
        except Exception:
            embed_scores = {}

    scored: list[tuple[float, int, str]] = []
    seen_ids: set[str] = set()
    for pos, offer in enumerate(offers):
        pid = str(offer.get("productId") or "").strip()
        if not pid or pid in seen_ids:
            continue
        seen_ids.add(pid)
        title = str(offer.get("title") or "").lower()
        desc = str(offer.get("description") or "").lower()
        specs = " ".join(str(s) for s in (offer.get("specs") or [])).lower()
        cat = str(offer.get("categoryCode") or "").lower()
        avail = int(offer.get("totalAvailable") or 0)

        lex = 0.0
        if recognized_name and recognized_name.lower() in title:
            lex += 6.0
        for kw in keywords:
            k = kw.lower()
            if k in title:
                lex += 3.2
            elif k in specs or k in desc:
                lex += 1.4
        for tok in query_tokens:
            if tok in title:
                lex += 1.2
            elif tok in specs or tok in desc:
                lex += 0.5
        if category_code and cat == category_code:
            lex += 2.8

        sem_bonus = 0.0
        if pid in semantic_ranks:
            sem_bonus += 18.0 / (10.0 + semantic_ranks[pid])
        if pid in embed_scores:
            sem_bonus += embed_scores[pid] * 6.0

        stock_bonus = 0.6 if avail > 0 else -1.5
        total_score = lex + sem_bonus + stock_bonus
        if total_score > 0.2 or (not query_tokens and avail > 0):
            scored.append((total_score, -pos, pid))

    scored.sort(reverse=True)
    # 至少优先返回有实质命中的商品；若无任何强命中则回退同分类有货商品
    picked = [pid for score, _, pid in scored if score >= 1.2][:limit]
    if not picked and category_code:
        picked = [
            str(o.get("productId"))
            for o in offers
            if str(o.get("categoryCode") or "").lower() == category_code and int(o.get("totalAvailable") or 0) > 0
        ][:limit]
    if not picked:
        picked = [pid for _, _, pid in scored][: min(limit, 4)]
    return picked


def search_products_by_image(
    *,
    settings: Settings,
    provider: Any,
    product_index: Any,
    image_base64: str,
    content_type: str,
    filename: str = "",
    hint: str = "",
    offers: list[dict[str, Any]] | None = None,
    limit: int = 8,
) -> dict[str, Any]:
    """执行完整多模态以图搜商品链路：魔数校验 -> 视觉识图(或显式降级) -> 混合召回排序。"""
    clean_ct = _clean_text(content_type, 64).lower()
    if clean_ct and clean_ct not in ALLOWED_IMAGE_TYPES:
        raise ValueError("仅支持 JPG、PNG、WebP 或 GIF 图片")
    try:
        raw_bytes = base64.b64decode(image_base64, validate=True)
    except Exception:
        raise ValueError("图片编码格式无效") from None

    actual_mime = detect_image_mime(raw_bytes)
    safe_limit = max(1, min(20, int(limit or 8)))
    clean_hint = _clean_text(hint, 200)
    clean_filename = _clean_text(filename, 200)
    live_offers = offers or []

    router = getattr(provider, "router", None) if provider is not None else None
    if router is not None:
        vision_configured = bool(router.is_capability_configured("VISION"))
        if vision_configured:
            if router.has_db_routes("VISION"):
                vision_result = vision_analyze_image(settings, raw_bytes, actual_mime, clean_hint, provider_router=router)
            else:
                vision_result = vision_analyze_image(settings, raw_bytes, actual_mime, clean_hint)
        else:
            vision_result = None
    else:
        vision_url, vision_key, vision_model = settings.resolved_vision_config
        vision_configured = bool(vision_url and vision_key and vision_model)
        vision_result = vision_analyze_image(settings, raw_bytes, actual_mime, clean_hint) if vision_configured else None

    if vision_result is not None:
        mode = "VISION_LLM"
        recognized_name = vision_result["recognizedName"]
        recognized_category = vision_result["recognizedCategory"]
        keywords = vision_result["keywords"]
        summary = vision_result["summary"]
        warning = ""
    else:
        mode = "LOCAL_FALLBACK"
        # 从安全文件名（去扩展名）和用户补充词提取线索
        stem = re.sub(r"\.[a-z0-9]{1,8}$", "", clean_filename, flags=re.IGNORECASE)
        stem = re.sub(r"[_\-\.\d]+", " ", stem).strip()
        combined = " ".join(p for p in (clean_hint, stem) if p).strip()
        tokens = _extract_tokens(combined)
        recognized_category = _infer_category(combined)
        recognized_name = clean_hint[:24] if clean_hint else (tokens[0] if tokens else "图片相似商品")
        keywords = tokens[:6]
        summary = (
            f"已基于补充说明与图片线索「{recognized_name}」在当前校内现货中匹配"
            if combined
            else "已按校内热门现货为你展示候选商品，建议补充一句描述提升匹配度"
        )
        warning = (
            "远端视觉模型暂不可用，已自动降级为本地特征匹配"
            if vision_configured
            else "未配置多模态视觉模型，已按图片名称与关键词在当前校内现货中匹配"
        )

    product_ids = _rank_offers(
        live_offers,
        recognized_name=recognized_name,
        category_code=recognized_category,
        keywords=keywords,
        hint=clean_hint,
        provider=provider,
        product_index=product_index,
        limit=safe_limit,
    )
    return {
        "mode": mode,
        "recognizedName": recognized_name,
        "recognizedCategory": recognized_category,
        "keywords": keywords,
        "summary": summary,
        "productIds": product_ids,
        "warning": warning,
    }
