"""仅检测私有 Embedding / 双模式向量后端连通性，不写入向量库，也不输出密码、token 或商品数据。"""
from __future__ import annotations

import json

from .config import Settings
from .product_index import ProductIndex
from .retrieval import Provider


def main() -> int:
    s = Settings.from_env()
    s.validate()
    provider = Provider(s)
    product = ProductIndex(s, provider)
    try:
        if s.vector_backend == "exact":
            vector = provider.embed(["校园商城 无糖茶饮"], input_type="query")[0]
            storage_ok = product.runtime.source.ping()
            if not storage_ok:
                print("UNAVAILABLE: 只读向量数据源不可用")
                return 1
            print(
                json.dumps(
                    {
                        "status": "REACHABLE",
                        "vectorBackend": "exact",
                        "storage": product.runtime.source.storage_kind,
                        "embeddingDimension": len(vector),
                    },
                    ensure_ascii=False,
                )
            )
            return 0

        if not (s.milvus_uri and s.milvus_token and s.embedding_key):
            print("NOT_CONFIGURED: VECTOR_BACKEND=milvus 需同时配置 Embedding 与安全 Milvus 连接")
            return 2
        vector = provider.embed(["校园商城 无糖茶饮"], input_type="query")[0]
        client = product._connect()
        col = product.resolved_physical_product_collection()
        exists = client.has_collection(collection_name=col)
        print(
            json.dumps(
                {
                    "status": "REACHABLE",
                    "vectorBackend": "milvus",
                    "productCollection": col,
                    "embeddingDimension": len(vector),
                    "productCollectionExists": bool(exists),
                },
                ensure_ascii=False,
            )
        )
        return 0
    except Exception:
        print("UNAVAILABLE: 模型或向量库不可用，请在私有环境检查网络、模型授权与 TLS 配置")
        return 1
    finally:
        provider.close()


if __name__ == "__main__":
    raise SystemExit(main())
