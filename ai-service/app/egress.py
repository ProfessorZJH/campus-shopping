"""外发最小化与元数据审计；不记录正文、问题、密钥或完整地址。"""
import json
import re
from urllib.parse import urlsplit
from .observability import logger, request_id


PII_PATTERN = re.compile(
    r'(?<!\d)(?:\+?86[\s-]?)?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)'
    r'|(?<!\d)0\d{2,3}-\d{7,8}(?!\d)'
    r'|(?<!\d)\d{17}[\dXx](?!\d)'
    r'|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}'
)


def redact_pii(text: str) -> str:
    return PII_PATTERN.sub('[已脱敏]', text)


_EXEMPT_ID_KEYS = frozenset({'skuId', 'merchantId', 'documentId', 'chunkId', 'tool_call_id', 'id'})
_DEFAULT_MAX_STR_LEN = 2000
_AGENT_STRUCTURED_MAX_STR_LEN = 16000


def minimized(value, key='', _max_len: int = _DEFAULT_MAX_STR_LEN):
    if isinstance(value, dict):
        is_agent_structured_msg = value.get('role') in ('system', 'tool')
        out = {}
        for k, v in value.items():
            child_limit = (
                _AGENT_STRUCTURED_MAX_STR_LEN
                if ((is_agent_structured_msg and k == 'content') or k == 'arguments')
                else _max_len
            )
            out[k] = minimized(v, k, child_limit)
        return out
    if isinstance(value, list):
        return [minimized(v, key, _max_len) for v in value]
    if isinstance(value, str) and key not in _EXEMPT_ID_KEYS:
        value = redact_pii(value)
        return value[:_max_len]
    return value


def audit(url, purpose, records, payload):
    provider = urlsplit(url).hostname or 'configured-provider'
    size = len(json.dumps(payload, ensure_ascii=False).encode('utf-8'))
    logger.info('ai_egress provider=%s purpose=%s records=%d bytes=%d request_id=%s',
                provider, purpose, records, size, request_id.get())
