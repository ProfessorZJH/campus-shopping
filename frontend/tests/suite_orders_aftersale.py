#!/usr/bin/env python3
"""购物车结算确认、订单自提快照、售后处理历程与退款恢复契约测试套组（整合原 4 份 ui_*.py）。

真实 Chromium + 打包 Vue + 显式 API 契约替身（不替代真实 Java/MySQL 联调）。
"""
import argparse
import sys
import time

def case_checkout_confirmation():
    """结算确认契约测试：真实打包 Vue + 显式 API 替身，验证刷新、失败恢复与幂等。"""
    import json
    import os
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, close_page, ERRORS

    NOW = '2026-11-06T10:00:00Z'


    class CheckoutBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.cart = [
                {
                    'merchantId': 'm1',
                    'merchantName': '林间文具铺（测试）',
                    'skuId': 'sku0',
                    'title': '书写顺滑中性笔',
                    'specKey': '标准装',
                    'imageUrl': '',
                    'priceCent': 1200,
                    'quoteVersion': 1,
                    'quantity': 2,
                    'available': 30,
                    'sellable': True,
                }
            ]
            self.cart_reads = 0
            self.fail_cart = 0
            self.order_reject = False
            self.order_bodies = []

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            if route.request.method == 'GET' and path == '/cart':
                self.cart_reads += 1
                if self.fail_cart:
                    self.fail_cart -= 1
                    route.fulfill(status=200, json=self.data(None, 'G0001', '购物车刷新失败'))
                    return
                route.fulfill(status=200, json=self.data(self.cart))
                return
            if route.request.method == 'POST' and path == '/orders':
                if route.request.headers.get('x-csrf-token') != self.csrf:
                    route.fulfill(status=403, json=self.data(None, 'A0005', '安全令牌错误'))
                    return
                body = route.request.post_data_json
                self.order_bodies.append(
                    {
                        'body': body,
                        'key': route.request.headers.get('idempotency-key'),
                    }
                )
                if self.order_reject:
                    route.fulfill(status=200, json=self.data(None, 'C0002', '价格或库存已变化'))
                    return
                order = {
                    'orderId': 'o-checkout',
                    'buyerId': 'u1',
                    'merchantId': body['merchantId'],
                    'merchantName': '林间文具铺（测试）',
                    'storeId': 's1',
                    'status': 'PENDING_PAYMENT',
                    'totalCent': sum(
                        item['expectedPriceCent'] * item['quantity'] for item in body['items']
                    ),
                    'deadline': NOW,
                    'createdAt': NOW,
                    'items': [
                        {
                            'skuId': item['skuId'],
                            'title': '书写顺滑中性笔',
                            'specKey': '标准装',
                            'imageUrl': '',
                            'unitPriceCent': item['expectedPriceCent'],
                            'quantity': item['quantity'],
                        }
                        for item in body['items']
                    ],
                    'pickup': None,
                    'afterSale': None,
                }
                self.orders.append(order)
                self.cart = []
                route.fulfill(status=200, json=self.data(order))
                return
            return super().handle(route)


    HOLD_ORDERS = """() => {
      const original = window.fetch;
      window.__orderPending = [];
      window.fetch = (url, options = {}) => {
        if (String(url).endsWith('/orders') && (options.method || 'GET') === 'POST') {
          return new Promise((resolve, reject) =>
            window.__orderPending.push({ resolve, reject, headers: options.headers, body: options.body })
          );
        }
        return original(url, options);
      };
    }"""


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),
                args=['--no-sandbox'],
            )

            # 1. 确认前刷新失败保留选择，重试后展示最新价格与门店信息。
            backend = CheckoutBackend()
            page = browser_page(browser, '/cart', backend)
            expect(page.locator('.cart-line')).to_contain_text('¥12')
            backend.cart[0]['priceCent'] = 1500
            backend.cart[0]['quoteVersion'] = 2
            backend.fail_cart = 1
            page.get_by_role('button', name='提交订单').click()
            expect(page.locator('.checkout-confirm .status-panel--error')).to_contain_text('购物车刷新失败')
            assert not backend.order_bodies
            page.get_by_role('button', name='重新加载').click()
            expect(page.locator('.checkout-confirm')).to_contain_text('林间文具铺（测试）')
            expect(page.locator('.checkout-confirm')).to_contain_text('图书馆一层东侧')
            expect(page.locator('.checkout-confirm')).to_contain_text('¥15')
            expect(page.locator('.checkout-confirm')).to_contain_text('模拟支付')
            checks.append('确认层重新读取购物车与门店，刷新失败可重试且不提交旧内容')
            close_page(page)

            # 2. 连续点击只发出一次请求；结果未知后同内容重试复用幂等键。
            backend = CheckoutBackend()
            page = browser_page(browser, '/cart', backend, before_mount=HOLD_ORDERS)
            page.get_by_role('button', name='提交订单').click()
            expect(page.locator('.checkout-confirm')).to_contain_text('确认下单（模拟支付）')
            confirm = page.get_by_role('button', name='确认下单（模拟支付）')
            confirm.click()
            page.wait_for_function('window.__orderPending.length === 1')
            assert page.locator('.checkout-actions .teal-button').is_disabled()
            first_key = page.evaluate("window.__orderPending[0].headers['Idempotency-Key']")
            page.evaluate("window.__orderPending[0].reject(new TypeError('Failed to fetch'))")
            expect(page.locator('.checkout-confirm .mobile-hint')).to_contain_text('提交结果未知')
            page.get_by_role('button', name='确认下单（模拟支付）').click()
            page.wait_for_function('window.__orderPending.length === 2')
            second_key = page.evaluate("window.__orderPending[1].headers['Idempotency-Key']")
            assert first_key == second_key
            checks.append('提交中禁用确认按钮且只发出一次请求；未知结果可直接重试并沿用同一幂等键')

            order = {
                'orderId': 'o-checkout',
                'buyerId': 'u1',
                'merchantId': 'm1',
                'merchantName': '林间文具铺（测试）',
                'storeId': 's1',
                'status': 'PENDING_PAYMENT',
                'totalCent': 2400,
                'deadline': NOW,
                'createdAt': NOW,
                'items': [],
                'pickup': None,
                'afterSale': None,
            }
            backend.orders.append(order)
            page.evaluate(
                """order => window.__orderPending[1].resolve(
                  new Response(JSON.stringify({code:'0000', info:'成功', data:order}),
                    {status:200, headers:{'Content-Type':'application/json'}})
                )""",
                order,
            )
            page.wait_for_function("location.hash.includes('/orders/o-checkout')")
            checks.append('确认成功后进入可识别订单详情')
            close_page(page)

            # 3. 业务拒绝停留在确认层并保留可刷新内容。
            backend = CheckoutBackend()
            backend.order_reject = True
            page = browser_page(browser, '/cart', backend)
            page.get_by_role('button', name='提交订单').click()
            expect(page.locator('.checkout-confirm')).to_contain_text('确认下单（模拟支付）')
            page.get_by_role('button', name='确认下单（模拟支付）').click()
            expect(page.locator('.checkout-confirm .inline-error')).to_contain_text('价格或库存已变化')
            assert not backend.orders
            assert '/orders/' not in page.evaluate('location.hash')
            backend.order_reject = False
            page.get_by_role('button', name='刷新确认信息').click()
            page.get_by_role('button', name='确认下单（模拟支付）').click()
            page.wait_for_function("location.hash.includes('/orders/o-checkout')")
            checks.append('业务拒绝保留确认内容并允许刷新后重新提交')
            close_page(page)

            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'CHECKOUT CONFIRMATION UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_order_snapshot():
    """订单自提地点快照契约测试：真实打包 Vue + 显式 API 替身。"""
    import json
    import os
    import shutil
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, close_page, ERRORS
    from ui_harness import order


    class SnapshotBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.orders = [order()]
            self.orders[0].update(
                {'pickupStoreName': '图书馆店', 'pickupLocation': '图书馆一层东侧'}
            )


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),
                args=['--no-sandbox'],
            )
            backend = SnapshotBackend()
            page = browser_page(browser, '/orders/order-1', backend)
            expect(page.locator('.pickup-location')).to_contain_text('图书馆店 · 图书馆一层东侧')
            backend.shops[0]['location'] = '商户后来修改的新地点'
            page.get_by_role('button', name='刷新').click()
            expect(page.locator('.pickup-location')).to_contain_text('图书馆一层东侧')
            assert '新地点' not in page.locator('.pickup-location').inner_text()
            checks.append('订单详情展示下单时自提快照，商户改址不改写历史')
            close_page(page)

            backend = SnapshotBackend()
            backend.orders[0].pop('pickupStoreName')
            backend.orders[0].pop('pickupLocation')
            page = browser_page(browser, '/orders/order-1', backend)
            card = page.locator('.detail-card').first
            expect(card).to_contain_text('历史自提地点未记录')
            expect(card).to_contain_text('当前门店')
            expect(card).to_contain_text('非下单时快照')
            checks.append('旧订单缺快照时明确未记录，当前门店信息另行标注')
            close_page(page)

            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'ORDER PICKUP SNAPSHOT UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_after_sale_history():
    """订单时间线与售后处理历程契约测试：真实打包 Vue + 显式 API 替身。"""
    import json
    import os
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, close_page, ERRORS
    from ui_harness import order

    NOW = '2026-11-06T10:00:00Z'


    def event(event_id, event_type, role='BUYER', reason=''):
        return {
            'eventId': event_id,
            'type': event_type,
            'occurredAt': NOW,
            'actorRole': role,
            'reason': reason,
        }


    class HistoryBackend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.after_sale_status = 'REQUESTED'
            self.admin_after_sale_status = 'DISPUTED'
            self.orders = [order()]
            self.orders[0].update(
                {
                    'pickupStoreName': '图书馆店',
                    'pickupLocation': '图书馆一层东侧',
                    'events': [
                        event('e1', 'ORDER_CREATED'),
                        event('e2', 'PAYMENT_SUCCEEDED'),
                        event('e3', 'REFUND_REQUESTED', 'BUYER', '无法自提'),
                        event('e4', 'MERCHANT_REJECTED', 'MERCHANT', '请到店处理'),
                        event('e5', 'REFUND_DISPUTED'),
                    ],
                }
            )

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            if path in ('/merchants/m1/aftersales/page', '/admin/aftersales/page'):
                items = [
                    {
                        'id': 'sale-1',
                        'orderId': 'order-1',
                        'status': self.admin_after_sale_status if path.startswith('/admin/') else self.after_sale_status,
                        'reason': '无法自提',
                    }
                ]
                route.fulfill(status=200, json=self.data({'items': items, 'page': 1, 'size': 10, 'total': 1, 'hasNext': False}))
                return
            if path == '/merchants/m1/orders/order-1/after-sale-history':
                route.fulfill(status=200, json=self.data(self.orders[0]['events']))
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
            backend = HistoryBackend()
            page = browser_page(browser, '/orders/order-1', backend)
            timeline = page.locator('.order-timeline')
            expect(timeline).to_contain_text('已下单')
            expect(timeline).to_contain_text('已付款')
            expect(timeline).to_contain_text('申请退款')
            expect(timeline).to_contain_text('商户驳回退款')
            expect(timeline).to_contain_text('请到店处理')
            expect(timeline).to_contain_text('申请平台介入')
            checks.append('消费者订单时间线按真实事件展示阶段、时间和原因')
            close_page(page)

            backend = HistoryBackend()
            backend.orders[0].update({'afterSale': {'status': 'REQUESTED'}, 'events': []})
            page = browser_page(browser, '/orders/order-1', backend)
            expect(page.locator('.order-timeline')).to_contain_text('历史进度未记录')
            expect(page.locator('.token-card')).to_contain_text('退款处理中')
            assert page.get_by_role('button', name='领取自提凭证').count() == 0
            checks.append('退款处理中暂停凭证，旧订单无事件时明确历史缺失')
            close_page(page)

            backend = HistoryBackend()
            page = browser_page(browser, '/merchant/aftersales', backend)
            expect(page.locator('.ops-list-line')).to_contain_text('order-1')
            page.get_by_role('button', name='审核').click()
            history = page.locator('.review-history')
            expect(history).to_contain_text('申请退款')
            expect(history).to_contain_text('商户驳回退款')
            expect(history).to_contain_text('请到店处理')
            checks.append('商户售后审核复用订单历史，展示前序申请与拒绝原因')
            close_page(page)

            backend = HistoryBackend()
            page = browser_page(browser, '/admin/disputes', backend)
            expect(page.locator('.dispute-line')).to_contain_text('order-1')
            page.get_by_role('button', name='查看处理').click()
            history = page.locator('.review-history')
            expect(history).to_contain_text('申请退款')
            expect(history).to_contain_text('申请平台介入')
            checks.append('平台争议详情展示共享售后历程，可追溯前序决定')
            close_page(page)

            backend = HistoryBackend()
            backend.after_sale_status = 'REFUNDED'
            page = browser_page(browser, '/merchant/aftersales', backend)
            page.get_by_role('button', name='查看历程').click()
            expect(page.locator('.review-history')).to_contain_text('商户驳回退款')
            expect(page.get_by_role('button', name='同意退款')).to_have_count(0)
            checks.append('商户已处理售后仍可查看只读历程，不再显示裁决按钮')
            close_page(page)

            backend = HistoryBackend()
            backend.admin_after_sale_status = 'REFUNDED'
            page = browser_page(browser, '/admin/disputes', backend)
            page.get_by_role('button', name='查看历程').click()
            expect(page.locator('.review-history')).to_contain_text('申请平台介入')
            expect(page.get_by_role('button', name='批准退款')).to_have_count(0)
            checks.append('平台已处理售后仍可查看只读历程，裁决按钮仅对争议中显示')
            close_page(page)

            assert not ERRORS, ERRORS
            browser.close()
        print('PASSED', len(checks), 'ORDER/AFTER-SALE HISTORY UI CONTRACT CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_refund_recovery():
    """M1 退款失败恢复回归：真实 Chromium + 交付 JS + 明确标注的 API 契约替身。

    覆盖业务拒绝、成功清理、写成功但刷新失败、提交中重复点击和切换订单后的迟到响应。
    契约替身不代表 Spring/MySQL 端到端。
    运行: python frontend/tests/ui_refund_recovery.py
    """
    import json
    import os
    import re
    import shutil
    from urllib.parse import urlparse

    from playwright.sync_api import sync_playwright, expect

    from browser_transport import add_campus_styles, track_bindings, close_page, close_browser
    from ui_harness import BackendContractDouble, DEADLINE, NOW
    from ui_harness import UI, fixture_call

    ERRORS = []

    FETCH_DOUBLE = """(holdRefund) => {
      window.__pendingRefunds = [];
      window.__holdRefund = holdRefund;
      window.fetch = async (url, options = {}) => {
        const address = String(url);
        if (window.__holdRefund && address.includes('/refunds')) {
          return new Promise((resolve) => window.__pendingRefunds.push({ url: address, resolve }));
        }
        const reply = await window.__contractApi({
          url: address,
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body,
        });
        return new Response(reply.body, {
          status: reply.status,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      window.__releaseRefund = (payload) => {
        const [entry] = window.__pendingRefunds.splice(0, 1);
        if (!entry) throw new Error('没有挂起的退款请求');
        entry.resolve(
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      };
    }"""


    def refund_order(order_id):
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


    class RefundBackend(BackendContractDouble):
        def __init__(self):
            super().__init__()
            self.logged = True
            self.refund_mode = 'reject'
            self.fail_order_reads = False
            self.refund_reasons = []
            self.orders = [refund_order('order-1'), refund_order('order-2')]

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            body = route.request.post_data_json if route.request.post_data else {}
            if re.fullmatch(r'/orders/[^/]+/refunds', path) and route.request.method == 'POST':
                self.refund_reasons.append(body['reason'])
                if self.refund_mode == 'reject':
                    route.fulfill(status=200, json=self.data(None, 'T0001', '该订单当前不可申请退款'))
                    return
                order = next(x for x in self.orders if x['orderId'] == path.split('/')[2])
                if self.refund_mode == 'accept_refresh_fail':
                    self.fail_order_reads = True
                route.fulfill(
                    status=200,
                    json=self.data(
                        {
                            'id': 'sale-1',
                            'orderId': order['orderId'],
                            'status': 'REQUESTED',
                            'reason': body['reason'],
                        }
                    ),
                )
                return
            if self.fail_order_reads and re.fullmatch(r'/orders/[^/]+', path) and route.request.method == 'GET':
                route.fulfill(status=500, json=self.data(None, 'G0001', '订单刷新失败'))
                return
            return super().handle(route)


    def open_order(browser, fixture, route, hold_refund=False):
        page = browser.new_page(viewport={'width': 430, 'height': 932}, locale='zh-CN')
        page.on('pageerror', lambda exc: ERRORS.append(str(exc)))
        page.set_content(
            '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
            '<body><div id="app"></div></body></html>'
        )
        add_campus_styles(page, UI)
        page.evaluate(
            """(route) => {
              window.__CAMPUS_TEST_DEMO__ = false;
              window.__CAMPUS_TEST_ROUTE__ = route;
              window.__CAMPUS_UI_TEST_IMAGES__ = {};
              if (!crypto.randomUUID) crypto.randomUUID = () => String(Date.now()) + Math.random();
            }""",
            route,
        )
        page.expose_binding('__contractApi', fixture_call(fixture))
        track_bindings(page)
        page.evaluate(FETCH_DOUBLE, hold_refund)
        page.add_script_tag(path=str(UI / 'ui.bundle.js'))
        expect(page.locator('.application')).to_have_count(1)
        return page


    def fill_refund(page, reason):
        page.get_by_role('button', name='申请退款', exact=True).click()
        page.locator('form.detail-card textarea').fill(reason)


    def main():
        checks = []
        launch = {'headless': True, 'args': ['--no-sandbox']}
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        if executable:
            launch['executable_path'] = executable
        with sync_playwright() as p:
            browser = p.chromium.launch(**launch)
            fixture = RefundBackend()

            # 1. 业务拒绝：失败必须保留原因和表单，不能当作成功清理。
            page = open_order(browser, fixture, '/orders/order-1')
            fill_refund(page, '商品缺货，申请退款')
            page.get_by_role('button', name='提交退款申请', exact=True).click()
            expect(page.locator('.toast')).to_contain_text('该订单当前不可申请退款')
            expect(page.locator('form.detail-card textarea')).to_be_visible()
            assert page.locator('form.detail-card textarea').input_value() == '商品缺货，申请退款'
            assert fixture.refund_reasons == ['商品缺货，申请退款']
            checks.append('业务拒绝后保留退款原因和表单')
            close_page(page)

            # 2. 业务成功：只有成功才关闭表单并清空原因。
            fixture.refund_mode = 'accept'
            fixture.refund_reasons = []
            page = open_order(browser, fixture, '/orders/order-1')
            fill_refund(page, '未提货申请退款')
            page.get_by_role('button', name='提交退款申请', exact=True).click()
            expect(page.locator('.toast')).to_contain_text('操作成功')
            expect(page.locator('form.detail-card')).to_have_count(0)
            page.get_by_role('button', name='申请退款', exact=True).click()
            expect(page.locator('form.detail-card textarea')).to_have_value('')
            assert fixture.refund_reasons == ['未提货申请退款']
            checks.append('业务成功后才关闭表单并清空原因')
            close_page(page)

            # 3. 写成功但刷新失败：提示刷新问题，不诱导再次提交。
            fixture.refund_mode = 'accept_refresh_fail'
            fixture.refund_reasons = []
            fixture.fail_order_reads = False
            page = open_order(browser, fixture, '/orders/order-1')
            fill_refund(page, '刷新失败仍应提示成功')
            page.get_by_role('button', name='提交退款申请', exact=True).click()
            expect(page.locator('.toast')).to_contain_text('刷新失败')
            expect(page.locator('form.detail-card')).to_have_count(0)
            expect(page.locator('.status-panel--error')).to_contain_text('订单刷新失败')
            expect(page.get_by_role('button', name='重新加载')).to_be_visible()
            assert fixture.refund_reasons == ['刷新失败仍应提示成功']
            checks.append('写成功但刷新失败时区分提示且不重复提交')
            close_page(page)

            # 4. 提交中重复点击：请求未完成前不得再发一次。
            fixture.refund_mode = 'accept'
            fixture.refund_reasons = []
            fixture.fail_order_reads = False
            page = open_order(browser, fixture, '/orders/order-1', hold_refund=True)
            fill_refund(page, '重复点击只提交一次')
            submit = page.get_by_role('button', name='提交退款申请', exact=True)
            submit.click()
            expect(submit).to_be_disabled()
            submit.click(force=True)
            page.wait_for_timeout(120)
            assert page.evaluate('window.__pendingRefunds.length') == 1
            page.evaluate("window.__releaseRefund({code:'0000',info:'成功',data:{}})")
            expect(page.locator('.toast')).to_contain_text('操作成功')
            checks.append('提交中重复点击只发一次退款请求')
            close_page(page)

            # 5. 切换订单后的迟到响应：不得修改新订单的表单或提示成功。
            page = open_order(browser, fixture, '/orders/order-1', hold_refund=True)
            fill_refund(page, '旧订单退款请求')
            page.get_by_role('button', name='提交退款申请', exact=True).click()
            expect(page.get_by_role('button', name='提交退款申请', exact=True)).to_be_disabled()
            page.evaluate("location.hash='/orders/order-2'")
            expect(page.locator('.order-metadata')).to_contain_text('order-2')
            fill_refund(page, '新订单尚未提交')
            page.evaluate("window.__releaseRefund({code:'0000',info:'成功',data:{}})")
            page.wait_for_timeout(300)
            toast = page.locator('.toast')
            assert toast.count() == 0 or '操作成功' not in toast.inner_text()
            expect(page.locator('form.detail-card textarea')).to_have_value('新订单尚未提交')
            checks.append('切换订单后迟到退款响应不污染新页面')
            close_page(page)

            assert not ERRORS, ERRORS
            close_browser(browser)
        print('PASSED', len(checks), 'REFUND RECOVERY CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


CASES = [
    ("case_checkout_confirmation", case_checkout_confirmation),
    ("case_order_snapshot", case_order_snapshot),
    ("case_after_sale_history", case_after_sale_history),
    ("case_refund_recovery", case_refund_recovery),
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
