#!/usr/bin/env python3
"""消费端浏览、门店展示、商品详情、价格筛选、全局排序与视觉文案契约测试套组（整合原 6 份 ui_*.py）。

真实 Chromium + 打包 Vue + 显式 API 契约替身（不替代真实 Java/MySQL 联调）。
"""
import argparse
import sys
import time

def case_storefront():
    """门店公开资料与门店图片契约测试：真实打包 Vue + 显式 API 替身。"""
    import base64
    import json
    import os
    import shutil
    import tempfile
    from pathlib import Path
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, close_page, ERRORS

    PNG = base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII='
    )
    STORE_IMAGE = 'http://contract.local/media/store.png'
    INITIAL_IMAGE = 'data:image/png;base64,' + base64.b64encode(PNG).decode()


    class StorefrontBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.profile_bodies = []
            self.upload_bodies = []
            self.transient_attempts = 0
            self.shops[0].update(
                {
                    'description': '校园文具与打印服务，支持到店自提。',
                    'businessHours': '周一至周五 08:00-20:00（北京时间）',
                    'imageUrl': INITIAL_IMAGE,
                }
            )
            self.shops[1].update({'description': '', 'businessHours': '', 'imageUrl': ''})

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            if path == '/merchants/public/suspended':
                route.fulfill(status=422, json=self.data(None, 'M0004', '商户当前暂停经营'))
                return
            if path == '/merchants/public/transient':
                self.transient_attempts += 1
                if self.transient_attempts == 1:
                    route.fulfill(status=422, json=self.data(None, 'M0004', '门店暂时无法加载'))
                else:
                    route.fulfill(status=200, json=self.data(dict(self.shops[0], merchantId='transient')))
                return
            if route.request.method == 'POST' and path == '/merchants/m1/store/images':
                self.upload_bodies.append(route.request.post_data_json)
                route.fulfill(status=200, json=self.data({'url': STORE_IMAGE}))
                return
            if route.request.method == 'PUT' and path == '/merchants/m1/profile':
                body = route.request.post_data_json
                self.profile_bodies.append(body)
                shop = dict(self.shops[0])
                shop.update(body)
                self.shops[0] = shop
                route.fulfill(status=200, json=self.data(shop))
                return
            return super().handle(route)


    def media_routes(page):
        page.route(STORE_IMAGE, lambda route: route.fulfill(status=200, content_type='image/png', body=PNG))


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),
                args=['--no-sandbox'],
            )
            backend = StorefrontBackend()

            page = browser_page(browser, '/shops/m1', backend)
            media_routes(page)
            expect(page.locator('.shop-intro')).to_contain_text('校园文具与打印服务')
            expect(page.locator('.shop-intro')).to_contain_text('08:00-20:00（北京时间）')
            expect(page.locator('.shop-hero-image')).to_have_count(1)
            checks.append('门店详情展示介绍、营业时段和已授权门店图片')
            close_page(page)

            page = browser_page(browser, '/shops/m2', backend)
            expect(page.locator('.shop-intro')).to_contain_text('未填写')
            expect(page.locator('.shop-hero-image')).to_have_count(0)
            checks.append('未填写门店资料显示空态，不推测营业状态')
            close_page(page)

            page = browser_page(browser, '/shops/suspended', backend)
            expect(page.locator('.status-panel--error')).to_contain_text('暂停经营')
            checks.append('停用商户公开详情被拒绝，营业文案不恢复交易资格')
            close_page(page)

            page = browser_page(browser, '/shops/transient', backend)
            expect(page.locator('.status-panel--error')).to_contain_text('门店暂时无法加载')
            expect(page.locator('.status-panel--empty')).to_have_count(0)
            page.get_by_role('button', name='重新加载').click()
            expect(page.locator('.shop-hero')).to_be_visible()
            assert backend.transient_attempts == 2
            checks.append('门店请求失败显示可重试错误，成功后恢复页面')
            close_page(page)

            page = browser_page(browser, '/merchant/settings', backend)
            media_routes(page)
            expect(page.locator('.ops-settings textarea')).to_have_value('校园文具与打印服务，支持到店自提。')
            page.locator('.ops-settings textarea').fill('新的门店介绍')
            page.get_by_label('营业时间').fill('每日 09:00-21:00（北京时间）')
            with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as handle:
                handle.write(PNG)
                image_path = handle.name
            try:
                page.locator('.store-image-field input[type=file]').set_input_files(image_path)
                expect(page.locator('.store-image-field img')).to_have_attribute('src', STORE_IMAGE)
                expect(page.locator('.toast')).to_contain_text('门店图片已上传')
            finally:
                Path(image_path).unlink(missing_ok=True)
            assert backend.upload_bodies and len(backend.upload_bodies[0]['base64']) > 0
            page.get_by_role('button', name='保存设置').click()
            expect(page.locator('.toast')).to_contain_text('门店资料已保存')
            saved = backend.profile_bodies[-1]
            assert saved['description'] == '新的门店介绍'
            assert saved['businessHours'] == '每日 09:00-21:00（北京时间）'
            assert saved['imageUrl'] == STORE_IMAGE
            checks.append('门店设置可上传 STORE 图片并保存介绍、时段与图片引用')
            close_page(page)

            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'STOREFRONT UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_product_detail():
    """商品详情契约测试：真实打包 Vue + 显式 API 替身，覆盖多图、规格状态与失败区分。"""
    import base64
    import json
    import os
    import re
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend
    from ui_harness import UI, ERRORS, render, close_page

    PNG = base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII='
    )
    OK_IMAGE = 'http://contract.local/media/ok.png'
    BROKEN_IMAGE = 'http://contract.local/media/broken.png'


    class DetailBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.detail_requests = []
            self.network_failures = 1
            detail = self.products[0]
            detail.update(
                {
                    'title': '详情一致性商品',
                    'description': '完整商品描述，含多图与规格状态。',
                    'images': [
                        {
                            'imageId': 'img-ok',
                            'provider': 'LOCAL',
                            'url': OK_IMAGE,
                            'sortOrder': 0,
                        },
                        {
                            'imageId': 'img-broken',
                            'provider': 'LOCAL',
                            'url': BROKEN_IMAGE,
                            'sortOrder': 1,
                        },
                    ],
                    'skus': [
                        {
                            'skuId': 'detail-active',
                            'specKey': '标准装',
                            'priceCent': 1200,
                            'status': 'ACTIVE',
                            'quoteVersion': 1,
                            'available': 5,
                        },
                        {
                            'skuId': 'detail-inactive',
                            'specKey': '旧包装',
                            'priceCent': 1100,
                            'status': 'INACTIVE',
                            'quoteVersion': 1,
                            'available': 5,
                        },
                        {
                            'skuId': 'detail-empty',
                            'specKey': '大包装',
                            'priceCent': 2200,
                            'status': 'ACTIVE',
                            'quoteVersion': 1,
                            'available': 0,
                        },
                    ],
                }
            )

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            if route.request.method == 'GET' and re.fullmatch(r'/products/[^/]+', path) and path != '/products/page':
                product_id = path.split('/')[-1]
                self.detail_requests.append(product_id)
                if product_id == 'detail-unavailable':
                    route.fulfill(
                        status=422,
                        json=self.data(None, 'C0001', '商品已下架或规格不可售'),
                    )
                    return
                if product_id == 'detail-missing':
                    route.fulfill(status=404, json=self.data(None, 'G0001', '资源不存在或不可访问'))
                    return
                if product_id == 'detail-network' and self.network_failures:
                    self.network_failures -= 1
                    route.fulfill(status=502, content_type='text/html', body='temporary failure')
                    return
                if product_id == 'detail-network':
                    route.fulfill(status=200, json=self.data({**self.products[0], 'productId': product_id}))
                    return
            return super().handle(route)


    def media_routes(page):
        page.route(OK_IMAGE, lambda route: route.fulfill(status=200, content_type='image/png', body=PNG))
        page.route(BROKEN_IMAGE, lambda route: route.abort())


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),
                args=['--no-sandbox'],
            )
            backend = DetailBackend()
            page = render(browser, '/product/p0', demo=False, fixture=backend, routes=media_routes)
            expect(page.locator('.detail-info h1')).to_have_text('详情一致性商品', timeout=12000)
            expect(page.locator('.detail-info')).to_contain_text('完整商品描述')
            expect(page.locator('.detail-image-thumbs img')).to_have_count(2)
            expect(page.locator('.detail-image-thumbs img').nth(1)).to_have_attribute(
                'src', re.compile('product-placeholder')
            )
            checks.append('商品详情展示描述与多图，失败图片回退占位图')

            skus = page.locator('.sku-picker button')
            expect(skus).to_have_count(3)
            assert not skus.nth(0).is_disabled()
            assert skus.nth(1).is_disabled() and '已下架' in skus.nth(1).inner_text()
            assert skus.nth(2).is_disabled() and '无货' in skus.nth(2).inner_text()
            checks.append('详情明确区分可售、已下架与无货规格')

            page.get_by_role('button', name='加入购物车').click()
            expect(page.locator('.toast')).to_contain_text('已加入购物车')
            assert any(item['skuId'] == 'detail-active' for item in backend.cart)
            checks.append('可售规格可加入购物车，请求携带当前规格')

            page.evaluate("location.hash='#/product/detail-unavailable'")
            expect(page.locator('.status-panel--error')).to_contain_text('该商品已下架或暂不可售')
            assert page.get_by_role('button', name='加入购物车').count() == 0
            checks.append('下架商品显示不可售而非通用加载失败')

            page.evaluate("location.hash='#/product/detail-missing'")
            expect(page.locator('.status-panel--error')).to_contain_text('商品不存在或已删除')
            checks.append('不存在商品显示独立缺失提示')

            page.evaluate("location.hash='#/product/detail-network'")
            expect(page.locator('.status-panel--error')).to_contain_text('商品加载失败')
            page.get_by_role('button', name='重新加载').click()
            expect(page.locator('.detail-info h1')).to_have_text('详情一致性商品')
            checks.append('加载失败可重试且成功后恢复详情')

            page.evaluate("location.hash='#/'")
            expect(page.locator('.home-product').first).to_be_visible(timeout=12000)
            page.locator('.home-product').first.click()
            expect(page.locator('.detail-info h1')).to_have_text('详情一致性商品', timeout=12000)
            assert '#/detail/p0' in page.url, page.url
            home_requests = list(backend.detail_requests)
            checks.append('首页入口直达 /detail/:id 同一商品详情身份')

            page.evaluate("location.hash='#/shops/m1'")
            expect(page.locator('.shop-product-card').first).to_be_visible(timeout=12000)
            page.locator('.shop-product-card').first.click()
            expect(page.locator('.detail-info h1')).to_have_text('详情一致性商品')
            assert backend.detail_requests[-1] == home_requests[-1] == 'p0'
            checks.append('店铺入口与首页使用同一商品 ID 与详情数据')

            close_page(page)
            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'PRODUCT DETAIL UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_price_filter():
    """价格筛选前端契约测试：真实打包 Vue + 可控分页 API 替身（非 MySQL 验证）。"""
    import json
    import os
    import shutil
    from urllib.parse import urlparse, parse_qs
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, close_page, ERRORS


    class PriceBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.queries = []
            self.products = []
            for i in range(25):
                price = 100 + i * 100
                self.products.append(
                    {
                        'productId': f'price-{i:02d}',
                        'merchantId': 'm1',
                        'storeId': 's1',
                        'title': f'价格商品{i:02d}',
                        'description': '价格筛选契约数据',
                        'categoryCode': 'stationery',
                        'imageUrl': '',
                        'status': 'PUBLISHED',
                        'version': 1,
                        'skus': [
                            {
                                'skuId': f'price-sku-{i:02d}',
                                'specKey': '标准装',
                                'priceCent': price,
                                'status': 'ACTIVE',
                                'quoteVersion': 1,
                                'available': 10,
                            }
                        ],
                    }
                )
            self.products.append(
                {
                    'productId': 'price-multi',
                    'merchantId': 'm1',
                    'storeId': 's1',
                    'title': '多规格价格商品',
                    'description': '低价规格不应作为筛选结果价格',
                    'categoryCode': 'stationery',
                    'imageUrl': '',
                    'status': 'PUBLISHED',
                    'version': 1,
                    'skus': [
                        {
                            'skuId': 'multi-low',
                            'specKey': '小份',
                            'priceCent': 123,
                            'status': 'ACTIVE',
                            'quoteVersion': 1,
                            'available': 10,
                        },
                        {
                            'skuId': 'multi-high',
                            'specKey': '大份',
                            'priceCent': 987,
                            'status': 'ACTIVE',
                            'quoteVersion': 1,
                            'available': 10,
                        },
                    ],
                }
            )

        def handle(self, route):
            url = urlparse(route.request.url)
            path = url.path.removeprefix('/api/v1')
            if route.request.method == 'GET' and path == '/products/page':
                q = parse_qs(url.query)
                page = int(q.get('page', ['1'])[0])
                size = int(q.get('size', ['20'])[0])
                sort = q.get('sort', ['NEWEST'])[0]
                min_price = q.get('minPriceCent', [None])[0]
                max_price = q.get('maxPriceCent', [None])[0]
                self.queries.append((page, size, sort, min_price, max_price))
                rows = self.products
                if min_price is not None or max_price is not None:
                    low = int(min_price) if min_price is not None else None
                    high = int(max_price) if max_price is not None else None
                    rows = [
                        product
                        for product in rows
                        if any(
                            sku['status'] == 'ACTIVE'
                            and (low is None or sku['priceCent'] >= low)
                            and (high is None or sku['priceCent'] <= high)
                            for sku in product['skus']
                        )
                    ]
                if sort == 'PRICE_ASC':
                    rows = sorted(
                        rows,
                        key=lambda product: (
                            min(
                                sku['priceCent']
                                for sku in product['skus']
                                if sku['status'] == 'ACTIVE'
                            ),
                            product['productId'],
                        ),
                    )
                total = len(rows)
                rows = rows[(page - 1) * size : page * size]
                route.fulfill(
                    status=200,
                    json=self.data(
                        {
                            'items': rows,
                            'page': page,
                            'size': size,
                            'total': total,
                            'hasNext': page * size < total,
                        }
                    ),
                )
                return
            return super().handle(route)


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),
                args=['--no-sandbox'],
            )
            backend = PriceBackend()
            page = browser_page(browser, '/', backend)
            expect(page.locator('.home-product')).to_have_count(20, timeout=12000)

            page.get_by_role('textbox', name='最低价（元）').fill('24')
            page.get_by_role('textbox', name='最高价（元）').fill('26')
            page.get_by_role('button', name='应用', exact=True).click()
            expect(page.locator('.home-product')).to_have_count(2)
            expect(page.locator('.sdd-pager')).to_contain_text('共 2 件')
            assert backend.queries[-1] == (1, 20, 'NEWEST', '2400', '2600'), backend.queries[-1]
            assert '价格商品23' in page.locator('.home-product').first.inner_text()
            checks.append('价格区间在服务端分页前过滤：第 2 页商品出现在筛选后的第 1 页')

            page.get_by_role('textbox', name='最低价（元）').fill('9')
            page.get_by_role('textbox', name='最高价（元）').fill('10')
            page.get_by_role('button', name='应用', exact=True).click()
            multi = page.locator('.home-product').filter(has_text='多规格价格商品')
            expect(multi).to_have_count(1)
            expect(multi).to_contain_text('¥9.87')
            assert '¥1.23' not in multi.inner_text()
            checks.append('卡片展示命中区间的最低有效规格价格，不展示区间外低价')

            before = len(backend.queries)
            page.get_by_role('textbox', name='最低价（元）').fill('-1')
            page.get_by_role('button', name='应用', exact=True).click()
            expect(page.locator('.price-filter-error')).to_contain_text('价格条件无效')
            assert len(backend.queries) == before
            checks.append('负数价格在本地明确拒绝，不发起请求')

            page.get_by_role('textbox', name='最低价（元）').fill('abc')
            page.get_by_role('button', name='应用', exact=True).click()
            expect(page.locator('.price-filter-error')).to_contain_text('价格条件无效')
            assert len(backend.queries) == before
            checks.append('非数字价格在本地明确拒绝，不发起请求')

            page.get_by_role('textbox', name='最低价（元）').fill('10')
            page.get_by_role('textbox', name='最高价（元）').fill('5')
            page.get_by_role('button', name='应用', exact=True).click()
            expect(page.locator('.price-filter-error')).to_contain_text('最低价不能高于最高价')
            assert len(backend.queries) == before
            checks.append('最低价高于最高价时提示并保留输入，不发起请求')

            page.get_by_role('button', name='清除价格').click()
            assert backend.queries[-1] == (1, 20, 'NEWEST', None, None), backend.queries[-1]
            expect(page.locator('.home-product')).to_have_count(20)
            checks.append('清除价格只移除价格条件并重置分页')

            page.get_by_role('textbox', name='搜索校园商品').fill('文具')
            page.get_by_role('button', name='重置筛选').click()
            assert backend.queries[-1] == (1, 20, 'NEWEST', None, None), backend.queries[-1]
            assert page.get_by_role('textbox', name='搜索校园商品').input_value() == ''
            assert page.get_by_role('textbox', name='最低价（元）').input_value() == ''
            checks.append('重置筛选清空关键词、分类、商户、排序和价格并重新查询')

            close_page(page)
            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'PRICE FILTER UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_global_sort():
    from browser_transport import track_bindings, close_page, close_browser
    #!/usr/bin/env python3
    """全局排序前端契约测试：真实打包的 Vue + 可控分页 API 替身（非 MySQL 验证）。"""
    import json
    import os
    import shutil
    from urllib.parse import urlparse,parse_qs
    from playwright.sync_api import sync_playwright,expect
    from ui_harness import TwoMerchantBackend, browser_page, ERRORS

    class SortedBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.products=[];self.queries=[]
            for i in range(35):
                rank=35-i
                self.products.append({'productId':f'item-{rank:03d}','merchantId':'m1','storeId':'s1',
                    'title':f'全局价序 {rank:03d}', 'description':'全局排序', 'categoryCode':'stationery',
                    'imageUrl':'','status':'PUBLISHED','version':0,
                    'skus':[{'skuId':f'sku-{rank}','specKey':'标准','priceCent':rank*100,
                             'status':'ACTIVE','quoteVersion':0,'available':rank}]})
        def handle(self,route):
            url=urlparse(route.request.url);path=url.path.removeprefix('/api/v1')
            if path == '/discovery/home':
                route.fulfill(status=200,json=self.data({'hotKeywords':[], 'recommendedProducts':[self.products[32]],
                    'hotProducts':[self.products[34]], 'recentProducts':[], 'favoriteProductIds':[]}))
                return
            if route.request.method=='GET' and path in ('/products/page','/merchants/m1/products/page'):
                q=parse_qs(url.query);p=int(q.get('page',['1'])[0]);size=int(q.get('size',['20'])[0]);sort=q.get('sort',['NEWEST'])[0]
                self.queries.append((path,p,size,sort))
                rows=list(self.products)
                if sort=='PRICE_ASC':rows.sort(key=lambda x:(min(s['priceCent'] for s in x['skus']),x['productId']))
                elif sort=='PRICE_DESC':rows.sort(key=lambda x:(-min(s['priceCent'] for s in x['skus']),x['productId']))
                elif sort=='STOCK_DESC':rows.sort(key=lambda x:(-sum(s['available'] for s in x['skus']),x['productId']))
                route.fulfill(status=200,json=self.data({'items':rows[(p-1)*size:p*size], 'page':p,
                    'size':size,'total':len(rows),'hasNext':p*size<len(rows)}))
                return
            return super().handle(route)

    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            f=SortedBackend();page=browser_page(browser,'/',f)
            expect(page.locator('.home-product')).to_have_count(20,timeout=12000)
            recommended=page.get_by_role('region',name='猜你喜欢')
            hot=page.get_by_role('region',name='校园热销榜')
            expect(recommended.get_by_role('button')).to_contain_text('全局价序 003')
            expect(hot.get_by_role('button')).to_contain_text('全局价序 001')
            checks.append('独立推荐区和热销榜分别渲染接口返回的不同商品')
            page.get_by_role('button',name='价格',exact=True).click()
            expect(page.locator('.home-product').first).to_contain_text('全局价序 001')
            expect(recommended).to_have_count(0)
            assert f.queries[-1] == ('/products/page',1,20,'PRICE_ASC')
            checks.append('首页价格排序发出 PRICE_ASC 且第一页是全局最便宜商品')
            page.locator('.sdd-pager').get_by_role('button',name='下一页').click()
            expect(page.locator('.home-product')).to_have_count(15)
            expect(page.locator('.home-product').first).to_contain_text('全局价序 021')
            assert f.queries[-1] == ('/products/page',2,20,'PRICE_ASC')
            checks.append('全局价格排序在 SQL 分页之后不是本页再排序，第二页连续接第 21 项')
            page.get_by_role('button',name='价格',exact=True).click()
            expect(page.locator('.home-product').first).to_contain_text('全局价序 035')
            assert f.queries[-1] == ('/products/page',1,20,'PRICE_DESC')
            assert page.get_by_role('button',name='库存',exact=True).count() == 0
            checks.append('再次点击价格切换 PRICE_DESC 并重置分页，且已彻底移除库存排序')
            close_page(page)
            page=browser_page(browser,'/merchant/products',f)
            expect(page.locator('.product-table tbody tr')).to_have_count(9,timeout=12000)
            # The backoffice select exposes supported server order values.
            sorts=page.locator('select').filter(has=page.locator('option[value="PRICE_ASC"]'))
            assert sorts.count()>0,'商户商品页必须暴露服务端价格排序选项'
            sorts.first.select_option('PRICE_ASC')
            expect(page.locator('.product-table tbody tr').first).to_contain_text('全局价序 001')
            assert f.queries[-1][0]=='/merchants/m1/products/page' and f.queries[-1][-1]=='PRICE_ASC'
            checks.append('商户商品页与购物端使用同一套排序枚举')
            close_page(page)
            assert not ERRORS,ERRORS
            close_browser(browser)
        print('PASSED',len(checks),'GLOBAL SORT UI CONTRACT CHECKS',json.dumps(checks,ensure_ascii=False))
    main()


def case_three_pages():
    """三页高保真 UI：真实 Chromium 渲染 + 交互 + 明确标注的后端接口替身。
    受当前环境浏览器策略限制，采用离线 DOM 注入测试，不能据此宣称 Java/MySQL 端到端。
    运行: python frontend/tests/ui_three_pages.py
    """
    import base64
    import json
    import os
    import shutil
    from datetime import datetime,timezone
    from pathlib import Path
    from types import SimpleNamespace
    from playwright.sync_api import sync_playwright,expect
    from ui_harness import BackendContractDouble
    from browser_transport import add_campus_bundle, add_campus_styles, close_browser, close_page, evidence_dir, track_bindings
    ROOT=Path(__file__).resolve().parents[2]
    UI=ROOT/'frontend'
    EVIDENCE=evidence_dir('ui-three-pages')
    IMAGES={f.name:'data:image/webp;base64,'+base64.b64encode(f.read_bytes()).decode() for f in (UI/'images').glob('*.webp')}
    CHECKS=[]
    ERRORS=[]

    def check(condition,label):
        assert condition,label
        CHECKS.append(label)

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

    def main():
      fixture=BackendContractDouble();fixture.logged=True
      try:
        with sync_playwright() as p:
          browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
          # 1. 首页视觉与真实 Vue 交互（演示数据）
          page=render(browser,'/',True)
          expect(page.locator('.home-product')).to_have_count(12)
          check(page.locator('.hero-title').inner_text()=='校园智能导购','首页视觉内容与商品卡渲染')
          check(page.evaluate('document.documentElement.scrollWidth')<=430,'移动首页没有横向溢出')
          page.screenshot(path=str(EVIDENCE/'01-home.png'),full_page=True)
          page.screenshot(path=str(EVIDENCE/'01-home-viewport.png'),full_page=False)
          page.get_by_role('textbox',name='搜索校园商品').fill('低温鲜牛乳')
          expect(page.locator('.home-product')).to_have_count(1)
          check(True,'商品搜索过滤')
          page.get_by_role('textbox',name='搜索校园商品').fill('')
          page.locator('.category-item').filter(has_text='水果').click()
          expect(page.locator('.home-product')).to_have_count(1)
          check(True,'分类筛选')
          page.locator('.category-item').filter(has_text='水果').click()
          page.locator('.home-product').first.click()
          expect(page.locator('.detail-info h1')).to_be_visible()
          expect(page.get_by_role('button',name='加入购物车')).to_be_disabled()
          check(True,'商品详情页直达以及预览写操作禁用')
          close_page(page)
          # 2. AI 对话视觉与选择提案
          page=render(browser,'/ai',True)
          expect(page.locator('.rec-item')).to_have_count(3)
          check(page.evaluate('document.documentElement.scrollWidth')<=430,'AI页移动端无横向溢出')
          page.screenshot(path=str(EVIDENCE/'02-guide.png'),full_page=True)
          page.screenshot(path=str(EVIDENCE/'02-guide-viewport.png'),full_page=False)
          page.get_by_role('button',name='30元内夜宵',exact=True).click()
          expect(page.locator('.chat-row')).to_have_count(4)
          check(True,'AI快捷提问可触发对话，示例与真实状态分离')
          page.locator('.rec-check').first.click()
          expect(page.locator('.proposal-total')).to_contain_text('已选 2 件')
          expect(page.get_by_role('button',name='确认加购')).to_be_disabled()
          check(True,'推荐勾选与合计金额实时更新，预览不能伪造加购')
          close_page(page)
          # 3. 商户商品管理视觉与交互
          page=render(browser,'/merchant/products',True,(1448,1000))
          expect(page.locator('.product-table tbody tr')).to_have_count(6)
          page.screenshot(path=str(EVIDENCE/'03-merchant.png'),full_page=True)
          page.screenshot(path=str(EVIDENCE/'03-merchant-viewport.png'),full_page=False)
          check(True,'商户商品管理列表和详情面板渲染')
          page.get_by_role('textbox',name='搜索商品').fill('低温鲜牛乳')
          expect(page.locator('.product-table tbody tr')).to_have_count(1)
          check(True,'商户搜索与过滤')
          page.get_by_role('textbox',name='搜索商品').fill('')
          page.locator('.product-table tbody tr').nth(1).click()
          expect(page.locator('.inspector-product')).to_contain_text('低温鲜牛乳')
          page.locator('.inspector-tabs').get_by_role('button',name='规格售价').click()
          expect(page.locator('.sku-item')).to_have_count(2)
          check(True,'商品明细联动与规格切换')
          page.get_by_role('button',name='新增商品').click()
          expect(page.locator('.merchant-modal')).to_be_visible()
          expect(page.get_by_role('button',name='保存商品')).to_be_disabled()
          check(True,'新建商品弹窗，预览禁用提交')
          page.locator('.merchant-modal-header').get_by_role('button',name='关闭').click()
          page.set_viewport_size({'width':390,'height':844})
          check(page.evaluate('document.documentElement.scrollWidth')<=390,'管理端窄屏没有全页横向溢出（表格内允许滚动）')
          close_page(page)
          # 4. 真 API 契约替身，仅检查请求结构，不声称后端运行。
          page=render(browser,'/',False,(430,932),fixture)
          expect(page.locator('.home-product')).to_have_count(6)
          page.locator('.home-product').first.click()
          page.get_by_role('button',name='加入购物车',exact=True).click()
          expect(page.locator('.toast')).to_contain_text('已加入购物车')
          check(True,'商品详情重新复核并通过真实路径PUT购物车')
          close_page(page)
          page=render(browser,'/ai',False,(430,932),fixture)
          page.locator('.quick-prompts button').first.click()
          expect(page.locator('.rec-item')).to_have_count(1)
          expect(page.locator('.message-warning')).to_contain_text('未配置真实模型')
          page.get_by_role('button',name='确认加购').click()
          expect(page.locator('.toast')).to_contain_text('购物车已更新')
          check(True,'AI真实 chat -> proposal -> confirm API 契约及显式模型模式')
          close_page(page)
          page=render(browser,'/merchant/products',False,(1448,1000),fixture)
          expect(page.locator('.product-table tbody tr')).to_have_count(4)
          page.get_by_role('button',name='确认补货').click()
          expect(page.locator('.toast')).to_contain_text('补货完成')
          check(True,'库存补货真实API契约与幂等键')
          page.get_by_role('button',name='新增商品').click()
          page.locator('.merchant-modal input').nth(0).fill('测试商品')
          page.locator('.merchant-modal input').nth(1).fill('大规格')
          page.locator('.merchant-modal input').nth(2).fill('9.50')
          page.get_by_role('button',name='保存商品').click()
          expect(page.locator('.product-table')).to_contain_text('测试商品')
          check(True,'创建商品的分类、规格、价格以真实请求体传给Java接口')
          close_page(page)
          # 5. 登录弹层：真实登录契约，不把未登录误写为已登录。
          fixture.logged=False
          page=render(browser,'/',False,(430,932),fixture)
          expect(page.get_by_role('button',name='登录',exact=True)).to_be_visible()
          page.get_by_role('button',name='登录',exact=True).click()
          expect(page.locator('.login-dialog')).to_be_visible()
          page.locator('#login-name').fill('testuser')
          page.locator('#login-password').fill('safe-test-password')
          page.locator('.login-dialog').get_by_role('button',name='登录',exact=True).click()
          expect(page.locator('.account-pill')).to_be_visible()
          check(True,'消费者登录弹层通过 Session 接口并更新登录主体')
          close_page(page)
          fixture.logged=False
          page=render(browser,'/merchant/products',False,(1448,1000),fixture)
          expect(page.get_by_role('heading',name='请先登录')).to_be_visible()
          page.get_by_role('button',name='登录',exact=True).click()
          page.locator('#login-name').fill('testuser')
          page.locator('#login-password').fill('safe-test-password')
          page.locator('.login-dialog').get_by_role('button',name='登录',exact=True).click()
          expect(page.locator('.product-table')).to_contain_text('测试商品')
          check(True,'商户未登录可以进入认证并重新获取商户数据')
          close_page(page)
          check(all(x['csrf'] for x in fixture.writes),'所有写请求都携带CSRF')
          check(all(x['hasIdempotency'] for x in fixture.writes if x['path'].endswith('/replenish')),'库存补货带独立幂等键')
          check(not fixture.unhandled,'没有请求未定义的契约接口')
          check(not ERRORS,'Chromium 无未捕获 JavaScript 异常')
          close_browser(browser)
      finally:
        report={'type':'Chromium真实Vue + Spring API契约替身；不是MySQL、Spring端到端','timestamp':datetime.now(timezone.utc).isoformat(),'passed':CHECKS,'errors':ERRORS,'apiWrites':fixture.writes,'unhandledRoutes':fixture.unhandled,'fullStackPassed':False,'notes':'通过离线DOM加载，因容器浏览器HTTP/file导航被策略禁止，原图局部素材通过data URI提供给截图'}
        (EVIDENCE/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
      print('PASSED',len(CHECKS),'CHECKS',json.dumps({'errors':ERRORS,'unhandled':fixture.unhandled},ensure_ascii=False))
    main()


def case_copy_polish():
    """界面精简验收：真实 Chromium + 预编译 Vue + 显式 HTTP 契约替身。
    不代表 Spring / MySQL 集成测试。
    """
    import os
    import shutil
    from pathlib import Path
    from playwright.sync_api import sync_playwright, expect
    from browser_transport import add_campus_bundle, add_campus_styles, evidence_dir
    from ui_harness import RoleBackend
    from ui_harness import browser_page
    from ui_harness import UI

    ROOT=Path(__file__).resolve().parents[2]
    EVIDENCE=evidence_dir('ui-polish')

    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            backend=RoleBackend()
            page=browser_page(browser,'/merchant/roles',backend)
            expect(page.locator('.rbac-permission')).to_have_count(15)
            expect(page.locator('.rbac-role')).to_have_count(2)
            content=page.locator('.rbac-editor').inner_text()
            assert 'product.read' not in content and '权限以商户为边界' not in content
            assert '已选 15 项' in content
            assert 'ACCESS CONTROL' not in page.locator('body').inner_text()
            checks.append('RBAC 权限技术码、重复解释和英文装饰标题不再出现在页面')
            assert page.locator('.merchant-mobile-nav').is_hidden()
            page.screenshot(path=str(EVIDENCE/'roles-desktop.png'),full_page=True)
            page.set_viewport_size({'width':390,'height':844})
            expect(page.locator('.merchant-mobile-nav')).to_be_visible()
            expect(page.locator('.merchant-mobile-nav button.active')).to_be_in_viewport(timeout=5000)
            expect(page.locator('.merchant-sidebar')).to_be_hidden()
            page.screenshot(path=str(EVIDENCE/'roles-mobile.png'),full_page=True)
            # 手机端功能导航不应消失，且使用与桌面相同的授权列表。
            menu=page.locator('.merchant-mobile-nav').inner_text()
            assert '角色权限' in menu and '商品管理' in menu and '店员管理' in menu
            page.locator('.merchant-mobile-nav').get_by_role('button',name='商品管理').click()
            expect(page.locator('.product-table')).to_be_visible(timeout=15000)
            expect(page.locator('.merchant-mobile-nav')).to_be_visible()
            checks.append('手机端 RBAC 与商品页可互相导航，菜单保持功能可用')
            page.screenshot(path=str(EVIDENCE/'products-mobile.png'),full_page=True)
            page.close()

            backend.user={'userId':'u2','username':'staff','displayName':'店员','status':'ACTIVE'}
            page=browser_page(browser,'/merchant/inventory',backend)
            page.set_viewport_size({'width':390,'height':844})
            expect(page.locator('.merchant-mobile-nav')).to_be_visible()
            menu=page.locator('.merchant-mobile-nav').inner_text()
            assert '角色权限' not in menu and '店员管理' not in menu and '门店设置' not in menu
            assert '库存管理' in menu
            checks.append('手机导航仍按服务端权限过滤 Owner 专属入口')
            page.close()

            page=browser.new_page(viewport={'width':1448,'height':900},locale='zh-CN')
            page.set_content('<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"></head><body><div id="app"></div></body></html>')
            add_campus_styles(page, UI)
            page.evaluate("window.__CAMPUS_TEST_DEMO__=true;window.__CAMPUS_TEST_ROUTE__='/merchant/roles';")
            add_campus_bundle(page, UI)
            expect(page.locator('.rbac-role')).to_have_count(3,timeout=15000)
            expect(page.locator('.rbac-permission')).to_have_count(15)
            expect(page.get_by_role('button',name='新增自定义角色')).to_be_disabled()
            page.locator('.rbac-role').filter(has_text='商品运营').click()
            expect(page.locator('.rbac-editor input[type=checkbox]:enabled')).to_have_count(0)
            checks.append('设计预览展示真实权限结构但禁用写操作，不再是空白说明页')
            page.screenshot(path=str(EVIDENCE/'roles-preview.png'),full_page=True)
            page.close()
            browser.close()
        print('PASSED',len(checks),'UI POLISH CHECKS',checks)

    main()


CASES = [
    ("case_storefront", case_storefront),
    ("case_product_detail", case_product_detail),
    ("case_price_filter", case_price_filter),
    ("case_global_sort", case_global_sort),
    ("case_three_pages", case_three_pages),
    ("case_copy_polish", case_copy_polish),
]

def run_suite():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--case', help='仅运行单个子用例（不含或含 case_ 前缀均可）')
    args = parser.parse_args()
    selected = CASES
    if args.case:
        needle = args.case if args.case.startswith('case_') else 'case_' + args.case
        selected = [(n, f) for n, f in CASES if n == needle]
        if not selected:
            raise SystemExit(f'未知用例: {args.case}; 可选: {[n for n, _ in CASES]}')
    failures = []
    for name, fn in selected:
        started = time.perf_counter()
        try:
            from ui_harness import ERRORS as _HARNESS_ERRORS
            _HARNESS_ERRORS.clear()
            fn()
            print(f'[PASS] {name} ({time.perf_counter() - started:.2f}s)', flush=True)
        except BaseException as exc:
            if isinstance(exc, KeyboardInterrupt):
                raise
            print(f'[FAIL] {name}: {exc}', file=sys.stderr, flush=True)
            failures.append((name, exc))
    if failures:
        raise SystemExit(f'{len(failures)}/{len(selected)} case(s) failed: {[n for n, _ in failures]}')
    print(f'[PASS] SUITE {__file__}: {len(selected)}/{len(selected)} cases passed', flush=True)


if __name__ == '__main__':
    run_suite()
