"""Isolated semantic product index. Only Java supplies public catalog facts; Milvus is not the source of price/stock truth."""
from __future__ import annotations
import hashlib,json,threading
from .config import Settings
from .observability import observed
from .retrieval import Provider

class ProductIndex:
    def __init__(self,settings: Settings,provider: Provider,client=None):
        self.settings=settings
        self.provider=provider
        self._client=client
        self._meta_lock=threading.Lock()
        # 仅缓存已确认存在且维度已核验的 (client_id, collection)，异常或切换 client 自动失效。
        self._verified_collections: dict[tuple[int, str], int | None] = {}

    @property
    def enabled(self):
        return bool(self.settings.milvus_uri and self.settings.embedding_key)

    def _connect(self):
        if self._client is None:
            transport = getattr(self.settings, 'milvus_transport', 'auto')
            use_rest = transport == 'rest' or (transport == 'auto' and self.settings.milvus_uri.startswith('https://'))
            if use_rest:
                from .milvus_rest import MilvusRestClient
                self._client = MilvusRestClient(
                    uri=self.settings.milvus_uri,
                    token=self.settings.milvus_token,
                    timeout=10,
                )
            else:
                from pymilvus import MilvusClient  # imported only for Milvus deployments
                self._client=MilvusClient(uri=self.settings.milvus_uri,token=self.settings.milvus_token,timeout=10)
        return self._client

    def _has_collection_cached(self, client, name: str) -> bool:
        key = (id(client), name)
        with self._meta_lock:
            if key in self._verified_collections:
                return True
        exists = bool(client.has_collection(collection_name=name))
        if exists:
            with self._meta_lock:
                self._verified_collections.setdefault(key, None)
        return exists

    def _invalidate_collection_cache(self, client, name: str) -> None:
        with self._meta_lock:
            self._verified_collections.pop((id(client), name), None)

    def _collection(self,dimension: int):
        client=self._connect(); name=self.settings.product_collection
        key=(id(client), name)
        with self._meta_lock:
            if self._verified_collections.get(key) == dimension:
                return
        if not self._has_collection_cached(client, name):
            client.create_collection(collection_name=name,dimension=dimension,id_type="string",max_length=64,
                                     metric_type="COSINE",auto_id=False)
            with self._meta_lock:
                self._verified_collections[key] = dimension
        else:
            desc=client.describe_collection(collection_name=name)
            vector=next((f for f in desc.get('fields',[]) if f.get('name')=='vector'),None)
            params=(vector or {}).get('params') or {}
            declared=params.get('dim') or params.get('dimension')
            if declared and int(declared)!=dimension:
                raise ValueError('商品集合维度与当前 embedding 模型不一致，请新建版本化集合')
            with self._meta_lock:
                self._verified_collections[key] = dimension

    @staticmethod
    def _doc(product):
        specs=' '.join(product['specs'])
        return ('商品 '+product['title']+' 类目 '+product['categoryCode']+' 规格 '+specs+' '+product['description'][:800])[:1800]

    def upsert(self,products: list[dict]) -> dict:
        if not self.enabled:return {'indexed':0,'unchanged':0,'mode':'DISABLED'}
        if not products:return {'indexed':0,'unchanged':0,'mode':'MILVUS'}
        ids=[p['productId'] for p in products]
        if len(set(ids))!=len(ids):raise ValueError('商品 ID 重复')
        return self._upsert_observed(products, ids)

    @observed('product.index')
    def _upsert_observed(self, products: list[dict], ids: list[str]) -> dict:
        client=self._connect();collection=self.settings.product_collection
        fingerprints={p['productId']:hashlib.sha256((self.provider.model_tag+'\0'+self._doc(p)).encode()).hexdigest() for p in products}
        existing={}
        try:
            if self._has_collection_cached(client, collection):
                for item in client.query(collection_name=collection,filter='id in '+json.dumps(ids),
                                         output_fields=['id','fingerprint','model'],limit=max(1,len(ids))):
                    existing[item['id']]=item
            changed=[p for p in products if not (existing.get(p['productId'],{}).get('fingerprint')==fingerprints[p['productId']]
                                                and existing[p['productId']].get('model')==self.provider.model_tag)]
            if not changed:return {'indexed':0,'unchanged':len(products),'mode':'MILVUS'}
            vectors=self.provider.embed([self._doc(p) for p in changed],input_type='passage')
            self._collection(len(vectors[0]))
            data=[{'id':p['productId'],'vector':vector,'model':self.provider.model_tag,
                   'fingerprint':fingerprints[p['productId']]} for p,vector in zip(changed,vectors)]
            client.upsert(collection_name=collection,data=data)
            return {'indexed':len(changed),'unchanged':len(products)-len(changed),'mode':'MILVUS'}
        except Exception:
            self._invalidate_collection_cache(client, collection)
            raise

    def search(self,query: str,limit: int=80) -> dict:
        if not self.enabled:return {'productIds':[],'mode':'DISABLED'}
        return self._search_observed(query, limit)

    @observed('product.search')
    def _search_observed(self, query: str, limit: int) -> dict:
        client=self._connect();collection=self.settings.product_collection
        try:
            if not self._has_collection_cached(client, collection):return {'productIds':[],'mode':'EMPTY_INDEX'}
            vector=self.provider.embed([query],input_type='query')[0]
            hits=client.search(collection_name=collection,data=[vector],filter='model == '+json.dumps(self.provider.model_tag),
                               limit=limit,output_fields=[],consistency_level='Strong')
            ids=[str(hit['id']) for hit in hits[0] if hit.get('id')]
            ids=list(dict.fromkeys(ids))[:limit]
            return {'productIds':ids,'productRanks':{value:index+1 for index,value in enumerate(ids)},'mode':'MILVUS'}
        except Exception:
            self._invalidate_collection_cache(client, collection)
            raise

    def delete(self,product_ids: list[str]) -> dict:
        """删除 Java 从实时目录中确认不再公开的 ID，不接受客户端商品事实。"""
        if not 1 <= len(product_ids) <= 100 or any(not isinstance(value, str) or not 1 <= len(value) <= 64 for value in product_ids):
            raise ValueError('商品 ID 列表无效')
        if not self.enabled:return {'deleted':0,'mode':'DISABLED'}
        return self._delete_observed(product_ids)

    @observed('product.delete')
    def _delete_observed(self, product_ids: list[str]) -> dict:
        client = self._connect(); collection = self.settings.product_collection
        try:
            if not self._has_collection_cached(client, collection):
                return {'deleted':0,'mode':'EMPTY_INDEX'}
            client.delete(collection_name=collection, ids=list(dict.fromkeys(product_ids)))
            return {'deleted':len(set(product_ids)),'mode':'MILVUS'}
        except Exception:
            self._invalidate_collection_cache(client, collection)
            raise
