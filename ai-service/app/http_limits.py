"""先限制实际读取字节与总截止时间再解析JSON；统一委托给 provider_http.read_bounded_json。"""
from .provider_http import read_bounded_json


def bounded_json(client, method, url, *, limit, headers=None, deadline=None, clock=None, **kwargs):
    return read_bounded_json(
        client,
        method,
        url,
        limit=limit,
        headers=headers,
        deadline=deadline,
        clock=clock,
        **kwargs,
    )
