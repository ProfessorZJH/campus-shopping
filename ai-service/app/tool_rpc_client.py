"""Agent v5 Java 内部工具 RPC 客户端（只读查询与草稿真相锁）。

所有请求强制携带 X-Service-Key、每轮短期 HMAC 签名的 X-Turn-Capability-Token、
W3C traceparent 以及动态剩余截止时间 X-Deadline-Ms，严禁自报用户身份或权限范围。
"""
from __future__ import annotations

import threading
import time
from typing import Any

import httpx

from .provider_http import current_traceparent, request_deadline_mono

_TOOL_ENDPOINT_MAP: dict[str, str] = {
    "search_catalog": "/internal/v1/ai/tools/search-catalog",
    "get_sku_details": "/internal/v1/ai/tools/get-sku-details",
    "search_policy": "/internal/v1/ai/tools/search-policy",
    "get_user_context": "/internal/v1/ai/tools/get-user-context",
    "simulate_cart_plan": "/internal/v1/ai/tools/simulate-cart-plan",
    "commit_recommendation_draft": "/internal/v1/ai/tools/commit-recommendation-draft",
}


class JavaToolRpcError(RuntimeError):
    """Java 内部工具网关调用失败（已脱敏，不含下游堆栈或凭据）。"""

    def __init__(self, message: str, *, status_code: int | None = None):
        super().__init__(message)
        self.status_code = status_code


class JavaToolRpcClient:
    """无状态 Java 内部工具网关 RPC 客户端（支持单轮次内 HTTP Keep-Alive 连接池复用）。"""

    def __init__(
        self,
        *,
        base_url: str,
        service_key: str,
        capability_token: str,
        default_timeout_sec: float = 8.0,
        http_client: httpx.Client | None = None,
    ):
        clean_base = (base_url or "").strip().rstrip("/")
        if not clean_base.startswith(("http://", "https://")):
            raise ValueError("Java 工具网关地址无效")
        if not (capability_token or "").strip():
            raise ValueError("缺少轮次能力令牌")
        self._base_url = clean_base
        self._service_key = (service_key or "").strip()
        self._capability_token = capability_token.strip()
        self._default_timeout = max(0.5, float(default_timeout_sec))
        self._external_client = http_client
        self._owned_client: Any = None
        self._owned_cm: Any = None
        self._client_lock = threading.Lock()

    def __enter__(self) -> JavaToolRpcClient:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def close(self) -> None:
        with self._client_lock:
            client = self._owned_client
            cm = self._owned_cm
            self._owned_client = None
            self._owned_cm = None
        if client is None and cm is None:
            return
        try:
            if cm is not None and hasattr(cm, "__exit__"):
                cm.__exit__(None, None, None)
            elif hasattr(client, "close"):
                client.close()
            elif hasattr(client, "__exit__"):
                client.__exit__(None, None, None)
        except Exception:
            pass

    def _get_or_create_client(self, remaining: float) -> Any:
        if self._external_client is not None:
            return self._external_client
        if self._owned_client is not None:
            return self._owned_client
        with self._client_lock:
            if self._owned_client is not None:
                return self._owned_client
            try:
                raw = httpx.Client(
                    trust_env=False,
                    follow_redirects=False,
                    timeout=remaining,
                    limits=httpx.Limits(max_keepalive_connections=8, max_connections=16),
                )
            except TypeError:
                raw = httpx.Client(
                    trust_env=False,
                    follow_redirects=False,
                    timeout=remaining,
                )
            if not hasattr(raw, "post") and hasattr(raw, "__enter__"):
                self._owned_cm = raw
                self._owned_client = raw.__enter__()
            else:
                self._owned_client = raw
            return self._owned_client

    def call_tool(self, tool_name: str, payload: dict[str, Any]) -> dict[str, Any]:
        path = _TOOL_ENDPOINT_MAP.get(tool_name)
        if path is None:
            raise ValueError(f"不支持的内部工具: {tool_name}")
        remaining = self._remaining_timeout()
        headers: dict[str, str] = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-Turn-Capability-Token": self._capability_token,
            "X-Deadline-Ms": str(max(100, int(remaining * 1000))),
        }
        if self._service_key:
            headers["X-Service-Key"] = self._service_key
        tp = current_traceparent()
        if tp:
            headers["traceparent"] = tp
        url = self._base_url + path

        try:
            client = self._get_or_create_client(remaining)
            try:
                resp = client.post(url, json=payload, headers=headers, timeout=remaining)
            except TypeError:
                resp = client.post(url, json=payload, headers=headers)
        except httpx.TimeoutException:
            raise JavaToolRpcError(f"工具 {tool_name} 调用超时") from None
        except httpx.HTTPError:
            raise JavaToolRpcError(f"工具 {tool_name} 内部网络不可达") from None

        if resp.status_code >= 400:
            raise JavaToolRpcError(f"工具 {tool_name} 返回异常状态 {resp.status_code}", status_code=resp.status_code)
        try:
            body = resp.json()
        except ValueError:
            raise JavaToolRpcError(f"工具 {tool_name} 返回非法 JSON", status_code=resp.status_code) from None
        if not isinstance(body, dict):
            raise JavaToolRpcError(f"工具 {tool_name} 响应体结构异常", status_code=resp.status_code)
        return body

    def _remaining_timeout(self) -> float:
        req_deadline = request_deadline_mono.get()
        if req_deadline is None:
            return self._default_timeout
        rem = req_deadline - time.monotonic()
        if rem <= 0.05:
            raise JavaToolRpcError("轮次截止时间已耗尽")
        return min(self._default_timeout, rem)
