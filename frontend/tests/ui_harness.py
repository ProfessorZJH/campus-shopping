#!/usr/bin/env python3
"""浏览器契约测试共享夹具与显式 API 替身（由原分散脚本抽离，供 5 个套组复用）。"""
import base64
import copy
import json
import os
import re
import shutil
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import expect

from browser_transport import add_campus_bundle, add_campus_styles, close_browser, close_page, evidence_dir, evidence_path, track_bindings

ROOT = Path(__file__).resolve().parents[2]
UI = ROOT / 'frontend'
NOW = datetime.now(timezone.utc).isoformat()
DEADLINE = (datetime.now(timezone.utc) + timedelta(minutes=15)).isoformat()
ERRORS = []

IMAGE_URL=re.compile(r'/media/(?:[a-f0-9-]+|qiniu/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.png')


def image_fields(body):
    values=body.get('imageUrls')
    if values is None:values=[body['imageUrl']] if body.get('imageUrl') else []
    assert isinstance(values,list) and len(values)<=8 and len(set(values))==len(values)
    assert all(isinstance(url,str) and IMAGE_URL.fullmatch(url) for url in values)
    return {'imageUrl':values[0] if values else '',
            # provider 跟随真实存储命名空间：QINIU 独立 /media/qiniu/，其余为历史 LOCAL。
            'images':[{'imageId':f'image-{i}','url':url,'provider':'QINIU' if url.startswith('/media/qiniu/') else 'LOCAL','sortOrder':i} for i,url in enumerate(values)]}


class BackendContractDouble:
    def __init__(self):
        self.logged=False; self.csrf='fixture-token-0';self.writes=[];self.unhandled=[];self.uploaded_images=[]
        self.user={'userId':'u1','username':'student001','displayName':'测试同学','status':'ACTIVE'}
        self.shops=[{'merchantId':'m1','name':'林间文具铺（测试）','category':'文具','status':'ACTIVE','storeId':'s1','storeName':'图书馆店','location':'图书馆一层东侧'}, {'merchantId':'m2','name':'鲜果小站（测试）','category':'水果','status':'ACTIVE','storeId':'s2','storeName':'生活区店','location':'生活区A座'}]
        self.categories=[{'code':'stationery','name':'文具图书','active':True},{'code':'fruit','name':'水果生鲜','active':True},{'code':'food','name':'食品饮料','active':True},{'code':'daily','name':'日用百货','active':True}]
        self.products=[{'productId':'p'+str(n),'merchantId':'m1' if n<4 else 'm2','storeId':'s1' if n<4 else 's2','title':title,'description':'用于前端契约测试的商品资料，不是实际交易数据。','categoryCode':'stationery' if n<4 else 'fruit','imageUrl':'','status':'PUBLISHED','version':1,'skus':[{'skuId':'sku'+str(n),'specKey':'标准装','priceCent':price,'status':'ACTIVE','quoteVersion':1,'available':30}]} for n,(title,price) in enumerate([('书写顺滑中性笔',1200),('轻量空白笔记本',1800),('考试文具套装',2500),('便携铅笔收纳袋',1500),('当季新鲜苹果',800),('阳光甜橙',1000)])]
        self.cart=[];self.orders=[];self.applications=[{'applicationId':'a1','merchantName':'校园烘焙屋（待审测试）','category':'食品','contactName':'测试申请人','contactPhone':'10000000000','storeName':'西区小店','location':'西区教学楼一层','status':'SUBMITTED','rejectionReason':None,'merchantId':None}]
        self.members=[{'merchantId':'m1','userId':'u1','role':'OWNER','status':'ACTIVE'},{'merchantId':'m1','userId':'u2','role':'CLERK','status':'ACTIVE'}]
        self.bases=[];self.docs=[];self.conversations=[];self.messages=[];self.proposals=[];self.doc_uploads=[]
        self.favorites=set();self.reviews={}
    def data(self,value=None,code='0000',info='成功'):
        return {'code':code,'info':info,'data':value}
    def handle(self,route):
        request=route.request;u=urlparse(request.url);path=u.path.removeprefix('/api/v1');method=request.method;q=parse_qs(u.query)
        body=request.post_data_json if request.post_data else {}
        status=200;data=None;code='0000';info='成功'
        if method=='GET' and path.endswith('/page'):
            # Explicit contract double for new paged endpoints; no Java/MySQL involved.
            if path=='/merchants/public/page':source=[x for x in self.shops if x['status']=='ACTIVE']
            elif path=='/admin/merchants/page':source=self.shops
            elif path=='/products/page':source=[x for x in self.products if x['status']=='PUBLISHED' and (not q.get('merchantId') or x['merchantId']==q['merchantId'][0]) and (not q.get('q') or q['q'][0].lower() in x['title'].lower()) and (not q.get('category') or x['categoryCode']==q['category'][0])]
            elif path=='/admin/products/page':source=[x for x in self.products if not q.get('q') or q['q'][0].lower() in x['title'].lower()]
            elif re.fullmatch(r'/merchants/[^/]+/products/page',path):
                mid=path.split('/')[2];source=[x for x in self.products if x['merchantId']==mid and (not q.get('q') or q['q'][0].lower() in x['title'].lower()) and (not q.get('category') or x['categoryCode']==q['category'][0]) and (not q.get('status') or x['status']==q['status'][0])]
            elif path=='/orders/page':source=self.orders
            elif path=='/admin/orders/page':source=self.orders
            elif re.fullmatch(r'/merchants/[^/]+/orders/page',path):source=[x for x in self.orders if x['merchantId']==path.split('/')[2]]
            elif path in ('/admin/merchant-applications/page','/merchant-applications/mine/page'):source=self.applications
            elif path=='/admin/aftersales/page':source=[]
            elif re.fullmatch(r'/merchants/[^/]+/aftersales/page',path):source=[]
            elif re.fullmatch(r'/merchants/[^/]+/stocks/page',path):source=[{'skuId':x['skus'][0]['skuId'],'storeId':'s1','onHand':30,'reserved':0,'available':30,'version':0} for x in self.products if x['merchantId']==path.split('/')[2]]
            elif re.fullmatch(r'/merchants/[^/]+/stock-movements/page',path):source=[{'id':'mv1','skuId':'sku0','type':'REPLENISH','quantity':10,'createdAt':NOW}]
            elif re.fullmatch(r'/knowledge/bases/[^/]+/documents/page',path):source=[x for x in self.docs if x.get('baseId')==path.split('/')[3]]
            else:source=None
            if source is not None:
                if q.get('state'):source=[x for x in source if x.get('status')==q['state'][0]]
                page=max(1,int(q.get('page',['1'])[0]));size=max(1,int(q.get('size',['20'])[0]));total=len(source)
                source=source[(page-1)*size:page*size]
                data={'items':source,'page':page,'size':size,'total':total,'hasNext':page*size<total}
                route.fulfill(status=200,content_type='application/json',body=json.dumps(self.data(data),ensure_ascii=False));return
        if method=='GET' and re.fullmatch(r'/merchants/public/[^/]+',path):
            shop=next((x for x in self.shops if x['merchantId']==path.split('/')[-1] and x['status']=='ACTIVE'),None)
            route.fulfill(status=200,content_type='application/json',body=json.dumps(self.data(shop),ensure_ascii=False));return
        if method=='POST' and re.fullmatch(r'/merchants/[^/]+/products/[^/]+/skus',path):
            if request.headers.get('x-csrf-token')!=self.csrf:
                route.fulfill(status=403,json=self.data(None,'A0005','安全令牌错误'));return
            self.writes.append({'path':path,'method':method,'csrf':True,'hasIdempotency':False})
            product=next(x for x in self.products if x['productId']==path.split('/')[4]);product['skus'].append({'skuId':'new-sku-'+str(len(product['skus'])),'specKey':body['specKey'],'priceCent':body['priceCent'],'status':'ACTIVE','quoteVersion':product['version']+1,'available':0});product['version']+=1
            route.fulfill(status=200,content_type='application/json',body=json.dumps(self.data(product),ensure_ascii=False));return
        if method!='GET':
            self.writes.append({'path':path,'method':method,'csrf':bool(request.headers.get('x-csrf-token')),'hasIdempotency':bool(request.headers.get('idempotency-key'))})
            if request.headers.get('x-csrf-token')!=self.csrf:
                route.fulfill(status=403,json=self.data(None,'A0005','安全令牌错误'));return
        if path=='/auth/csrf':data={'headerName':'X-CSRF-TOKEN','token':self.csrf}
        elif path=='/auth/me':
            if self.logged:data=self.user
            else:status=401;code='A0004';info='请先登录'
        elif path=='/auth/register':data={'userId':'registered'}
        elif path=='/auth/login':
            if body.get('password')=='wrong':status=401;code='A0002';info='用户名或密码错误'
            else:self.logged=True;self.csrf='fixture-token-1';data=self.user
        elif path=='/auth/logout':self.logged=False;self.csrf='fixture-token-2'
        elif path=='/workspace':
            grants={'OWNER':['dashboard.read','product.read','product.write','stock.read','stock.replenish','order.read','order.prepare','pickup.verify','aftersale.read','aftersale.review','knowledge.read','knowledge.manage','team.manage','store.manage','role.manage'],
                    'CLERK':['product.read','stock.read','stock.replenish','order.read','order.prepare','pickup.verify']}
            data={'platformAdmin':True,'memberships':self.members,'merchantPermissions':{m['merchantId']:grants.get(m['role'],[]) for m in self.members if m['status']=='ACTIVE' and m['userId']==self.user['userId']},'merchants':[s for s in self.shops if s['merchantId'] in {m['merchantId'] for m in self.members if m['userId']==self.user['userId'] and m['status']=='ACTIVE'}]}
        elif path=='/categories':data=self.categories
        elif path=='/discovery/home':
            pub=[p for p in self.products if p['status']=='PUBLISHED']
            data={'hotKeywords':['乌龙茶','泡面','纯牛奶','中性笔','抽纸'],'hotProducts':pub[:4],'recommendedProducts':pub[:4],'recentProducts':pub[:2] if self.logged else [],'favoriteProductIds':sorted(self.favorites) if self.logged else []}
        elif path=='/favorites':
            data=[p for p in self.products if p['productId'] in self.favorites]
        elif path=='/merchants/public':data=self.shops
        elif path=='/products':
            data=[p for p in self.products if p['status']=='PUBLISHED' and (not q.get('q') or q['q'][0] in p['title']) and (not q.get('category') or q['category'][0]==p['categoryCode'])]
        elif re.fullmatch('/products/[^/]+/reviews',path):
            pid=path.split('/')[2];rev_list=self.reviews.get(pid,[])
            avg=round(sum(r['rating'] for r in rev_list)/len(rev_list),1) if rev_list else 0.0
            data={'productId':pid,'averageRating':avg,'totalCount':len(rev_list),'items':rev_list}
        elif re.fullmatch('/products/[^/]+/recommendations',path):
            pid=path.split('/')[2];others=[p for p in self.products if p['status']=='PUBLISHED' and p['productId']!=pid][:4]
            data={'boughtTogether':others,'sameStoreHot':others}
        elif re.fullmatch('/products/[^/]+/favorite',path):
            pid=path.split('/')[2]
            if method=='GET':data={'productId':pid,'favorited':pid in self.favorites}
            elif method=='POST':self.favorites.add(pid);data={'productId':pid,'favorited':True}
            else:self.favorites.discard(pid);data={'productId':pid,'favorited':False}
        elif re.fullmatch('/products/[^/]+',path):data=next(p for p in self.products if p['productId']==path.split('/')[-1])
        elif path=='/cart':
            if method in ('POST','PUT'):
                sku=body['skuId'];p=next(p for p in self.products if p['skus'][0]['skuId']==sku);s=p['skus'][0]
                old=next((x['quantity'] for x in self.cart if x['skuId']==sku),0)
                quantity=body['quantity']+(old if method=='POST' else 0)
                item={'merchantId':p['merchantId'],'skuId':sku,'title':p['title'],'specKey':s['specKey'],'priceCent':s['priceCent'],'quoteVersion':s['quoteVersion'],'quantity':quantity,'available':30,'sellable':True}
                self.cart=[x for x in self.cart if x['skuId']!=sku]+[item]
            data=self.cart if method=='GET' else None
        elif path.startswith('/cart/'):
            self.cart=[x for x in self.cart if x['skuId']!=path.split('/')[-1]]
        elif path=='/orders':
            if method=='POST':
                items=[{'skuId':x['skuId'],'title':next(p['title'] for p in self.products if p['skus'][0]['skuId']==x['skuId']),'specKey':'标准装','quantity':x['quantity'],'unitPriceCent':x['expectedPriceCent']} for x in body['items']]
                data={'orderId':'o'+str(len(self.orders)+1),'buyerId':'u1','merchantId':body['merchantId'],'storeId':'s1','buyerRemark':body.get('buyerRemark',''),'pickupSlot':body.get('pickupSlot','IMMEDIATE'),'paymentChannel':'','paymentTradeNo':'','reviewed':False,'status':'PENDING_PAYMENT','totalCent':sum(x['unitPriceCent']*x['quantity'] for x in items),'deadline':DEADLINE,'createdAt':NOW,'items':items,'pickup':None,'afterSale':None}
                self.orders.append(data);self.cart=[x for x in self.cart if x['merchantId']!=body['merchantId']]
            else:data=self.orders
        elif re.fullmatch('/orders/[^/]+',path):data=next(o for o in self.orders if o['orderId']==path.split('/')[-1])
        elif re.fullmatch('/orders/[^/]+/pay',path):
            ch=q.get('channel',['WECHAT_PAY'])[0]
            data=next(o for o in self.orders if o['orderId']==path.split('/')[2]);data['status']='PAID';data['paymentChannel']=ch;data['paymentTradeNo']='WX20261126000001';data['pickup']={'status':'WAIT_PREP','pickupCode':'A-101'}
        elif re.fullmatch('/orders/[^/]+/pickup-token',path):
            oid=path.split('/')[2]
            data={'token':'TEST_ONLY_NOT_A_REAL_PICKUP_TOKEN','expiresAt':DEADLINE,'pickupCode':'A-101','pinCode':'682914','qrPayload':f'CS1|{oid}|TEST_ONLY_NOT_A_REAL_PICKUP_TOKEN'}
        elif re.fullmatch('/orders/[^/]+/reviews',path):
            oid=path.split('/')[2];order_obj=next(o for o in self.orders if o['orderId']==oid);order_obj['reviewed']=True
            pid=self.products[0]['productId']
            rev={'id':'rev-'+oid,'productId':pid,'buyerDisplayName':self.user['displayName'],'rating':int(body.get('rating',5)),'tags':body.get('tags',''),'content':body.get('content',''),'createdAt':NOW}
            self.reviews.setdefault(pid,[]).insert(0,rev);data=rev
        elif re.fullmatch('/merchants/[^/]+/pickups/quick-verify',path):
            mid=path.split('/')[2]
            match=next((o for o in self.orders if o['merchantId']==mid and o.get('pickup',{}).get('status')=='READY'),self.orders[0] if self.orders else None)
            if match:match['pickup']={**(match.get('pickup') or {}),'status':'CONSUMED'};match['status']='COMPLETED'
            data=match
        elif re.fullmatch('/merchants/[^/]+/orders/[^/]+/(prepare|ready|verify)',path):
            data=next(o for o in self.orders if o['orderId']==path.split('/')[4]);action=path.split('/')[-1];data['pickup']={**(data.get('pickup') or {}),'status':{'prepare':'PREPARING','ready':'READY','verify':'CONSUMED'}[action]}
            if action=='verify':data['status']='COMPLETED'
        elif path=='/admin/redis-telemetry':
            data={'redisEnabled':True,'securityConnected':True,'cacheConnected':True,'namespace':'cs:test','crawlerBlockedCount':0,'rateLimitedCount':0,'orderBrushBlockedCount':0,'pinLockoutCount':0,'displayCacheFailures':0,'topHotKeywords':['乌龙茶','中性笔'],'topSellingProductIds':['p0','p1'],'activeRealtimeSubscribers':0,'delayedExpiryQueueSize':0}
        elif re.fullmatch('/merchants/[^/]+/orders',path) or path=='/admin/orders':data=self.orders
        elif path.endswith('/statistics'):data={'totalOrders':len(self.orders),'pendingCount':0,'paidCount':1,'completedCount':8,'refundedCount':1,'completedAmountCent':25800}
        elif path=='/merchant-applications/mine' or path=='/admin/merchant-applications':data=self.applications
        elif path=='/merchant-applications':data={'applicationId':'a2','status':'SUBMITTED'};self.applications.append({**body,**data})
        elif re.fullmatch('/admin/merchant-applications/[^/]+/review',path):
            data=self.applications[0];data['status']='APPROVED' if body['approved'] else 'REJECTED';data['merchantId']='m3'
        elif path=='/admin/merchants':data=self.shops
        elif path=='/admin/products':data=self.products
        elif re.fullmatch('/admin/products/[^/]+/unpublish',path):
            product=next(p for p in self.products if p['productId']==path.split('/')[3]);product['status']='UNPUBLISHED'
        elif re.fullmatch('/merchants/[^/]+/profile',path):
            shop=next(m for m in self.shops if m['merchantId']==path.split('/')[2]);shop.update(body);data=shop
        elif path.endswith('/state'):data=None
        elif path=='/admin/categories':
            self.categories=[c for c in self.categories if c['code']!=body['code']]+[body]
        elif path=='/invitations':data=[]
        elif path.endswith('/invitations'):data={'id':'inv1'}
        elif path.endswith('/members'):data=self.members
        elif re.fullmatch('/merchants/[^/]+/members/[^/]+',path):self.members=[m for m in self.members if m['userId']!=path.split('/')[-1]]
        elif re.fullmatch('/merchants/[^/]+/images',path) and method=='POST':
            self.uploaded_images.append({'filename':body.get('filename'),'contentType':body.get('contentType'),'data':base64.b64decode(body.get('base64',''))})
            data={'url':f'/media/550e8400-e29b-41d4-a716-{0x446655440000+len(self.uploaded_images)-1:012x}.png'}
        elif re.fullmatch('/merchants/[^/]+/products/[^/]+',path) and method=='PUT':
            product=next(p for p in self.products if p['productId']==path.split('/')[-1]);assert body.get('expectedVersion')==product['version']
            product.update({k:body[k] for k in ('title','description','categoryCode')});product.update(image_fields(body));product['version']+=1
        elif re.fullmatch('/merchants/[^/]+/products',path):
            if method=='POST':
                p={'productId':'p-created','merchantId':'m1','storeId':'s1','title':body['title'],'description':body['description'],'categoryCode':body['categoryCode'],**image_fields(body),'status':'DRAFT','version':0,'skus':[{'skuId':'sku-created','specKey':x['specKey'],'priceCent':x['priceCent'],'status':'ACTIVE','quoteVersion':0,'available':0} for x in body['skus']]};self.products.append(p);data=p
            else:data=[p for p in self.products if p['merchantId']==path.split('/')[2]]
        elif path.endswith('/publish') and '/products/' in path:
            p=next(p for p in self.products if p['productId']==path.split('/')[4]);p['status']='PUBLISHED' if body['published'] else 'UNPUBLISHED'
        elif path.endswith('/stocks'):
            data=[{'skuId':p['skus'][0]['skuId'],'storeId':'s1','onHand':30,'reserved':0,'available':30,'version':0} for p in self.products if p['merchantId']=='m1']
        elif path.endswith('/replenish'):data=None
        elif path.endswith('/stock-movements'):data=[{'skuId':'sku0','type':'REPLENISH','quantity':10,'createdAt':NOW}]
        elif path.endswith('/aftersales'):data=[]
        elif path=='/knowledge/bases':
            if method=='POST':data={'id':'kb'+str(len(self.bases)+1),**body};self.bases.append(data)
            else:data=self.bases
        elif re.fullmatch('/knowledge/bases/[^/]+/documents',path):
            if method=='POST':
                self.doc_uploads.append({'rootId':body.get('rootId'),'baseId':path.split('/')[3],'title':body['title']})
                root=body.get('rootId') or ('root'+str(len(self.docs)+1))
                vers=[x['version'] for x in self.docs if x.get('rootId')==root]
                data={'id':'doc'+str(len(self.docs)+1),'rootId':root,'baseId':path.split('/')[3],'title':body['title'],'version':max(vers,default=0)+1,'status':'DRAFT','indexStatus':'READY','content':base64.b64decode(body['base64']).decode(),'createdAt':NOW};self.docs.append(data)
            else:data=self.docs
        elif re.fullmatch('/knowledge/documents/[^/]+',path):data=self.docs[0]
        elif re.fullmatch('/knowledge/documents/[^/]+/(publish|index|withdraw)',path):
            data=self.docs[0];action=path.split('/')[-1]
            if action!='index':data['status']='PUBLISHED' if action=='publish' else 'WITHDRAWN'
        elif path=='/ai/conversations':data=self.conversations
        elif path=='/ai/memory':
            data={'dietaryExclusions':[],'tastePreferences':[],'defaultPickupZone':'','typicalBudgetMinCent':None,'typicalBudgetMaxCent':None,'dislikedTerms':[],'version':0}
        elif path=='/ai/memory/items' and method=='DELETE':
            data={'dietaryExclusions':[],'tastePreferences':[],'defaultPickupZone':'','typicalBudgetMinCent':None,'typicalBudgetMaxCent':None,'dislikedTerms':[],'version':0}
        elif path=='/ai/chat':
            self.conversations=[{'id':'conv1','title':body['question'],'createdAt':NOW,'lastActiveAt':NOW,'summary':body['question']}]
            p={'id':'proposal1','status':'PENDING','expiresAt':DEADLINE,'items':[{'skuId':'sku0','productId':'p0','merchantId':'m1','title':'书写顺滑中性笔','specKey':'标准装','priceCent':1200,'quoteVersion':1,'quantity':1,'detailAvailable':True,'detailUnavailableReason':None}]};self.proposals=[p]
            self.messages=[{'id':'msg1','role':'user','content':body['question'],'citations':[],'citationStatus':'NONE'},{'id':'msg2','role':'assistant','content':'这是明确标注的本地检索演示，根据已上架商品为你找到这款中性笔。','citations':[{'documentId':'doc1','title':'自提指南','snippet':'付款后到店自提。'}],'citationStatus':'AVAILABLE'}]
            data={'conversationId':'conv1','answer':self.messages[-1]['content'],'mode':'LOCAL_RETRIEVAL_DEMO','retrievalMode':'LOCAL_CHAR_NGRAM_DEMO','warning':'未配置真实模型。','citations':[{'documentId':'doc1','title':'自提指南','snippet':'付款后到店自提。'}],'proposal':p,'latencyMs':15}
        elif path.endswith('/messages'):data=self.messages
        elif path.endswith('/proposals'):data=self.proposals
        elif path.endswith('/confirm'):
            data=self.proposals[0];data['status']='CONFIRMED';self.cart.append({'merchantId':'m1','skuId':'sku0','title':'书写顺滑中性笔','specKey':'标准装','priceCent':1200,'quoteVersion':1,'quantity':1,'available':30,'sellable':True})
        elif path.endswith('/reject') and '/proposals/' in path:self.proposals[0]['status']='REJECTED'
        else:self.unhandled.append([method,path]);status=404;code='G0001';info='接口替身未定义'
        route.fulfill(status=status,content_type='application/json',body=json.dumps(self.data(data,code,info),ensure_ascii=False))


IMAGES={f.name:'data:image/webp;base64,'+base64.b64encode(f.read_bytes()).decode() for f in (UI/'images').glob('*.webp')}


def fixture_call(fixture):
    def callback(source,payload):
        result={}
        req=SimpleNamespace(url='http://contract.local'+payload['url'],method=payload.get('method','GET'),headers={k.lower():v for k,v in payload.get('headers',{}).items()},post_data=payload.get('body'),post_data_json=json.loads(payload['body']) if payload.get('body') else None)
        def fulfill(**kwargs):result.update(status=kwargs.get('status',200),body=kwargs.get('body',json.dumps(kwargs.get('json',{}),ensure_ascii=False)))
        fixture.handle(SimpleNamespace(request=req,fulfill=fulfill))
        return result
    return callback


def render(browser,route='/',demo=True,size=(430,932),fixture=None,routes=None,base=None):
    page=browser.new_page(viewport={'width':size[0],'height':size[1]},device_scale_factor=1,locale='zh-CN')
    page.on('pageerror',lambda exc:ERRORS.append(str(exc)))
    # 需要在首次加载前拦截的资源（如 /media/**）由调用方在这里注册路由。
    if routes: routes(page)
    # base 只用于把 /media 等绝对路径解析到拦截域名；不改变任何业务断言。
    page.set_content('<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+(f'<base href="{base}">' if base else '')+'</head><body><div id="app"></div></body></html>')
    add_campus_styles(page, UI)
    page.evaluate('''({images,route,demo})=>{
      window.__CAMPUS_TEST_DEMO__=demo;
      window.__CAMPUS_TEST_ROUTE__=route;
      window.__CAMPUS_UI_TEST_IMAGES__=images;
      if(!crypto.randomUUID)crypto.randomUUID=()=>[...crypto.getRandomValues(new Uint8Array(16))].map(x=>x.toString(16).padStart(2,'0')).join('');
    }''',{'images':IMAGES,'route':route,'demo':demo})
    if fixture:
        page.expose_binding('__contractApi',fixture_call(fixture))
        track_bindings(page)
        page.evaluate('''() => {
          window.__asStreamResponse = (reply) => {
            const payload = JSON.parse(reply.body);
            const answer = payload.data || {};
            const conversationId = answer.conversationId || 'conv-contract';
            if (payload.code && payload.code !== '0000') {
              const failed = {schemaVersion:2, seq:1, revision:1, conversationId, mode:'FULL_RESPONSE', data:null, code:payload.code, info:payload.info, errorCode:payload.code, errorMessage:payload.info};
              const stream = 'event: error\\ndata: ' + JSON.stringify(failed) + '\\n\\n';
              return new Response(stream, {status:200, headers:{'Content-Type':'text/event-stream'}});
            }
            const started = {conversationId, mode:'FULL_RESPONSE', data:null, errorCode:null};
            const completed = {conversationId, mode:'FULL_RESPONSE', data:answer, errorCode:null};
            const stream = 'event: started\\ndata: ' + JSON.stringify(started) + '\\n\\n'
              + 'event: completed\\ndata: ' + JSON.stringify(completed) + '\\n\\n';
            return new Response(stream, {status:reply.status, headers:{'Content-Type':'text/event-stream'}});
          };
          window.fetch=async (url,options={})=>{
            const address=String(url);
            const isStream=address.includes('/ai/chat/stream');
            const contractUrl=isStream ? address.replace('/ai/chat/stream','/ai/chat') : address;
            const reply=await window.__contractApi({url:contractUrl,method:options.method||'GET',headers:options.headers||{},body:options.body});
            if(isStream)return window.__asStreamResponse(reply);
            return new Response(reply.body,{status:reply.status,headers:{'Content-Type':'application/json'}});
          };
        }''')
    add_campus_bundle(page, UI)
    expect(page.locator('.application')).to_have_count(1)
    images(page)
    return page


def images(page):
    page.evaluate('''(images) => {for(const img of document.images){const src=img.getAttribute('src')||'';const tail=src.split('/').pop();if(images[tail])img.src=images[tail];}}''',IMAGES)
    page.wait_for_timeout(180)


class TwoMerchantBackend(BackendContractDouble):
    def __init__(self):
        super().__init__()
        self.logged = True
        self.members = [
            {'merchantId':'m1','userId':'u1','role':'OWNER','status':'ACTIVE'},
            {'merchantId':'m2','userId':'u1','role':'OWNER','status':'ACTIVE'},
        ]
        self.bases = [
            {'id':'base-1','merchantId':'m1','name':'商户一私有资料','visibility':'MERCHANT_INTERNAL'},
            {'id':'base-2','merchantId':'m2','name':'商户二私有资料','visibility':'MERCHANT_INTERNAL'},
        ]
        self.calls = []
        self.refund_reasons=[]
        self.platform_admin=True

    def handle(self, route):
        path=urlparse(route.request.url).path.removeprefix('/api/v1')
        self.calls.append(path)
        if path.endswith('/refund-decision') and route.request.method=='POST':
            body=route.request.post_data_json
            self.refund_reasons.append(body['reason'])
            route.fulfill(status=200,json=self.data(None))
            return
        if path == '/workspace':
            mine=[m for m in self.members if m['userId']==self.user['userId'] and m['status']=='ACTIVE']
            mids={m['merchantId'] for m in mine}
            role_grants={'OWNER':['dashboard.read','product.read','product.write','stock.read','stock.replenish','order.read','order.prepare','pickup.verify','aftersale.read','aftersale.review','knowledge.read','knowledge.manage','team.manage','store.manage','role.manage'],
                         'CLERK':['product.read','stock.read','stock.replenish','order.read','order.prepare','pickup.verify']}
            route.fulfill(status=200,json=self.data({'platformAdmin':self.platform_admin,'memberships':mine,'merchantPermissions':{m['merchantId']:role_grants.get(m['role'],[]) for m in mine},'merchants':[shop for shop in self.shops if shop['merchantId'] in mids]}))
            return
        if path in ('/merchants/m1/aftersales/page','/admin/aftersales/page'):
            items=[{'id':'sale-1','orderId':'order-1','status':'DISPUTED' if path.startswith('/admin/') else 'REQUESTED','reason':'无法自提'}]
            route.fulfill(status=200,json=self.data({'items':items,'page':1,'size':10,'total':1,'hasNext':False}))
            return
        return super().handle(route)


def browser_page(browser, route, fixture, *, race=False, before_mount=None):
    page=browser.new_page(viewport={'width':1448,'height':970},locale='zh-CN')
    page.on('pageerror',lambda exc:ERRORS.append(str(exc)))
    page.set_content('<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"></head><body><div id="app"></div></body></html>')
    add_campus_styles(page, UI)
    page.evaluate('''({route,images})=>{window.__CAMPUS_TEST_DEMO__=false;window.__CAMPUS_TEST_ROUTE__=route;
      window.__CAMPUS_UI_TEST_IMAGES__=images;
      if(!crypto.randomUUID)crypto.randomUUID=()=>String(Date.now())+Math.random();}''',{'route':route,'images':IMAGES})
    page.expose_binding('__contractApi',fixture_call(fixture))
    track_bindings(page)
    page.evaluate('''({race})=>{
      window.__pending=[];
      window.__holdMerchant=false;
      window.__release=(match,body)=>{
        const index=window.__pending.findIndex(x=>x.url.includes(match));
        if(index<0)throw new Error('没有找到挂起请求 '+match);
        const [entry]=window.__pending.splice(index,1);
        entry.resolve(new Response(JSON.stringify({code:'0000',info:'成功',data:body}),{status:200,headers:{'Content-Type':'application/json'}}));
      };
      window.fetch=async (url,options={})=>{
        const address=String(url),parsed=new URL(address,'http://contract.local'),q=parsed.searchParams.get('q');
        const paused=race&&((parsed.pathname==='/api/v1/products/page'&&(q==='alpha'||q==='beta')) ||
            (window.__holdMerchant && parsed.pathname==='/api/v1/merchants/m1/products/page'));
        if(paused)return new Promise(resolve=>window.__pending.push({url:address,resolve}));
        const reply=await window.__contractApi({url:address,method:options.method||'GET',headers:options.headers||{},body:options.body});
        return new Response(reply.body,{status:reply.status,headers:{'Content-Type':'application/json'}});
      };
    }''',{'race':race})
    if before_mount:
        page.evaluate(before_mount)
    add_campus_bundle(page, UI)
    expect(page.locator('.application')).to_have_count(1)
    return page


PERMS = {
    'dashboard.read': '经营统计',
    'product.read': '查看商品',
    'product.write': '管理商品及价格',
    'stock.read': '查看库存与流水',
    'stock.replenish': '补货',
    'order.read': '查看订单',
    'order.prepare': '备货',
    'pickup.verify': '自提核销',
    'aftersale.read': '查看售后',
    'aftersale.review': '审核售后',
    'knowledge.read': '读取知识库',
    'knowledge.manage': '管理知识库',
    'team.manage': '邀请和撤销成员',
    'store.manage': '修改门店资料',
    'role.manage': '角色与权限管理',
}
BUILTIN = [
    {'code': 'OWNER', 'name': '经营者', 'permissions': list(PERMS), 'builtin': True},
    {
        'code': 'CLERK',
        'name': '店员',
        'permissions': ['product.read', 'stock.read', 'stock.replenish', 'order.read', 'order.prepare', 'pickup.verify'],
        'builtin': True,
    },
]
PROTECTED = {'team.manage', 'store.manage', 'role.manage'}


class RoleBackend(TwoMerchantBackend):
    def __init__(self):
        super().__init__()
        self.custom={'m1':[],'m2':[]}
        self.members.append({'merchantId':'m1','userId':'u2','role':'CLERK','status':'ACTIVE'})
        self.user['userId']='u1'
        self.role_seq=0
        self.denied=[]
    def grants(self,m):
        if m['role']=='OWNER':return list(PERMS)
        if m['role']=='CLERK':return BUILTIN[1]['permissions']
        return next((r['permissions'] for r in self.custom[m['merchantId']] if r['code']==m['role']),[])
    def answer(self,route,value,code='0000',info='成功',status=None):
        http_status=status if status is not None else (200 if code=='0000' else {'A0003':403,'A0005':403,'A0006':403,'G0001':404,'S0001':409}.get(code,400))
        route.fulfill(status=http_status,json=self.data(value,code,info))
    def handle(self,route):
        request=route.request
        path=urlparse(request.url).path.removeprefix('/api/v1')
        method=request.method
        actor=self.user['userId']
        member=lambda mid: next((m for m in self.members if m['userId']==actor and m['merchantId']==mid and m['status']=='ACTIVE'),None)
        if path=='/workspace':
            mine=[m for m in self.members if m['userId']==actor and m['status']=='ACTIVE']
            mids={m['merchantId'] for m in mine}
            return self.answer(route,{'platformAdmin':actor=='u1','memberships':copy.deepcopy(mine),
                'merchantPermissions':{m['merchantId']:self.grants(m) for m in mine},
                'merchants':[s for s in self.shops if s['merchantId'] in mids]})
        r=re.fullmatch(r'/merchants/(m[12])/rbac(?:/(.*))?',path)
        if r:
            mid,rest=r.groups()
            if member(mid) is None or member(mid)['role']!='OWNER':
                self.denied.append((method,path))
                return self.answer(route,None,'A0003','无权限')
            if rest=='permissions' and method=='GET':
                return self.answer(route,[{'code':k,'label':v,'grantable':k not in PROTECTED} for k,v in PERMS.items()])
            if rest=='roles' and method=='GET':
                return self.answer(route,copy.deepcopy(BUILTIN+self.custom[mid]))
            if rest=='roles' and method=='POST':
                body=request.post_data_json
                self.role_seq+=1;code='R'+str(self.role_seq).zfill(12)
                new={'code':code,'name':body['name'],'permissions':body['permissions'],'builtin':False}
                self.custom[mid].append(new)
                return self.answer(route,copy.deepcopy(new))
            found=re.fullmatch(r'roles/(R[a-z0-9]{12})',rest or '')
            if found:
                code=found.group(1);item=next((x for x in self.custom[mid] if x['code']==code),None)
                if item is None:return self.answer(route,None,'G0001','不存在')
                if method=='PUT':
                    payload=request.post_data_json;item.update(name=payload['name'],permissions=payload['permissions']);return self.answer(route,copy.deepcopy(item))
                if method=='DELETE':
                    if any(m['role']==code and m['merchantId']==mid and m['status']=='ACTIVE' for m in self.members):return self.answer(route,None,'S0001','角色已有成员')
                    self.custom[mid].remove(item);return self.answer(route,None)
            change=re.fullmatch(r'members/(u\d+)/role',rest or '')
            if change and method=='PUT':
                target=next((m for m in self.members if m['userId']==change.group(1) and m['merchantId']==mid),None)
                if target is None or target['role']=='OWNER':return self.answer(route,None,'A0003','无权限')
                target['role']=request.post_data_json['roleCode'];return self.answer(route,None)
            return self.answer(route,None,'G0001','无对应操作')
        if re.fullmatch(r'/merchants/m[12]/members',path) and method=='GET':
            mid=path.split('/')[2]
            if member(mid) is None or member(mid)['role']!='OWNER':return self.answer(route,None,'A0003','无权限')
            return self.answer(route,[m.copy() for m in self.members if m['merchantId']==mid])
        if path=='/ai/conversations' and method=='GET':
            stamp='2026-10-28T08:00:00Z'
            return self.answer(route,[{'id':'conversation-'+actor,'title':'只有'+actor+'的历史会话','createdAt':stamp,'lastActiveAt':stamp,'summary':'只有'+actor+'可见的摘要'}])
        msg=re.fullmatch(r'/ai/conversations/(conversation-u\d+)/(messages|proposals)',path)
        if msg:
            conversation,kind=msg.groups()
            if conversation!='conversation-'+actor:return self.answer(route,None,'A0006','无权查看会话')
            return self.answer(route,[{'id':'msg-'+actor,'role':'assistant','content':actor+' 的私有 AI 回答','citations':[],'citationStatus':'MISSING'}] if kind=='messages' else [])
        if path=='/knowledge/bases' and method=='GET':
            allowed=[m['merchantId'] for m in self.members if m['userId']==actor and m['status']=='ACTIVE' and 'knowledge.read' in self.grants(m)]
            return self.answer(route,[b for b in self.bases if b['merchantId'] in allowed])
        return super().handle(route)


def order(order_id='order-1'):
    return {
        'orderId': order_id,
        'buyerId': 'u1',
        'merchantId': 'm1',
        'storeId': 's1',
        'status': 'PAID',
        'totalCent': 1200,
        'deadline': DEADLINE,
        'createdAt': NOW,
        'items': [
            {
                'skuId': 'sku0',
                'title': '书写顺滑中性笔',
                'specKey': '标准装',
                'quantity': 1,
                'unitPriceCent': 1200,
                'imageUrl': '',
            }
        ],
        'pickup': {'status': 'WAIT_PREP'},
        'afterSale': None,
    }


class RemediationBackend(RoleBackend):
    def __init__(self):
        super().__init__()
        self.requests = []

    def handle(self, route):
        req = route.request
        parsed = urlparse(req.url)
        path = parsed.path.removeprefix('/api/v1')
        self.requests.append((req.method, path, parse_qs(parsed.query)))
        if '/rbac/members/' in path and req.method == 'PUT':
            return self.answer(route, None, 'A0005', '拒绝角色修改')
        if path == '/merchants/m1/orders/page':
            return self.answer(route, dict(items=[], page=int(parse_qs(parsed.query).get('page', ['1'])[0]), size=10, total=25, hasNext=True))
        return super().handle(route)

    def count(self, path):
        return sum(p == path and m == 'GET' for m, p, _ in self.requests)
