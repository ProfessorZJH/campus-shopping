"""Small Milvus REST v2 adapter used by the isolated product index.

The application only needs a narrow subset of the Milvus client API. Keeping
that subset here lets secure deployments use the HTTPS endpoint even when the
gRPC endpoint is unavailable, while preserving the existing ProductIndex
contract and keeping transport failures free of response bodies and secrets.
"""
from __future__ import annotations

from collections.abc import Sequence
import json
import math
import re
import time
from typing import Any, Callable
from urllib.parse import urlsplit

import httpx

from .provider import (
    EndpointCircuitBreaker,
    RETRYABLE_HTTP_STATUSES,
    _CONTENT_LENGTH_RE,
    build_outbound_headers,
    has_control_chars,
)
from .provider_http import shared_ssl_context


MAX_MILVUS_REQUEST_BYTES = 16 * 1024 * 1024
MAX_MILVUS_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_MILVUS_FILTER_LENGTH = 8192
MAX_MILVUS_OUTPUT_FIELDS = 64
MAX_MILVUS_LIMIT = 16384
MAX_MILVUS_DELETE_IDS = 1000

_COLLECTION_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_REAL_HTTPX_CLIENT = httpx.Client
_FIELD_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]{0,63}$")
_FILTER_FORBIDDEN_RE = re.compile(r"(?:;|--|/\*|\*/)")
_IDEMPOTENT_READ_OPERATIONS = frozenset(
    {
        "list_collections",
        "has_collection",
        "describe_collection",
        "query",
        "search",
    }
)


class MilvusRestError(RuntimeError):
    """A redacted Milvus REST transport or API error."""


class MilvusCircuitOpenError(MilvusRestError):
    """Milvus REST 软熔断开启，防止下游持续故障耗尽检索工作线程。"""


class MilvusRestClient:
    """Adapt the Milvus REST v2 API to the methods ProductIndex uses."""

    _PATHS = {
        "list_collections": "/v2/vectordb/collections/list",
        "has_collection": "/v2/vectordb/collections/has",
        "create_collection": "/v2/vectordb/collections/create",
        "describe_collection": "/v2/vectordb/collections/describe",
        "load_collection": "/v2/vectordb/collections/load",
        "drop_collection": "/v2/vectordb/collections/drop",
        "create_index": "/v2/vectordb/indexes/create",
        "query": "/v2/vectordb/entities/query",
        "insert": "/v2/vectordb/entities/insert",
        "upsert": "/v2/vectordb/entities/upsert",
        "search": "/v2/vectordb/entities/search",
        "delete": "/v2/vectordb/entities/delete",
    }

    _CB_THRESHOLD = 3
    _CB_WINDOW_SECONDS = 30.0
    _CB_OPEN_SECONDS = 20.0
    _MAX_RETRIES = 2
    _RETRY_BASE_DELAY_SECONDS = 0.05
    _RETRY_MAX_DELAY_SECONDS = 0.5

    def __init__(
        self,
        uri: str,
        token: str,
        timeout: float = 10,
        client: httpx.Client | None = None,
        *,
        max_response_bytes: int = MAX_MILVUS_RESPONSE_BYTES,
        max_retries: int | None = None,
        retry_base_delay: float | None = None,
        cb_threshold: int | None = None,
        cb_window_seconds: float | None = None,
        cb_open_seconds: float | None = None,
        clock: Callable[[], float] | None = None,
    ):
        if not isinstance(uri, str) or not uri or not uri.isascii() or has_control_chars(uri) or any(ch.isspace() for ch in uri):
            raise ValueError("Milvus REST requires a valid endpoint and token")
        parsed_uri = urlsplit(uri)
        if (
            parsed_uri.scheme not in ("http", "https")
            or not parsed_uri.hostname
            or parsed_uri.username is not None
            or parsed_uri.password is not None
            or parsed_uri.query
            or parsed_uri.fragment
        ):
            raise ValueError("Milvus REST requires a valid endpoint and token")
        if not isinstance(token, str) or not token or not token.isascii() or has_control_chars(token):
            raise ValueError("Milvus REST requires a valid endpoint and token")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("Milvus REST timeout must be positive")
        if isinstance(max_response_bytes, bool) or not isinstance(max_response_bytes, int) or max_response_bytes < 64:
            raise ValueError("Milvus REST max_response_bytes is invalid")
        self._token = token
        self._timeout = float(timeout)
        self._max_response_bytes = int(max_response_bytes)
        self._clock = clock or time.monotonic
        self._max_retries = self._MAX_RETRIES if max_retries is None else max(0, int(max_retries))
        self._retry_base_delay = (
            self._RETRY_BASE_DELAY_SECONDS if retry_base_delay is None else max(0.0, float(retry_base_delay))
        )
        self._breaker = EndpointCircuitBreaker(
            threshold=self._CB_THRESHOLD if cb_threshold is None else cb_threshold,
            window_seconds=self._CB_WINDOW_SECONDS if cb_window_seconds is None else cb_window_seconds,
            open_seconds=self._CB_OPEN_SECONDS if cb_open_seconds is None else cb_open_seconds,
            clock=self._clock,
        )
        self._owns_client = client is None
        if client is not None:
            self._client = client
        else:
            client_kwargs: dict[str, Any] = {
                "base_url": uri.rstrip("/"),
                "timeout": self._timeout,
                "trust_env": False,
                "follow_redirects": False,
                "limits": httpx.Limits(max_connections=32, max_keepalive_connections=16),
            }
            if httpx.Client is _REAL_HTTPX_CLIENT:
                client_kwargs["verify"] = shared_ssl_context()
            self._client = httpx.Client(**client_kwargs)

    def reset_circuit_breaker(self) -> None:
        self._breaker.reset()

    def circuit_breaker_snapshot(self) -> dict[str, Any]:
        return self._breaker.snapshot()

    def _backoff_if_budget_allows(self, attempt: int, max_retries: int, deadline: float) -> bool:
        if attempt >= max_retries:
            return False
        remaining = deadline - self._clock()
        delay = min(self._retry_base_delay * (2 ** attempt), self._RETRY_MAX_DELAY_SECONDS)
        if remaining - delay <= 0.02:
            return False
        if delay > 0:
            time.sleep(delay)
        return (deadline - self._clock()) > 0.01

    def _read_bounded_json(
        self,
        path: str,
        payload: dict[str, Any],
        headers: dict[str, str],
        remaining: float,
        deadline: float,
    ) -> dict[str, Any]:
        req_kwargs: dict[str, Any] = {"json": payload, "headers": headers}
        if isinstance(self._client, _REAL_HTTPX_CLIENT):
            req_kwargs["timeout"] = httpx.Timeout(min(self._timeout, max(0.05, remaining)), read=max(0.05, remaining))
        with self._client.stream("POST", path, **req_kwargs) as response:
            response.raise_for_status()
            resp_headers = getattr(response, "headers", None)
            if resp_headers is not None:
                encoding = resp_headers.get("content-encoding", "identity").strip().lower()
                if encoding not in ("", "identity"):
                    raise MilvusRestError("Milvus REST returned unsupported content encoding")
                length = resp_headers.get("content-length")
                if length is not None and (
                    not _CONTENT_LENGTH_RE.fullmatch(length.strip())
                    or int(length.strip()) > self._max_response_bytes
                ):
                    raise MilvusRestError("Milvus REST response exceeded size limit")
            data = bytearray()
            for part in response.iter_bytes(chunk_size=65536):
                if self._clock() >= deadline:
                    raise httpx.ReadTimeout("deadline exceeded")
                if len(part) > self._max_response_bytes - len(data):
                    raise MilvusRestError("Milvus REST response exceeded size limit")
                data.extend(part)
        try:
            body = json.loads(data)
        except (TypeError, ValueError):
            raise MilvusRestError("Milvus REST returned invalid JSON") from None
        if not isinstance(body, dict):
            raise MilvusRestError("Milvus REST returned invalid JSON")
        return body

    def _post(self, operation: str, payload: dict[str, Any]) -> Any:
        if operation not in self._PATHS:
            raise ValueError("Unsupported Milvus REST operation")
        try:
            raw_size = len(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8"))
        except (TypeError, ValueError):
            raise ValueError("Milvus REST request payload is not serializable") from None
        if raw_size > MAX_MILVUS_REQUEST_BYTES:
            raise ValueError("Milvus REST request payload exceeded size limit")
        try:
            headers = build_outbound_headers(
                self._token,
                extra={"Content-Type": "application/json", "Accept-Encoding": "identity"},
            )
        except ValueError:
            raise MilvusRestError("Milvus REST request headers invalid") from None

        is_probe, cb_gen = self._breaker.acquire_ticket(lambda: MilvusCircuitOpenError("Milvus REST circuit breaker is open"))
        recorded_outcome = False
        # 仅对严格只读幂等操作开启有限次指数退避重试；写入/删改操作绝不盲目重试。
        max_retries = self._max_retries if operation in _IDEMPOTENT_READ_OPERATIONS else 0
        deadline = self._clock() + self._timeout
        path = self._PATHS[operation]
        attempt = 0

        try:
            while True:
                remaining = deadline - self._clock()
                if remaining <= 0:
                    self._breaker.record_failure(is_probe=is_probe, generation=cb_gen)
                    recorded_outcome = True
                    raise MilvusRestError("Milvus REST request timed out") from None
                try:
                    body = self._read_bounded_json(path, payload, headers, remaining, deadline)
                    break
                except MilvusRestError:
                    raise
                except httpx.HTTPStatusError as exc:
                    raw_status = getattr(getattr(exc, "response", None), "status_code", None)
                    status = int(raw_status) if isinstance(raw_status, int) and 100 <= raw_status <= 599 else 502
                    if status in RETRYABLE_HTTP_STATUSES and self._backoff_if_budget_allows(attempt, max_retries, deadline):
                        attempt += 1
                        continue
                    if status == 429 or status >= 500:
                        self._breaker.record_failure(is_probe=is_probe, generation=cb_gen)
                        recorded_outcome = True
                    raise MilvusRestError(f"Milvus REST returned HTTP {status}") from None
                except httpx.TransportError:
                    if self._backoff_if_budget_allows(attempt, max_retries, deadline):
                        attempt += 1
                        continue
                    self._breaker.record_failure(is_probe=is_probe, generation=cb_gen)
                    recorded_outcome = True
                    raise MilvusRestError("Milvus REST transport failed") from None
                except httpx.HTTPError:
                    self._breaker.record_failure(is_probe=is_probe, generation=cb_gen)
                    recorded_outcome = True
                    raise MilvusRestError("Milvus REST request failed") from None

            if body.get("code") != 0:
                raise MilvusRestError("Milvus REST request rejected")
            self._breaker.record_success(is_probe=is_probe, generation=cb_gen)
            recorded_outcome = True
            return body.get("data")
        finally:
            if not recorded_outcome:
                self._breaker.release_probe(is_probe=is_probe, generation=cb_gen)

    @staticmethod
    def _validate_collection_name(collection_name: str) -> str:
        if not isinstance(collection_name, str) or not _COLLECTION_NAME_RE.fullmatch(collection_name):
            raise ValueError("Milvus collection name is invalid")
        return collection_name

    @staticmethod
    def _validate_field_name(field_name: str, label: str = "field") -> str:
        if not isinstance(field_name, str) or not _FIELD_NAME_RE.fullmatch(field_name):
            raise ValueError(f"Milvus {label} name is invalid")
        return field_name

    @classmethod
    def _validate_output_fields(cls, output_fields: Sequence[str] | None) -> list[str]:
        if output_fields is None:
            return []
        if isinstance(output_fields, (str, bytes, bytearray)) or not isinstance(output_fields, Sequence):
            raise ValueError("Milvus output_fields must be a sequence of field names")
        fields = list(output_fields)
        if len(fields) > MAX_MILVUS_OUTPUT_FIELDS:
            raise ValueError("Milvus output_fields exceeds limit")
        return [cls._validate_field_name(field, "output field") for field in fields]

    @staticmethod
    def _sanitize_filter(expr: str) -> str:
        if not isinstance(expr, str):
            raise ValueError("Milvus filter must be a string")
        if not expr:
            return ""
        if len(expr) > MAX_MILVUS_FILTER_LENGTH or has_control_chars(expr) or _FILTER_FORBIDDEN_RE.search(expr):
            raise ValueError("Milvus filter expression is invalid")
        return expr

    @staticmethod
    def _validate_limit(limit: int) -> int:
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= MAX_MILVUS_LIMIT:
            raise ValueError("Milvus limit must be a positive integer within bounds")
        return limit

    @classmethod
    def _collection_payload(cls, collection_name: str) -> dict[str, str]:
        return {"collectionName": cls._validate_collection_name(collection_name)}

    def list_collections(self) -> list[str]:
        data = self._post("list_collections", {})
        return list(data or [])

    def has_collection(self, collection_name: str) -> bool:
        data = self._post("has_collection", self._collection_payload(collection_name))
        return bool(isinstance(data, dict) and data.get("has"))

    def create_collection(
        self,
        collection_name: str,
        dimension: int,
        id_type: str = "string",
        max_length: int = 64,
        metric_type: str = "COSINE",
        auto_id: bool = False,
        **kwargs: Any,
    ) -> Any:
        name = self._validate_collection_name(collection_name)
        if isinstance(dimension, bool) or not isinstance(dimension, int) or dimension <= 0 or dimension > 8192:
            raise ValueError("Milvus vector dimension must be positive")
        primary_field = self._validate_field_name(kwargs.get("primary_field_name", "id"), "primary field")
        vector_field = self._validate_field_name(kwargs.get("vector_field_name", "vector"), "vector field")
        if not isinstance(metric_type, str) or not re.fullmatch(r"[A-Z0-9_]{1,32}", metric_type):
            raise ValueError("Milvus metric_type is invalid")
        id_kind = str(id_type).lower().replace("_", "")
        normalized_id_type = {"string": "VarChar", "varchar": "VarChar", "int64": "Int64"}.get(id_kind)
        if normalized_id_type is None:
            raise ValueError("Milvus id_type is invalid")
        params: dict[str, Any] = {}
        if normalized_id_type == "VarChar":
            if isinstance(max_length, bool) or not isinstance(max_length, int) or not 1 <= max_length <= 65535:
                raise ValueError("Milvus max_length is invalid")
            params["max_length"] = int(max_length)
        payload: dict[str, Any] = {
            "collectionName": name,
            "dimension": dimension,
            "idType": normalized_id_type,
            "primaryFieldName": primary_field,
            "vectorFieldName": vector_field,
            "metricType": metric_type,
            "autoId": bool(auto_id),
            "params": params,
        }
        if kwargs.get("index_params") is not None:
            payload["indexParams"] = kwargs["index_params"]
        return self._post("create_collection", payload)

    def create_index(self, collection_name: str, index_params: Sequence[dict[str, Any]]) -> Any:
        payload = {
            "collectionName": self._validate_collection_name(collection_name),
            "indexParams": list(index_params),
        }
        return self._post("create_index", payload)

    def describe_collection(self, collection_name: str) -> dict[str, Any]:
        data = self._post("describe_collection", self._collection_payload(collection_name))
        if not isinstance(data, dict):
            return {}
        fields = data.get("fields")
        if isinstance(fields, list):
            normalized_fields = []
            for field in fields:
                if not isinstance(field, dict):
                    normalized_fields.append(field)
                    continue
                normalized = dict(field)
                params = normalized.get("params")
                if isinstance(params, list):
                    normalized["params"] = {
                        item.get("key"): item.get("value")
                        for item in params
                        if isinstance(item, dict) and item.get("key") is not None
                    }
                normalized_fields.append(normalized)
            data = dict(data)
            data["fields"] = normalized_fields
        return data

    def load_collection(self, collection_name: str) -> Any:
        return self._post("load_collection", self._collection_payload(collection_name))

    def query(
        self,
        collection_name: str,
        filter: str = "",
        output_fields: Sequence[str] | None = None,
        limit: int = 100,
        **kwargs: Any,
    ) -> list[dict[str, Any]]:
        payload: dict[str, Any] = self._collection_payload(collection_name)
        payload.update(
            {
                "filter": self._sanitize_filter(filter),
                "outputFields": self._validate_output_fields(output_fields),
                "limit": self._validate_limit(limit),
            }
        )
        if kwargs.get("consistency_level") is not None:
            level = kwargs["consistency_level"]
            if not isinstance(level, str) or not re.fullmatch(r"[A-Za-z]{1,32}", level):
                raise ValueError("Milvus consistency_level is invalid")
            payload["consistencyLevel"] = level
        data = self._post("query", payload)
        return list(data or [])

    def insert(self, collection_name: str, data: Sequence[dict[str, Any]], **kwargs: Any) -> Any:
        if isinstance(data, (str, bytes, bytearray)) or not isinstance(data, Sequence):
            raise ValueError("Milvus insert data must be a sequence")
        payload = self._collection_payload(collection_name)
        payload["data"] = list(data)
        return self._post("insert", payload)

    def upsert(self, collection_name: str, data: Sequence[dict[str, Any]], **kwargs: Any) -> Any:
        if isinstance(data, (str, bytes, bytearray)) or not isinstance(data, Sequence):
            raise ValueError("Milvus upsert data must be a sequence")
        payload = self._collection_payload(collection_name)
        payload["data"] = list(data)
        return self._post("upsert", payload)

    def search(
        self,
        collection_name: str,
        data: Sequence[Sequence[float]],
        filter: str = "",
        limit: int = 10,
        output_fields: Sequence[str] | None = None,
        consistency_level: str | None = None,
        metric_type: str = "COSINE",
        **kwargs: Any,
    ) -> list[list[dict[str, Any]]]:
        anns_field = self._validate_field_name(kwargs.get("anns_field", "vector"), "anns field")
        clean_filter = self._sanitize_filter(filter)
        clean_fields = self._validate_output_fields(output_fields)
        clean_limit = self._validate_limit(limit)
        if not isinstance(metric_type, str) or not re.fullmatch(r"[A-Z0-9_]{1,32}", metric_type):
            raise ValueError("Milvus metric_type is invalid")
        if isinstance(data, (str, bytes, bytearray)) or not isinstance(data, Sequence) or not data:
            raise ValueError("Milvus search data must be a non-empty vector sequence")
        vectors: list[list[float]] = []
        for vector in data:
            if isinstance(vector, (str, bytes, bytearray)) or not isinstance(vector, Sequence) or not vector:
                raise ValueError("Milvus search vector is invalid")
            cleaned_vec: list[float] = []
            for value in vector:
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                    raise ValueError("Milvus search vector contains invalid number")
                cleaned_vec.append(float(value))
            vectors.append(cleaned_vec)
        payload: dict[str, Any] = {
            "collectionName": self._validate_collection_name(collection_name),
            "data": vectors,
            "annsField": anns_field,
            "limit": clean_limit,
            "outputFields": clean_fields,
            "searchParams": kwargs.get("search_params", {"metricType": metric_type, "params": {}}),
        }
        if clean_filter:
            payload["filter"] = clean_filter
        if consistency_level is not None:
            if not isinstance(consistency_level, str) or not re.fullmatch(r"[A-Za-z]{1,32}", consistency_level):
                raise ValueError("Milvus consistency_level is invalid")
            payload["consistencyLevel"] = consistency_level
        result = self._post("search", payload)
        if not isinstance(result, list):
            return [[]]
        if result and isinstance(result[0], list):
            return result
        return [result]

    @staticmethod
    def _ids_filter(ids: Sequence[str]) -> str:
        if isinstance(ids, (str, bytes, bytearray)) or not isinstance(ids, Sequence):
            raise ValueError("Milvus delete requires a sequence of valid ids")
        values = list(dict.fromkeys(ids))
        if (
            not values
            or len(values) > MAX_MILVUS_DELETE_IDS
            or any(not isinstance(value, str) or not value or len(value) > 128 or has_control_chars(value) for value in values)
        ):
            raise ValueError("Milvus delete requires at least one valid id")
        return "id in " + json.dumps(values, ensure_ascii=False, separators=(",", ":"))

    def delete(
        self,
        collection_name: str,
        ids: Sequence[str] | None = None,
        filter: str = "",
        **kwargs: Any,
    ) -> Any:
        if ids is not None:
            clean_filter = self._ids_filter(ids)
        else:
            clean_filter = self._sanitize_filter(filter)
        if not clean_filter:
            raise ValueError("Milvus delete requires ids or a filter")
        payload = self._collection_payload(collection_name)
        payload["filter"] = clean_filter
        return self._post("delete", payload)

    def drop_collection(self, collection_name: str) -> Any:
        return self._post("drop_collection", self._collection_payload(collection_name))

    def get_server_version(self) -> str:
        """Return the protocol identifier; REST v2 exposes no server version here."""
        return "rest-v2"

    def close(self) -> None:
        if self._owns_client:
            try:
                self._client.close()
            except Exception:
                pass

    def __enter__(self) -> MilvusRestClient:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()

