#!/usr/bin/env python3
"""单运行时构建产物、设计系统、公共状态面板与扩展页面契约测试套组（整合原 6 份 ui_*.py）。

真实 Chromium + 打包 Vue + 显式 API 契约替身（不替代真实 Java/MySQL 联调）。
"""
import argparse
import os
import sys
import time

def case_shell_bundle():
    """M1 单运行时与离线/静态服务回归：真实 Chromium 加载生成产物。

    在带 CSP 的同源静态服务下验证 index.html/offline.html 只加载一个 Vue 运行时，
    不请求 vendor 全局副本，且页面能挂载。API 由路由拦截替身返回，不代表 Java/MySQL 端到端。
    运行: python frontend/tests/ui_shell_bundle.py
    """
    import json
    import os
    import shutil
    import threading
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from pathlib import Path
    from urllib.parse import urlparse

    from playwright.sync_api import sync_playwright, expect

    from browser_transport import close_browser, resolve_built_ui_dir
    check_design_system = case_design_system

    ROOT = Path(__file__).resolve().parents[2]
    UI = ROOT / 'frontend'
    STATIC = resolve_built_ui_dir(UI)
    ERRORS = []
    CONSOLE = []


    class StaticHandler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def end_headers(self):
            # 与 SessionSecurityConfig.cspPolicy 保持一致；允许同源脚本、QuickJS WASM 与同源 Worker。
            self.send_header(
                'Content-Security-Policy',
                "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; "
                "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
                "base-uri 'self'; frame-ancestors 'none'",
            )
            super().end_headers()


    class OfflineFallbackHandler(StaticHandler):
        """离线入口 offline.html 保留在 frontend/，打包脚本 ui.bundle.js 与 chunks/ 从构建产物目录提供。"""

        def translate_path(self, path):
            primary = Path(super().translate_path(path))
            if primary.exists():
                return str(primary)
            clean = urlparse(path).path.lstrip('/')
            if clean:
                fallback = (STATIC / clean).resolve()
                if (STATIC == fallback.parent or STATIC in fallback.parents) and fallback.exists():
                    return str(fallback)
            return str(primary)


    def api_reply(path):
        if path == '/auth/me':
            return 401, {'code': 'A0004', 'info': '请先登录', 'data': None}
        if path == '/auth/csrf':
            return 200, {'code': '0000', 'info': '成功', 'data': {'headerName': 'X-CSRF-TOKEN', 'token': 'fixture'}}
        if path.endswith('/page'):
            data = {'items': [], 'page': 1, 'size': 20, 'total': 0, 'hasNext': False}
        else:
            data = []
        return 200, {'code': '0000', 'info': '成功', 'data': data}


    def route_api(route):
        path = urlparse(route.request.url).path.removeprefix('/api/v1')
        status, body = api_reply(path)
        route.fulfill(status=status, content_type='application/json', body=json.dumps(body, ensure_ascii=False))


    def open_page(browser, base, name):
        page = browser.new_page(viewport={'width': 1280, 'height': 900}, locale='zh-CN')
        page.on('pageerror', lambda exc: ERRORS.append(f'{name}: {exc}'))
        page.on(
            'console',
            lambda message: CONSOLE.append(message.text)
            if 'Content Security Policy' in message.text or 'Refused to' in message.text
            else None,
        )
        requested = []
        style_responses = []
        page.on('request', lambda request: requested.append(request.url))
        page.on(
            'response',
            lambda response: style_responses.append((urlparse(response.url).path, response.status))
            if '/src/styles/' in urlparse(response.url).path else None,
        )
        page.route('**/api/v1/**', route_api)
        page.goto(f'{base}/{name}', wait_until='load')
        try:
            expect(page.locator('.application')).to_have_count(1)
        except AssertionError:
            print('STATIC', STATIC, 'BASE', base, 'NAME', name, 'URL', page.url)
            print('PAGE ERRORS', ERRORS)
            print('CSP CONSOLE', CONSOLE)
            print('BODY', page.content()[:1200])
            raise
        return page, requested, style_responses


    def main():
        servers = [
            ThreadingHTTPServer(('127.0.0.1', 0), partial(StaticHandler, directory=str(STATIC))),
            ThreadingHTTPServer(('127.0.0.1', 0), partial(OfflineFallbackHandler, directory=str(UI))),
        ]
        for server in servers:
            threading.Thread(target=server.serve_forever, daemon=True).start()
        entries = [
            (f'http://127.0.0.1:{servers[0].server_address[1]}', 'index.html', 'Java 静态 index'),
            (f'http://127.0.0.1:{servers[1].server_address[1]}', 'offline.html', '离线 offline'),
        ]
        checks = []
        launch = {'headless': True, 'args': ['--no-sandbox']}
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        if executable:
            launch['executable_path'] = executable
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(**launch)
                for base, name, label in entries:
                    page, requested, style_responses = open_page(browser, base, name)
                    assert page.evaluate('typeof window.Vue === "undefined"'), f'{label}: 不再污染全局 window.Vue'
                    version = page.evaluate('document.querySelector("#app")?.__vue_app__?.version || ""')
                    assert version.startswith('3.'), version
                    assert page.locator('script[src*="vendor"]').count() == 0, label
                    assert page.locator('script:not([src])').count() == 0, label
                    assert not [url for url in requested if '/vendor/' in url], requested
                    assert page.evaluate('document.documentElement.scrollWidth') <= 1280
                    expected_styles = {f'/src/styles/{path.name}' for path in (UI / 'src/styles').glob('*.css')}
                    assert expected_styles == {path for path, status in style_responses if status == 200}
                    assert all(status == 200 for _, status in style_responses)
                    assert page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--gradient-brand').trim()")
                    expect(page.locator('.consumer-shell')).to_have_count(1)
                    assert 'gradient' in page.locator('.consumer-shell').evaluate(
                        '(element) => getComputedStyle(element).backgroundImage'
                    )
                    login = page.get_by_role('button', name='登录', exact=True)
                    login.focus()
                    page.keyboard.press('Enter')
                    dialog = page.locator('form.login-dialog')
                    expect(dialog).to_be_visible()
                    page.keyboard.press('Tab')
                    account = dialog.locator('#login-name')
                    expect(account).to_be_focused()
                    assert account.evaluate(
                        "(element) => element.matches(':focus-visible') && "
                        "getComputedStyle(element).outlineStyle === 'solid' && "
                        "getComputedStyle(element).outlineWidth === '3px'"
                    )
                    page.keyboard.press('Escape')
                    expect(dialog).to_have_count(0)
                    expect(login).to_be_focused()
                    checks.append(f'{label} 在 CSP 下只加载打包的单一 Vue 运行时')
                    checks.append(f'{label} 在 CSP 下加载全部样式模块并应用品牌变量')
                    checks.append(f'{label} 登录弹窗支持键盘焦点提示、Escape 和焦点恢复')
                    page.close()
                assert not CONSOLE, CONSOLE
                assert not ERRORS, ERRORS
                close_browser(browser)
        finally:
            for server in servers:
                server.shutdown()
        print('PASSED', len(checks), 'SHELL BUNDLE CHECKS', json.dumps(checks, ensure_ascii=False))


    main()
    check_design_system()


def case_design_system():
    """三端设计预览与响应式检查；不连接真实业务服务，也不代替后端验收。"""
    import os
    import shutil
    import threading
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from pathlib import Path
    from urllib.parse import urlparse

    from playwright.sync_api import expect, sync_playwright
    from browser_transport import resolve_built_ui_dir

    ROOT = Path(__file__).resolve().parents[2]
    STATIC = resolve_built_ui_dir(ROOT / 'frontend')
    ROUTES = (
        ('/', '.consumer-shell'),
        ('/cart', '.consumer-shell'),
        ('/orders', '.consumer-shell'),
        ('/ai', '.consumer-shell'),
        ('/product/preview-p1', '.consumer-shell'),
        ('/shops/preview-m1', '.consumer-shell'),
        ('/merchant/products', '.merchant-shell'),
        ('/merchant/orders', '.merchant-shell'),
        ('/admin/products', '.merchant-shell'),
    )


    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass


    def main():
        server = ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietHandler, directory=str(STATIC)))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f'http://127.0.0.1:{server.server_address[1]}'
        errors = []
        blocked = []
        checks = 0
        launch = {'headless': True, 'args': ['--no-sandbox']}
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        if executable:
            launch['executable_path'] = executable
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(**launch)
                for width in (320, 390, 1440):
                    for path, shell in ROUTES:
                        page = browser.new_page(viewport={'width': width, 'height': 900}, locale='zh-CN')
                        page.on('pageerror', lambda _: errors.append((path, width)))

                        def local_assets(route):
                            url = route.request.url
                            parsed = urlparse(url)
                            if url.startswith(base + '/') and not parsed.path.startswith(('/api/', '/media/')):
                                route.continue_()
                            else:
                                blocked.append((path, width))
                                route.abort()

                        page.route('**/*', local_assets)
                        page.goto(f'{base}/index.html?demo=1#{path}', wait_until='load')
                        expect(page.locator(shell)).to_have_count(1)
                        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (path, width)
                        assert page.evaluate(
                            "getComputedStyle(document.documentElement).getPropertyValue('--color-brand').trim()"
                        ), (path, width)
                        if shell == '.merchant-shell':
                            if width <= 560:
                                expect(page.locator('.merchant-mobile-nav')).to_be_visible()
                            else:
                                expect(page.locator('.merchant-sidebar')).to_be_visible()
                        if path == '/':
                            equal_gradient = page.evaluate('''() => {
                                const primary = document.createElement('button');
                                const wide = document.createElement('button');
                                primary.className = 'teal-button';
                                wide.className = 'primary-wide';
                                document.body.append(primary, wide);
                                const equal = getComputedStyle(primary).backgroundImage ===
                                    getComputedStyle(wide).backgroundImage;
                                primary.remove();
                                wide.remove();
                                return equal;
                            }''')
                            assert equal_gradient, width
                        checks += 1
                        page.close()
                browser.close()
            assert not blocked, blocked
            assert not errors, errors
        finally:
            server.shutdown()
            server.server_close()
        print(f'PASSED {checks} DESIGN PREVIEW CHECKS: 320/390/1440 px, three workspaces, no real APIs')


    main()


def case_status_panel():
    """M1 公共状态与表单反馈回归：真实 Chromium + 交付 JS + 明确标注的 API 契约替身。

    覆盖加载、空态、错误重试、提交中禁用、键盘操作与手机/桌面布局；
    契约替身不代表 Spring/MySQL 端到端。
    运行: python frontend/tests/ui_status_panel.py
    """
    import json
    import os
    import shutil
    from urllib.parse import urlparse

    from playwright.sync_api import sync_playwright, expect

    from browser_transport import add_campus_bundle, add_campus_styles, track_bindings, close_page, close_browser
    from ui_harness import BackendContractDouble, DEADLINE, NOW
    from ui_harness import UI, fixture_call

    ERRORS = []

    FETCH_DOUBLE = """({ holdOrder, holdChat }) => {
      window.__pendingOrders = [];
      window.__pendingChats = [];
      window.__streamResponse = (payload) => {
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
        return new Response(stream, {status:200, headers:{'Content-Type':'text/event-stream'}});
      };
      window.fetch = async (url, options = {}) => {
        const address = String(url);
        const method = options.method || 'GET';
        const isStream = address.includes('/ai/chat/stream');
        if (holdOrder && method === 'GET' && /\\/orders\\/order-1$/.test(address)) {
          return new Promise((resolve) => window.__pendingOrders.push({ url: address, resolve }));
        }
        if (holdChat && address.includes('/ai/chat')) {
          return new Promise((resolve) => window.__pendingChats.push({ url: address, resolve, isStream }));
        }
        const reply = await window.__contractApi({
          url: isStream ? address.replace('/ai/chat/stream', '/ai/chat') : address,
          method,
          headers: options.headers || {},
          body: options.body,
        });
        if (isStream) return window.__streamResponse(JSON.parse(reply.body));
        return new Response(reply.body, {
          status: reply.status,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      window.__releaseOrder = (payload) => {
        const [entry] = window.__pendingOrders.splice(0, 1);
        if (!entry) throw new Error('没有挂起的订单请求');
        entry.resolve(entry.isStream ? window.__streamResponse(payload) : new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      };
      window.__releaseChat = (payload) => {
        const [entry] = window.__pendingChats.splice(0, 1);
        if (!entry) throw new Error('没有挂起的导购请求');
        entry.resolve(entry.isStream ? window.__streamResponse(payload) : new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      };
    }"""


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


    class StatusBackend(BackendContractDouble):
        def __init__(self):
            super().__init__()
            self.logged = True
            self.fail_orders = 0
            self.fail_admin = 0
            self.fail_chat = 0
            self.fail_cart = 0
            self.admin_calls = 0
            self.orders = [order()]

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            method = route.request.method
            if method == 'GET' and path == '/cart' and self.fail_cart > 0:
                self.fail_cart -= 1
                route.fulfill(status=500, json=self.data(None, 'G0001', '购物车加载失败'))
                return
            if method == 'GET' and path == '/orders/order-1' and self.fail_orders > 0:
                self.fail_orders -= 1
                route.fulfill(status=500, json=self.data(None, 'G0001', '订单加载失败'))
                return
            if method == 'GET' and path == '/admin/merchants/page':
                self.admin_calls += 1
            if method == 'GET' and path == '/admin/merchants/page' and self.fail_admin > 0:
                self.fail_admin -= 1
                route.fulfill(status=500, json=self.data(None, 'G0001', '商户列表加载失败'))
                return
            if method == 'POST' and path == '/ai/chat' and self.fail_chat > 0:
                self.fail_chat -= 1
                route.fulfill(status=500, json=self.data(None, 'G0001', '导购服务暂不可用'))
                return
            return super().handle(route)


    def render(browser, fixture, route, size=(430, 932), hold_order=False, hold_chat=False):
        page = browser.new_page(viewport={'width': size[0], 'height': size[1]}, locale='zh-CN')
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
        page.evaluate(FETCH_DOUBLE, {'holdOrder': hold_order, 'holdChat': hold_chat})
        add_campus_bundle(page, UI)
        expect(page.locator('.application')).to_have_count(1)
        return page


    def no_overflow(page, width):
        assert page.evaluate('document.documentElement.scrollWidth') <= width


    def main():
        checks = []
        launch = {'headless': True, 'args': ['--no-sandbox']}
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        if executable:
            launch['executable_path'] = executable
        with sync_playwright() as p:
            browser = p.chromium.launch(**launch)
            fixture = StatusBackend()

            # 购物车加载失败时不能显示空购物车，恢复后可通过状态面板重试。
            page = render(browser, fixture, '/cart')
            expect(page.locator('.mobile-empty')).to_be_visible()
            fixture.fail_cart = 1
            page.get_by_role('button', name='刷新', exact=True).click()
            failure = page.locator('.status-panel--error')
            expect(failure).to_contain_text('购物车加载失败')
            expect(page.locator('.mobile-empty')).to_have_count(0)
            failure.get_by_role('button', name='重新加载').click()
            expect(page.locator('.mobile-empty')).to_be_visible()
            checks.append('购物车错误状态可重试，且不会误显示为空')
            close_page(page)

            # 1. 订单加载中：公共加载状态可读，释放后进入详情。
            page = render(browser, fixture, '/orders/order-1', hold_order=True)
            loading = page.locator('.status-panel--loading')
            expect(loading).to_be_visible()
            expect(loading).to_have_attribute('role', 'status')
            expect(loading).to_contain_text('正在加载')
            page.evaluate(
                """window.__releaseOrder({code:'0000',info:'成功',data:%s})"""
                % json.dumps(order(), ensure_ascii=False)
            )
            expect(page.locator('.order-metadata')).to_contain_text('order-1')
            expect(page.locator('.status-panel--loading')).to_have_count(0)
            checks.append('订单加载态使用公共状态组件并在完成后消失')
            close_page(page)

            # 2. 订单加载失败：错误态提供可键盘操作的重试，重试成功恢复内容。
            fixture.fail_orders = 1
            page = render(browser, fixture, '/orders/order-1')
            error = page.locator('.status-panel--error')
            expect(error).to_be_visible()
            expect(error).to_have_attribute('role', 'alert')
            expect(error).to_contain_text('订单加载失败')
            retry = page.get_by_role('button', name='重新加载')
            retry.focus()
            page.keyboard.press('Enter')
            expect(page.locator('.order-metadata')).to_contain_text('order-1')
            expect(page.locator('.status-panel--error')).to_have_count(0)
            fixture.fail_orders = 0
            checks.append('订单错误态支持键盘重试并在成功后恢复')
            close_page(page)

            # 3. 订单空态：移动端与桌面端都不产生横向溢出。
            fixture.orders = []
            page = render(browser, fixture, '/orders')
            empty = page.locator('.status-panel--empty')
            expect(empty).to_be_visible()
            expect(empty).to_contain_text('暂无订单')
            no_overflow(page, 430)
            close_page(page)
            fixture.orders = [order()]
            fixture.fail_orders = 6
            page = render(browser, fixture, '/orders/order-1', size=(1280, 900))
            expect(page.locator('.status-panel--error')).to_be_visible()
            expect(page.get_by_role('button', name='重新加载')).to_be_visible()
            no_overflow(page, 1280)
            fixture.fail_orders = 0
            checks.append('订单空态与桌面错误态布局无横向溢出')
            close_page(page)

            # 4. 管理端列表失败：公共错误态可重试，窄屏仍可操作。
            fixture.fail_admin = 1
            page = render(browser, fixture, '/admin/merchants', size=(390, 844))
            error = page.locator('.status-panel--error')
            expect(error).to_be_visible()
            expect(error).to_contain_text('商户列表加载失败')
            retry = page.get_by_role('button', name='重新加载')
            retry.focus()
            page.keyboard.press('Enter')
            expect(page.locator('.ops-table')).to_contain_text('林间文具铺（测试）')
            assert fixture.admin_calls >= 2
            no_overflow(page, 390)
            fixture.fail_admin = 0
            page.set_viewport_size({'width': 1280, 'height': 900})
            no_overflow(page, 1280)
            checks.append('管理端错误态支持键盘重试且手机/桌面布局可用')
            close_page(page)

            # 5. AI 提交中禁用发送；失败后恢复输入并可键盘再次提交。
            page = render(browser, fixture, '/ai', hold_chat=True)
            page.get_by_label('输入问题').fill('导购提交中')
            page.get_by_label('发送问题').click()
            expect(page.get_by_role('button', name='停止生成', exact=True)).to_be_visible()
            expect(page.get_by_role('button', name='停止生成', exact=True)).to_be_enabled()
            expect(page.get_by_label('发送问题')).to_have_count(0)
            page.get_by_label('输入问题').fill('生成期间回车不得重复提交')
            page.get_by_label('输入问题').press('Enter')
            assert page.evaluate('window.__pendingChats.length') == 1
            page.evaluate(
                """window.__releaseChat({code:'0000',info:'成功',data:{
                  conversationId:'conv-status',
                  answer:'这是明确标注的本地检索演示。',
                  mode:'LOCAL_RETRIEVAL_DEMO',
                  retrievalMode:'LOCAL_CHAR_NGRAM_DEMO',
                  warning:null,
                  citations:[],
                  proposal:null,
                  latencyMs:15
                }})"""
            )
            expect(page.locator('.chat-bubble').last).to_contain_text('本地检索演示')
            close_page(page)

            page = render(browser, fixture, '/ai')
            fixture.fail_chat = 1
            page.get_by_label('输入问题').fill('导购失败重试')
            page.get_by_label('发送问题').click()
            expect(page.locator('.inline-error')).to_contain_text('导购服务暂不可用')
            expect(page.get_by_label('输入问题')).to_have_value('导购失败重试')
            expect(page.get_by_label('发送问题')).to_be_enabled()
            page.get_by_label('输入问题').press('Enter')
            expect(page.locator('.chat-bubble').last).to_contain_text('本地检索演示')
            no_overflow(page, 430)
            page.set_viewport_size({'width': 1280, 'height': 900})
            no_overflow(page, 1280)
            checks.append('AI 提交中禁用、失败恢复输入并可键盘重试')
            close_page(page)

            assert not ERRORS, ERRORS
            close_browser(browser)
        print('PASSED', len(checks), 'STATUS PANEL CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_contract_v11():
    from browser_transport import track_bindings, close_page, close_browser
    #!/usr/bin/env python3
    import shutil
    """Chromium + 真实 Vue：验证服务端 q/total/分页在前端正确使用。

    HTTP 后端为显式契约替身，不代表 Java/MySQL 实际验收。
    """
    import json
    from urllib.parse import urlparse, parse_qs
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import render, ERRORS
    from ui_harness import BackendContractDouble


    class FilteredBackend(BackendContractDouble):
        def __init__(self):
            super().__init__()
            self.logged = True
            self.seen = []
            self.shops = [
                {'merchantId':'m%03d'%i,'name':('搜索目标商户' if i==120 else '默认商户%03d'%i),
                 'category':'文具','status':'ACTIVE','storeId':'s%03d'%i,'storeName':'东校区', 'location':'一食堂'}
                for i in range(125)
            ]
            self.applications = [
                {'applicationId':'a%03d'%i,'merchantName':('搜索目标入驻' if i==110 else '普通申请%03d'%i),
                 'category':'便利店','contactName':'申请人','storeName':'校内门店','status':'SUBMITTED'}
                for i in range(125)
            ]
            self.orders = [
                {'orderId':'order%03d'%i,'merchantId':'m1','merchantName':'测试商户',
                 'status':'PENDING_PAYMENT','totalCent':1200,'items':[{'title':'测试考试笔' if i==119 else '普通商品'}],
                 'createdAt':'2026-10-28T08:00:00Z'}
                for i in range(125)
            ]

        def handle(self, route):
            req = route.request
            parsed = urlparse(req.url)
            path = parsed.path.removeprefix('/api/v1')
            args = parse_qs(parsed.query)
            candidate = {'/admin/merchants/page', '/admin/merchant-applications/page',
                         '/admin/orders/page', '/merchants/m1/orders/page'}
            if req.method == 'GET' and path in candidate:
                term = args.get('q', [''])[0].lower()
                if path == '/admin/merchants/page':
                    rows = [r for r in self.shops if term in (r['merchantId']+' '+r['name']).lower()]
                elif path == '/admin/merchant-applications/page':
                    rows = [r for r in self.applications if term in (r['applicationId']+' '+r['merchantName']).lower()]
                else:
                    rows = [r for r in self.orders if term in (r['orderId']+' '+r['items'][0]['title']).lower()]
                state = args.get('state',[''])[0]
                if state: rows = [r for r in rows if r['status']==state]
                page = int(args.get('page',['1'])[0]); size = int(args.get('size',['20'])[0]); total = len(rows)
                self.seen.append((path,term,page,size,total))
                result = {'items':rows[(page-1)*size:page*size], 'page':page,'size':size,
                          'total':total,'hasNext':page*size<total}
                route.fulfill(status=200, json=self.data(result))
                return
            return super().handle(route)


    checks = []
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'), args=['--no-sandbox'])
        for path, term, result in [
            ('/admin/merchants','搜索目标商户','搜索目标商户'),
            ('/admin/applications','搜索目标入驻','搜索目标入驻'),
            ('/admin/orders','测试考试笔','测试考试笔'),
        ]:
            f = FilteredBackend()
            page = render(browser,path,False,(1448,900),f)
            expect(page.locator('.ops-table tbody tr')).to_have_count(12)
            page.locator('.ops-search input').fill(term)
            expect(page.locator('.ops-table tbody tr')).to_have_count(1,timeout=12000)
            assert result in page.locator('.ops-table').inner_text(),(path,result)
            assert f.seen[-1][1] == term.lower() and f.seen[-1][4] == 1, f.seen
            assert f.seen[-1][2] == 1
            checks.append(path+' 远端跨页搜索与准确 total')
            close_page(page)
        assert not ERRORS,ERRORS
        close_browser(browser)
    print('PASSED',len(checks),'UI SEARCH CONTRACT CHECKS',json.dumps(checks,ensure_ascii=False))


def case_remaining():
    """扩展页面真实 Vue + Chromium 验证。明确区分演示与 Java 接口契约替身。"""
    import json
    import os
    from pathlib import Path
    import shutil
    from playwright.sync_api import sync_playwright,expect
    from browser_transport import evidence_dir
    from ui_harness import render, BackendContractDouble, ERRORS
    ROOT=Path(__file__).resolve().parents[2]
    OUT=evidence_dir('ui-rest-pages')
    ROUTES=[
     ('/','home',430,932),('/ai','ai',430,932),('/product/preview-p1','product',430,932),('/cart','cart',430,932),('/orders','orders',430,932),('/orders/CS202610280001','pickup',430,932),('/account','account',430,932),('/apply','merchant-application',430,932),('/invitations','invitations',430,932),
     ('/merchant','merchant-overview',1448,1000),('/merchant/products','merchant-products',1448,1000),('/merchant/inventory','merchant-inventory',1448,1000),('/merchant/orders','merchant-orders',1448,1000),('/merchant/pickup','merchant-pickup',1448,1000),('/merchant/aftersales','merchant-after-sales',1448,1000),('/merchant/team','merchant-team',1448,1000),('/merchant/settings','merchant-settings',1448,1000),('/merchant/knowledge','merchant-knowledge',1448,1000),
     ('/admin','admin-overview',1448,1000),('/admin/applications','admin-applications',1448,1000),('/admin/merchants','admin-merchants',1448,1000),('/admin/products','admin-products',1448,1000),('/admin/orders','admin-orders',1448,1000),('/admin/disputes','admin-disputes',1448,1000),('/admin/categories','admin-categories',1448,1000),('/admin/knowledge','admin-knowledge',1448,1000)
    ]
    checks=[]
    with sync_playwright() as p:
        executable=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        browser=p.chromium.launch(headless=True,executable_path=executable,args=['--no-sandbox'])
        for route,name,w,h in ROUTES:
            page=render(browser,route,True,(w,h))
            expect(page.locator('.application')).to_be_visible()
            page.wait_for_timeout(160)
            body=page.locator('body').inner_text().strip()
            assert len(body)>30,(name,'empty',body)
            if w<500:assert page.evaluate('document.documentElement.scrollWidth')<=w,(name,'overflow')
            if name in ['cart','pickup','account','merchant-application','merchant-orders','merchant-inventory','merchant-knowledge','admin-applications','admin-disputes','admin-knowledge']:
                page.screenshot(path=str(OUT/(name+'.png')),full_page=True)
            checks.append(name)
            page.close()
        # consumer bottom navigation and details cross-page
        page=render(browser,'/',True,(430,932))
        page.get_by_role('button',name='购物车').click()
        expect(page.locator('.cart-store')).to_have_count(2)
        checks.append('consumer nav cart')
        page.get_by_role('button',name='订单',exact=True).click()
        expect(page.locator('.consumer-order-card')).to_have_count(3)
        checks.append('consumer nav orders')
        page.get_by_role('button',name='我的').click()
        expect(page.locator('.account-quick')).to_be_visible()
        checks.append('consumer nav account')
        page.close()
        # merchant navigation
        page=render(browser,'/merchant/products',True,(1448,1000))
        page.locator('.merchant-nav').get_by_role('button',name='订单管理').click()
        expect(page.locator('.ops-table')).to_be_visible()
        checks.append('merchant nav orders')
        page.locator('.merchant-nav').get_by_role('button',name='知识库').click()
        expect(page.locator('.knowledge-layout')).to_be_visible()
        checks.append('merchant nav knowledge')
        page.close()
        # preview write controls never silently succeed
        page=render(browser,'/cart',True,(430,932))
        expect(page.get_by_role('button',name='提交订单')).to_be_disabled()
        checks.append('preview checkout disabled')
        page.close()
        assert not ERRORS,ERRORS
        browser.close()
    print('PASSED',len(checks),'CHECKS',json.dumps(checks,ensure_ascii=False))


def case_remaining_contract():
    """新增页面前端请求契约测试，后端为明确的测试替身，非真实 Java/MySQL。"""
    import json
    import os
    import shutil
    from playwright.sync_api import sync_playwright,expect
    from ui_harness import render, BackendContractDouble, ERRORS
    checks=[]
    f=BackendContractDouble();f.logged=True
    # 供应商订单与购物车有真实请求结构样例
    p=f.products[0];s=p['skus'][0];f.cart=[{'merchantId':p['merchantId'],'skuId':s['skuId'],'title':p['title'],'specKey':s['specKey'],'priceCent':s['priceCent'],'quoteVersion':s['quoteVersion'],'quantity':2,'available':30,'sellable':True}]
    with sync_playwright() as x:
     executable=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
     browser=x.chromium.launch(headless=True,executable_path=executable,args=['--no-sandbox'])
     page=render(browser,'/cart',False,(430,932),f)
     expect(page.locator('.cart-line')).to_have_count(1)
     page.get_by_role('button',name='提交订单').click()
     expect(page.locator('.checkout-confirm')).to_contain_text('确认下单（模拟支付）')
     page.get_by_role('button',name='确认下单（模拟支付）').click()
     page.wait_for_function("location.hash.includes('/orders/')")
     expect(page.locator('.pickup-hero')).to_be_visible()
     assert f.writes[-1]['path']=='/orders' and f.writes[-1]['hasIdempotency'],f.writes[-1]
     checks.append('cart checkout creates order with idempotency');page.close()
     page=render(browser,'/orders/o1',False,(430,932),f)
     expect(page.get_by_role('button',name='模拟支付')).to_be_visible()
     page.get_by_role('button',name='模拟支付').click()
     expect(page.locator('.pickup-hero h1')).to_contain_text('已支付')
     checks.append('order simulated payment');page.close()
     page=render(browser,'/merchant/orders',False,(1448,1000),f)
     expect(page.locator('.ops-table tbody tr')).to_have_count(1)
     assert page.locator('body').inner_text().find('开始备货')!=-1
     checks.append('merchant orders GET contract');page.close()
     page=render(browser,'/admin/applications',False,(1448,1000),f)
     expect(page.locator('.ops-table tbody tr')).to_have_count(1)
     page.get_by_role('button',name='通过审核').click()
     expect(page.locator('.ops-table')).to_contain_text('已通过')
     assert any(w['path'].startswith('/admin/merchant-applications/') for w in f.writes)
     checks.append('admin admission review contract');page.close()
     page=render(browser,'/account',False,(430,932),f)
     expect(page.locator('.account-quick')).to_be_visible()
     page.locator('.account-quick').get_by_role('button',name='商户入驻').click()
     expect(page.locator('.account-form')).to_be_visible()
     page.locator('.account-form input').nth(0).fill('图书馆咖啡')
     page.locator('.account-form input').nth(1).fill('测试联系人')
     page.locator('.account-form input').nth(2).fill('13800000000')
     page.locator('.account-form input').nth(3).fill('图书馆咖啡吧')
     page.locator('.account-form input').nth(4).fill('图书馆1楼')
     page.get_by_role('button',name='提交入驻申请').click()
     expect(page.locator('.account-application')).to_have_count(2)
     assert any(w['path']=='/merchant-applications' and w['hasIdempotency'] for w in f.writes)
     checks.append('merchant application submit contract');page.close()
     page=render(browser,'/merchant/inventory',False,(1448,1000),f)
     expect(page.locator('.ops-table tbody tr')).to_have_count(4)
     page.locator('.ops-sideform select').select_option('sku0')
     page.locator('.ops-sideform input[type=number]').fill('5')
     page.get_by_role('button',name='确认补货').click()
     expect(page.locator('.toast')).to_contain_text('操作成功')
     assert any(w['path'].endswith('/replenish') and w['hasIdempotency'] for w in f.writes)
     checks.append('merchant replenishment contract');page.close()
     page=render(browser,'/admin/products',False,(1448,1000),f)
     expect(page.locator('.ops-table tbody tr')).to_have_count(6)
     page.once('dialog',lambda dialog:dialog.accept())
     page.get_by_role('button',name='强制下架').first.click()
     expect(page.locator('.toast')).to_contain_text('操作成功')
     assert any(w['path'].endswith('/unpublish') for w in f.writes)
     checks.append('admin unpublish contract');page.close()
     for route in ['/merchant/knowledge','/admin/knowledge']:
      page=render(browser,route,False,(1448,1000),f)
      page.get_by_role('button',name='新建知识库').click()
      page.locator('.kb-forms input').first.fill('测试知识库')
      page.get_by_role('button',name='创建',exact=True).click()
      expect(page.locator('.kb-base')).to_have_count(1)
      checks.append(route+' create knowledge base');page.close()
     assert not ERRORS,ERRORS
     browser.close()
    print('PASSED',len(checks),'CHECKS',json.dumps(checks,ensure_ascii=False))


CASES = [
    ("case_shell_bundle", case_shell_bundle),
    ("case_design_system", case_design_system),
    ("case_status_panel", case_status_panel),
    ("case_contract_v11", case_contract_v11),
    ("case_remaining", case_remaining),
    ("case_remaining_contract", case_remaining_contract),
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
