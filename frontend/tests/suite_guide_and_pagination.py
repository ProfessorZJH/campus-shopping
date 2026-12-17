#!/usr/bin/env python3
"""AI 导购多轮会话、深分页列表与商品多图上传管理契约测试套组（整合原 3 份 ui_*.py）。

真实 Chromium + 打包 Vue + 显式 API 契约替身（不替代真实 Java/MySQL 联调）。
"""
import argparse
import os
import sys
import time

def case_guide_conversation():
    """M1 导购会话回归：新对话隔离、迟到响应、引用结构与账号切换。

    真实 Chromium + 交付 JS + 明确标注的 API 契约替身；不代表真实 AI/Java 端到端。
    运行: python frontend/tests/ui_guide_conversation.py
    """
    import json
    import os
    import re
    import shutil
    from urllib.parse import urlparse

    from playwright.sync_api import sync_playwright, expect

    from browser_transport import add_campus_bundle, add_campus_styles, track_bindings, close_page, close_browser
    from ui_harness import BackendContractDouble, DEADLINE, NOW
    from ui_harness import UI, fixture_call

    ERRORS = []

    FETCH_DOUBLE = """(holdChat) => {
      window.__pendingChats = [];
      window.__pendingConfirms = [];
      window.__holdChat = holdChat;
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
        const isStream = address.includes('/ai/chat/stream');
        if (window.__holdChat && address.includes('/ai/chat')) {
          return new Promise((resolve) => window.__pendingChats.push({ url: address, resolve, isStream }));
        }
        if (window.__holdConfirm && address.includes('/ai/proposals/') && address.endsWith('/confirm')) {
          return new Promise((resolve) => window.__pendingConfirms.push({ url: address, options, resolve }));
        }
        const reply = await window.__contractApi({
          url: isStream ? address.replace('/ai/chat/stream', '/ai/chat') : address,
          method: options.method || 'GET',
          headers: options.headers || {},
          body: options.body,
        });
        if (isStream) return window.__streamResponse(JSON.parse(reply.body));
        return new Response(reply.body, {
          status: reply.status,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      window.__releaseChat = (payload) => {
        const [entry] = window.__pendingChats.splice(0, 1);
        if (!entry) throw new Error('没有挂起的导购请求');
        entry.resolve(entry.isStream ? window.__streamResponse(payload) : new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }));
      };
      window.__releaseConfirm = async () => {
        const [entry] = window.__pendingConfirms.splice(0, 1);
        if (!entry) throw new Error('没有挂起的提案确认请求');
        const reply = await window.__contractApi({
          url: entry.url,
          method: entry.options.method || 'POST',
          headers: entry.options.headers || {},
          body: entry.options.body,
        });
        entry.resolve(
          new Response(reply.body, {
            status: reply.status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      };
    }"""


    class GuideBackend(BackendContractDouble):
        def __init__(self):
            super().__init__()
            self.logged = True
            self.auth_expired = False
            self.confirm_failure = None

        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            # 会话过期必须同时拒绝身份回读，否则前端会把 401 后刚清空的状态又登录回来。
            if self.auth_expired and path in ('/ai/conversations', '/auth/me'):
                route.fulfill(status=401, json=self.data(None, 'A0004', '请先登录'))
                return
            if self.confirm_failure and path.endswith('/confirm'):
                code, info = self.confirm_failure
                route.fulfill(status=409, json=self.data(None, code, info))
                return
            return super().handle(route)


    def open_guide(browser, fixture, hold_chat=False):
        page = browser.new_page(viewport={'width': 430, 'height': 932}, locale='zh-CN')
        page.on('pageerror', lambda exc: ERRORS.append(str(exc)))
        page.set_content(
            '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
            '<body><div id="app"></div></body></html>'
        )
        add_campus_styles(page, UI)
        page.evaluate(
            """() => {
              window.__CAMPUS_TEST_DEMO__ = false;
              window.__CAMPUS_TEST_ROUTE__ = '/ai';
              window.__CAMPUS_UI_TEST_IMAGES__ = {};
              if (!crypto.randomUUID) crypto.randomUUID = () => String(Date.now()) + Math.random();
            }"""
        )
        page.expose_binding('__contractApi', fixture_call(fixture))
        track_bindings(page)
        page.evaluate(FETCH_DOUBLE, hold_chat)
        add_campus_bundle(page, UI)
        expect(page.locator('.application')).to_have_count(1)
        return page


    def ask(page, question):
        page.get_by_label('输入问题').fill(question)
        page.get_by_label('发送问题').click()


    def open_sidebar(page):
        expect(page.locator('.guide-shell')).to_be_visible()
        toggle = page.get_by_role('button', name='打开侧栏', exact=True)
        if toggle.is_visible() and toggle.get_attribute('aria-expanded') != 'true':
            toggle.click()


    def main():
        checks = []
        launch = {'headless': True, 'args': ['--no-sandbox']}
        executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
        if executable:
            launch['executable_path'] = executable
        with sync_playwright() as p:
            browser = p.chromium.launch(**launch)
            fixture = GuideBackend()

            # 1. 新对话后旧响应晚到：不得写回消息、提案或引用。
            page = open_guide(browser, fixture, hold_chat=True)
            ask(page, '旧会话问题')
            expect(page.locator('.typing-bubble')).to_be_visible()
            open_sidebar(page)
            page.get_by_role('button', name='新对话', exact=False).click()
            expect(page.locator('.typing-bubble')).to_have_count(0)
            expect(page.locator('.chat-row.is-user')).to_have_count(0)
            page.evaluate(
                """window.__releaseChat({code:'0000',info:'成功',data:{
                  conversationId:'conv-old',
                  answer:'旧回答不应出现',
                  citations:[{documentId:'doc-old',title:'旧资料',snippet:'旧会话片段'}],
                  proposal:{id:'p-old',status:'PENDING',items:[{
                    skuId:'sku0',merchantId:'m1',title:'书写顺滑中性笔',
                    specKey:'标准装',priceCent:1200,quoteVersion:1,quantity:1
                  }]}
                }})"""
            )
            page.wait_for_timeout(250)
            assert '旧回答不应出现' not in page.locator('.chat-thread').inner_text()
            expect(page.locator('.recommendation-panel')).to_have_count(0)
            assert '旧资料' not in page.locator('.chat-thread').inner_text()
            checks.append('新对话后旧响应不写入消息、提案和引用')
            close_page(page)

            # 2. 新对话后仍能继续提问，旧请求的 finally 不能卡住新轮次。
            fixture.citations = [
                {'documentId': 'doc1', 'title': '自提指南', 'snippet': '付款后到店自提。'}
            ]
            page = open_guide(browser, fixture)
            ask(page, '新会话问题')
            expect(page.locator('.chat-bubble').last).to_contain_text('这是明确标注的本地检索演示')
            assert '旧回答不应出现' not in page.locator('.chat-thread').inner_text()
            checks.append('新对话后可以继续提问')
            expect(page.locator('.recommendation-panel')).to_be_visible()
            page.evaluate('window.__holdConfirm = true')
            page.get_by_role('button', name='确认加购', exact=True).click()
            open_sidebar(page)
            new_chat = page.get_by_role('button', name='新对话')
            expect(new_chat).to_be_disabled()
            page.evaluate('window.__releaseConfirm()')
            expect(new_chat).to_be_enabled(timeout=15000)
            checks.append('提案确认请求未完成时禁止新对话，完成后恢复')
            close_page(page)

            # 3. 价格变化等业务拒绝要保留选择并给出可恢复反馈，不能误标为已确认。
            fixture.confirm_failure = ('C0002', '商品价格或版本已变化，请重新确认')
            page = open_guide(browser, fixture)
            ask(page, '确认失败测试')
            expect(page.locator('.recommendation-panel')).to_be_visible()
            page.get_by_role('button', name='确认加购', exact=True).click()
            expect(page.locator('.proposal-feedback')).to_contain_text('价格或版本已变化')
            expect(page.locator('.rec-check').first).to_have_class(re.compile(r'\bchecked\b'))
            selection = page.locator('.rec-check').first
            photo_button = page.locator('button.rec-photo').first
            expect(selection).to_have_attribute('aria-pressed', 'true')
            expect(photo_button).to_have_attribute('aria-pressed', 'true')
            photo_button.focus()
            page.keyboard.press('Space')
            expect(selection).to_have_attribute('aria-pressed', 'false')
            expect(photo_button).to_have_attribute('aria-pressed', 'false')
            page.keyboard.press('Enter')
            expect(selection).to_have_attribute('aria-pressed', 'true')
            expect(photo_button).to_have_attribute('aria-pressed', 'true')
            checks.append('推荐选择状态与商品图按钮均支持键盘 Space/Enter 切换并暴露 aria-pressed')
            expect(page.get_by_role('button', name='确认加购', exact=True)).to_be_enabled()
            checks.append('变价拒绝保留选择、提案未误标成功且允许重试')
            fixture.confirm_failure = None
            page.get_by_role('button', name='放弃', exact=True).click()
            expect(page.locator('.recommendation-panel')).to_have_count(0)
            open_sidebar(page)
            expect(page.get_by_role('button', name='新对话', exact=False)).to_be_enabled()
            checks.append('放弃提案后清理处理中状态并恢复新对话')
            close_page(page)

            # 4. 引用保留标题和片段，展开可见，且不生成文档直链。
            page = open_guide(browser, fixture)
            ask(page, '引用测试')
            chip = page.locator('.citation-chip').first
            expect(chip.locator('summary')).to_contain_text('自提指南')
            chip.locator('summary').click()
            expect(chip.locator('p')).to_contain_text('付款后到店自提。')
            assert page.locator('.citation-chips a').count() == 0
            checks.append('引用标题与片段可展开且无内部直链')
            close_page(page)

            # 5. 历史消息没有引用记录：不拼造引用卡片。
            fixture.conversations = [{'id': 'conv-old', 'title': '旧会话', 'createdAt': NOW, 'lastActiveAt': NOW, 'summary': '旧会话摘要'}]
            fixture.messages = [{'id': 'm1', 'role': 'assistant', 'content': '旧会话回答', 'citations': [], 'citationStatus': 'MISSING'}]
            fixture.proposals = []
            page = open_guide(browser, fixture)
            open_sidebar(page)
            history = page.locator('.ai-history-toggle')
            expect(history).to_have_attribute('aria-expanded', 'false')
            history.click()
            expect(history).to_have_attribute('aria-expanded', 'true')
            page.get_by_role('button', name='旧会话', exact=False).click()
            expect(page.locator('.chat-thread')).to_contain_text('旧会话回答')
            expect(page.locator('.citation-chip')).to_have_count(0)
            expect(page.locator('.chat-thread')).to_contain_text('没有可恢复的引用记录')
            checks.append('历史消息无引用时不拼造引用')
            close_page(page)

            # 6. 会话失效后换账号登录：原账号消息、提案和输入不得保留。
            fixture.conversations = []
            fixture.messages = []
            fixture.proposals = []
            fixture.auth_expired = False
            page = open_guide(browser, fixture)
            ask(page, '账号A的问题')
            expect(page.locator('.recommendation-panel')).to_be_visible()
            page.get_by_label('输入问题').fill('账号A未发送的草稿')
            fixture.auth_expired = True
            open_sidebar(page)
            page.locator('.ai-history-toggle').click()
            expect(page.locator('.chat-row')).to_have_count(0)
            expect(page.locator('.recommendation-panel')).to_have_count(0)
            expect(page.get_by_label('输入问题')).to_have_value('')
            open_sidebar(page)
            expect(page.locator('.header-login')).to_be_visible()
            fixture.auth_expired = False
            fixture.user = {
                'userId': 'u2',
                'username': 'student002',
                'displayName': '账号B',
                'status': 'ACTIVE',
            }
            page.locator('.header-login').click()
            page.locator('#login-name').fill('student002')
            page.locator('#login-password').fill('safe-test-password')
            page.locator('.login-dialog').get_by_role('button', name='登录', exact=True).click()
            open_sidebar(page)
            expect(page.locator('.account-pill')).to_be_visible()
            expect(page.locator('.chat-row')).to_have_count(0)
            expect(page.locator('.recommendation-panel')).to_have_count(0)
            expect(page.get_by_label('输入问题')).to_have_value('')
            checks.append('会话失效并换账号后清空旧消息、提案和输入')
            close_page(page)

            assert not ERRORS, ERRORS
            close_browser(browser)
        print('PASSED', len(checks), 'GUIDE CONVERSATION CHECKS', json.dumps(checks, ensure_ascii=False))


    main()


def case_list_pagination():
    """真实 Chromium + 明确的 HTTP 替身：会话与邀请可以访问第 101 条。"""
    import json
    import shutil
    from urllib.parse import urlparse, parse_qs
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import render, BackendContractDouble, ERRORS
    from browser_transport import close_page, close_browser


    class PagedBackend(BackendContractDouble):
        def __init__(self):
            super().__init__()
            self.logged = True
            self.pages = []

        def handle(self, route):
            parsed = urlparse(route.request.url)
            path = parsed.path.removeprefix('/api/v1')
            if path in ('/ai/conversations', '/invitations'):
                params = parse_qs(parsed.query)
                page, size = int(params.get('page', ['1'])[0]), int(params.get('size', ['100'])[0])
                self.pages.append((path, page, size))
                rows = [dict(id=f'row-{i}', title=f'历史会话 {i}', summary=f'最近问题 {i}', merchantId=f'商户 {i}', status='PENDING',
                             createdAt='2026-10-30T00:00:00Z', lastActiveAt=f'2026-10-{30 if i < 50 else 31:02d}T00:00:00Z',
                             expiresAt='2020-01-01T00:00:00Z' if path == '/invitations' and i == 0 else '2027-01-01T00:00:00Z') for i in range(101)]
                return route.fulfill(status=200, json=self.data(rows[(page-1)*size:page*size]))
            return super().handle(route)


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'), args=['--no-sandbox'])
            fixture = PagedBackend()
            page = render(browser, '/ai', False, fixture=fixture)
            expect(page.locator('.guide-shell')).to_be_visible()
            page.get_by_role('button', name='打开侧栏', exact=True).click()
            page.locator('.ai-history-toggle').click()
            expect(page.locator('.ai-history-list .ai-history-item-main').filter(has_text='历史会话')).to_have_count(20)
            expect(page.locator('.ai-history-list .ai-history-item-main').first).to_contain_text('历史会话 0')
            expect(page.locator('.ai-history-list .ai-history-item-main').first).to_contain_text('10/30')
            for expected in (40, 60, 80, 100, 101):
                page.get_by_role('button', name='加载更多会话').click()
                expect(page.locator('.ai-history-list .ai-history-item-main').filter(has_text='历史会话')).to_have_count(expected)
            expect(page.get_by_role('button', name='加载更多会话')).to_have_count(0)
            checks.append('会话加载至第 101 条，末页隐藏继续加载')
            close_page(page)
            page = render(browser, '/invitations', False, fixture=fixture)
            expect(page.locator('.invitation-line')).to_have_count(20)
            page.evaluate('''() => {
                const original = window.fetch;
                window.fetch = (url, options) => {
                    const address = new URL(String(url), 'http://contract.local');
                    if (address.pathname.endsWith('/invitations') && address.searchParams.get('page') === '2') {
                        return new Promise(resolve => {
                            window.__releaseInvitationPage = () => resolve(original(url, options));
                        });
                    }
                    return original(url, options);
                };
            }''')
            page.get_by_role('button', name='下一页').click()
            page.wait_for_function('typeof window.__releaseInvitationPage === "function"')
            expect(page.get_by_role('button', name='上一页')).to_be_disabled()
            expect(page.get_by_role('button', name='下一页')).to_be_disabled()
            page.evaluate('window.__releaseInvitationPage()')
            expect(page.locator('.sdd-pager span')).to_have_text('2')
            expect(page.get_by_role('button', name='上一页')).to_be_enabled()
            checks.append('邀请分页加载期间禁止重复翻页，响应完成后恢复')
            close_page(page)

            page = render(browser, '/invitations', False, fixture=fixture)
            expect(page.locator('.invitation-line')).to_have_count(20)
            expired = page.locator('.invitation-line').first
            expect(expired).to_contain_text('已过期')
            expect(expired.get_by_role('button', name='接受')).to_be_disabled()
            checks.append('过期 PENDING 邀请显示已过期且禁止接受')
            for _ in range(5):
                page.get_by_role('button', name='下一页').click()
                expect(page.locator('.sdd-pager span')).to_have_text(str(_+2))
            expect(page.locator('.invitation-line')).to_have_count(1)
            expect(page.locator('.invitation-line')).to_contain_text('商户 100')
            expect(page.get_by_role('button', name='下一页')).to_be_disabled()
            page.get_by_role('button', name='上一页').click()
            expect(page.locator('.invitation-line')).to_have_count(20)
            checks.append('邀请第六页可访问第 101 条，并可返回上一页')
            assert ('/ai/conversations', 6, 20) in fixture.pages
            assert ('/invitations', 6, 20) in fixture.pages
            assert not ERRORS, ERRORS
            close_page(page)
            close_browser(browser)
        print(json.dumps({'status': 'PASS', 'type': 'CHROMIUM_WITH_HTTP_CONTRACT_DOUBLE', 'checks': checks}, ensure_ascii=False))


    main()


def case_product_images():
    """图片上传、预览、创建/修改商品及统一缺图：真实 Chromium + API 契约替身。
    不代表已经执行 Java/MySQL 联调。
    """
    import os
    import re
    import shutil
    import struct
    import zlib
    from pathlib import Path
    from playwright.sync_api import sync_playwright,expect
    from ui_harness import render, BackendContractDouble, ERRORS

    def png_bytes():
        def chunk(kind, payload):
            return (struct.pack('>I', len(payload)) + kind + payload
                    + struct.pack('>I', zlib.crc32(kind + payload) & 0xffffffff))
        header = struct.pack('>IIBBBBB', 30, 25, 8, 2, 0, 0, 0)
        pixels = (b'\x00' + b'\x4a\xca\xb8' * 30) * 25
        return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
                + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))

    def set_file(page,buffer,filename='cover.png',mime='image/png'):
        page.locator('.merchant-modal input[type=file]').set_input_files({'name':filename,'mimeType':mime,'buffer':buffer})

    checks=[]
    with sync_playwright() as x:
        browser=x.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
        # demo preview permits selection but cannot upload/save to backend
        demo=render(browser,'/merchant/products',True,(1448,1050))
        demo.evaluate("() => { window.__imageRequests=0; window.fetch=()=>{window.__imageRequests++; return Promise.reject(new Error('unexpected request'));}; }")
        demo.get_by_role('button',name='新增商品').click()
        set_file(demo,png_bytes())
        expect(demo.locator('.merchant-modal .image-field-notice')).to_contain_text('仅本地预览')
        expect(demo.locator('.merchant-modal .product-image-tile img')).to_have_attribute('src',re.compile(r'^blob:'))
        demo.locator('.merchant-modal input[type=file]').set_input_files([
            {'name':f'{i}.png','mimeType':'image/png','buffer':png_bytes()} for i in range(7)
        ])
        expect(demo.locator('.merchant-modal .product-image-tile')).to_have_count(8)
        expect(demo.locator('.merchant-modal input[type=file]')).to_be_disabled()
        expect(demo.get_by_role('button',name='保存商品')).to_be_disabled()
        assert demo.evaluate('window.__imageRequests')==0
        checks.append('design preview uses local images, enforces eight-image limit and never uploads or saves')
        demo.locator('.merchant-modal-header').get_by_role('button',name='关闭').click()
        demo.close()

        empty_fixture=BackendContractDouble();empty_fixture.logged=True
        empty_page=render(browser,'/merchant/products',False,(1448,1050),empty_fixture)
        empty_page.get_by_role('button',name='新增商品').click()
        empty_page.locator('.merchant-modal input.admin-input').nth(0).fill('无图商品')
        empty_page.locator('.merchant-modal input.admin-input').nth(1).fill('标准款')
        empty_page.locator('.merchant-modal input.admin-input').nth(2).fill('3.00')
        set_file(empty_page,b'<svg/>','unsafe.svg','image/svg+xml')
        expect(empty_page.get_by_role('button',name='保存商品')).to_be_disabled()
        empty_page.get_by_role('button',name='放弃本次图片选择').click()
        expect(empty_page.locator('.merchant-modal input.admin-input').nth(0)).to_have_value('无图商品')
        expect(empty_page.get_by_role('button',name='保存商品')).to_be_enabled()
        empty_page.get_by_role('button',name='保存商品').click()
        expect(empty_page.locator('.product-table')).to_contain_text('无图商品')
        empty_created=next(p for p in empty_fixture.products if p['productId']=='p-created')
        assert empty_created['imageUrl']=='' and empty_created['images']==[] and not empty_fixture.uploaded_images
        assert not empty_fixture.unhandled
        checks.append('invalid image can be explicitly abandoned without losing the product form')
        empty_page.close()

        # 逐文件失败与重试：混合选择保留成功项，失败项单独阻断保存并可重试/移除
        partial_fixture=BackendContractDouble();partial_fixture.logged=True
        placeholder_svg=Path(__file__).resolve().parents[1]/'public/images/product-placeholder.svg'
        def partial_routes(p):
            p.route('**/media/**',lambda route: route.fulfill(status=200,body=png_bytes(),content_type='image/png'))
            p.route('**/images/product-placeholder.svg',lambda route: route.fulfill(status=200,body=placeholder_svg.read_bytes(),content_type='image/svg+xml'))
        partial=render(browser,'/merchant/products',False,(1448,1050),partial_fixture,routes=partial_routes,base='https://assets.fake/')
        partial.get_by_role('button',name='新增商品').click()
        partial.evaluate('''() => {window.__imagePosts=0;const send=window.fetch;window.fetch=async (url,options={})=>{
            const isImage=String(url).endsWith('/images')&&(options.method||'GET')==='POST';
            if(isImage&&++window.__imagePosts===2)return new Response(JSON.stringify({code:'G0001',info:'图片上传失败'}),{status:500,headers:{'Content-Type':'application/json'}});
            return send(url,options);
        };}''')
        partial.locator('.merchant-modal input[type=file]').set_input_files([
            {'name':'ok.png','mimeType':'image/png','buffer':png_bytes()},
            {'name':'retry.png','mimeType':'image/png','buffer':png_bytes()},
            {'name':'bad.svg','mimeType':'image/svg+xml','buffer':b'<svg/>'},
        ])
        expect(partial.locator('.merchant-modal .product-image-tile')).to_have_count(1)
        expect(partial.locator('.merchant-modal .product-image-failures .product-image-failure')).to_have_count(2)
        expect(partial.locator('.merchant-modal .image-field-error')).to_contain_text('retry.png')
        expect(partial.locator('.merchant-modal .image-field-error')).to_contain_text('JPG、PNG 或 GIF')
        expect(partial.get_by_role('button',name='保存商品')).to_be_disabled()
        assert len(partial_fixture.uploaded_images)==1
        # 该夹具离线提供 /media 图片，成功项必须真实渲染才能用于目视审查。
        partial.wait_for_function("() => {const img=document.querySelector('.merchant-modal .product-image-tile img');return !!img && img.naturalWidth>0;}")
        assert partial.evaluate("document.querySelector('.merchant-modal .product-image-tile img').naturalWidth")>0
        checks.append('successful image in the failure-list fixture renders a real PNG')
        verify_dir=Path(__file__).resolve().parents[2]/'var/verify'
        verify_dir.mkdir(parents=True,exist_ok=True)
        partial.screenshot(path=str(verify_dir/'ui-product-image-partial-failure.png'))
        checks.append('mixed selection keeps the successful image while invalid and failed files stay listed')
        partial.get_by_role('button',name='重试图片retry.png').click()
        expect(partial.locator('.merchant-modal .product-image-tile')).to_have_count(2)
        expect(partial.locator('.merchant-modal .product-image-failures .product-image-failure')).to_have_count(1)
        expect(partial.get_by_role('button',name='保存商品')).to_be_disabled()
        assert len(partial_fixture.uploaded_images)==2
        assert partial.evaluate('window.__imagePosts')==3
        checks.append('single-item retry uploads only the failed file and keeps the remaining failure blocking save')
        partial.get_by_role('button',name='移除失败图片bad.svg').click()
        expect(partial.locator('.merchant-modal .product-image-failures')).to_have_count(0)
        expect(partial.get_by_role('button',name='保存商品')).to_be_enabled()
        checks.append('removing the last failure re-enables saving and keeps both successful images')
        # 同一批重复的 name+size+type 只上传一次，并给出可移除的明确失败项
        before_duplicate=len(partial_fixture.uploaded_images)
        partial.locator('.merchant-modal input[type=file]').set_input_files([
            {'name':'dup.png','mimeType':'image/png','buffer':png_bytes()},
            {'name':'dup.png','mimeType':'image/png','buffer':png_bytes()},
        ])
        expect(partial.locator('.merchant-modal .product-image-failures .product-image-failure')).to_have_count(1)
        expect(partial.locator('.merchant-modal .product-image-failures')).to_contain_text('重复')
        expect(partial.get_by_role('button',name='保存商品')).to_be_disabled()
        assert len(partial_fixture.uploaded_images)==before_duplicate+1
        partial.get_by_role('button',name='移除失败图片dup.png').click()
        expect(partial.get_by_role('button',name='保存商品')).to_be_enabled()
        checks.append('identical files in one batch are uploaded once and reported as a removable duplicate')
        assert not partial_fixture.unhandled,partial_fixture.unhandled
        partial.close()

        fixture=BackendContractDouble();fixture.logged=True
        page=render(browser,'/merchant/products',False,(1448,1050),fixture)
        page.evaluate('''() => {const send=window.fetch;window.__productSaves=0;window.fetch=async (url,options={})=>{
            const reply=await send(url,options);
            if(options.method==='PUT'&&String(url).endsWith('/products/p-created'))window.__productSaves++;
            return reply;
        };}''')
        page.get_by_role('button',name='新增商品').click()
        # client rejects unsupported format and file >2MB without uploading
        set_file(page,b'<svg/>','unsafe.svg','image/svg+xml')
        expect(page.locator('.merchant-modal .image-field-error')).to_contain_text('JPG、PNG 或 GIF')
        expect(page.get_by_role('button',name='保存商品')).to_be_disabled()
        assert not fixture.uploaded_images
        checks.append('invalid type rejected before upload')
        set_file(page,b'X'*2000001,'large.png','image/png')
        expect(page.locator('.merchant-modal .image-field-error')).to_contain_text('2 MB')
        expect(page.get_by_role('button',name='保存商品')).to_be_disabled()
        assert not fixture.uploaded_images
        checks.append('oversized file rejected before upload')
        data=png_bytes()
        # 新选一张合法图片不能被旧失败抹除：图片入表单，但旧失败仍阻断保存。
        set_file(page,data)
        expect(page.locator('.merchant-modal .product-image-tile')).to_have_count(1)
        expect(page.locator('.merchant-modal .image-field-error')).to_contain_text('JPG、PNG 或 GIF')
        expect(page.get_by_role('button',name='保存商品')).to_be_disabled()
        assert len(fixture.uploaded_images)==1
        checks.append('a later valid selection keeps earlier unresolved failures blocking save')
        page.get_by_role('button',name='放弃本次图片选择').click()
        expect(page.locator('.merchant-modal .product-image-failures')).to_have_count(0)
        expect(page.get_by_role('button',name='保存商品')).to_be_enabled()
        checks.append('explicit abandon clears the failures and keeps the uploaded image')
        assert fixture.uploaded_images[-1]['data']==data
        assert fixture.uploaded_images[-1]['contentType']=='image/png'
        assert fixture.writes[-1]['csrf'] and fixture.writes[-1]['path']=='/merchants/m1/images'
        checks.append('image bytes sent to authorized upload API with CSRF')
        page.locator('.merchant-modal input.admin-input').nth(0).fill('原创笔袋')
        page.locator('.merchant-modal input.admin-input').nth(1).fill('标准款')
        page.locator('.merchant-modal input.admin-input').nth(2).fill('12.50')
        page.get_by_role('button',name='保存商品').click()
        expect(page.locator('.product-table')).to_contain_text('原创笔袋')
        created=next(p for p in fixture.products if p['productId']=='p-created')
        first=created['imageUrl'];assert first=='/media/550e8400-e29b-41d4-a716-446655440000.png',created
        assert [image['url'] for image in created['images']]==[first]
        checks.append('product create persists uploaded imageUrl and image list')
        # select created product and update hero image + title without losing original image reference
        page.locator('.product-table tbody tr').filter(has_text='原创笔袋').click()
        page.locator('.inspector-tabs').get_by_role('button',name='基本信息').click()
        expect(page.locator('.product-image-list-field')).to_have_count(1)
        page.locator('.inspector-body input[type=file]').set_input_files({'name':'edit.png','mimeType':'image/png','buffer':data})
        expect(page.locator('.inspector-body .image-field-notice')).to_contain_text('上传成功')
        page.locator('.inspector-body input.admin-input').first.fill('原创笔袋（新）')
        page.get_by_role('button',name='保存修改').click()
        expect(page.locator('.inspector-product')).to_contain_text('原创笔袋（新）')
        second='/media/550e8400-e29b-41d4-a716-446655440001.png'
        assert fixture.products[-1]['imageUrl']==first and fixture.products[-1]['version']==1
        assert [image['url'] for image in fixture.products[-1]['images']]==[first,second]
        checks.append('product edit appends the second image and uses expectedVersion')
        page.locator('.inspector-body').get_by_role('button',name='右移商品图片1').click()
        page.get_by_role('button',name='保存修改').click()
        page.wait_for_function('window.__productSaves>=2')
        expect(page.get_by_role('button',name='保存修改')).to_be_enabled()
        assert fixture.products[-1]['imageUrl']==second
        assert [image['url'] for image in fixture.products[-1]['images']]==[second,first]
        checks.append('reordering images updates the saved primary image')
        # Remove product image and persist empty URL
        page.locator('.inspector-tabs').get_by_role('button',name='基本信息').click()
        page.locator('.inspector-body').get_by_role('button',name='移除商品图片1').click()
        page.locator('.inspector-body').get_by_role('button',name='移除商品图片1').click()
        expect(page.locator('.inspector-body .product-image-tile')).to_have_count(0)
        page.get_by_role('button',name='保存修改').click()
        page.wait_for_function('window.__productSaves>=3')
        expect(page.get_by_role('button',name='保存修改')).to_be_enabled()
        expect(page.locator('.inspector-product img')).to_have_attribute('src','./images/product-placeholder.svg')
        assert fixture.products[-1]['imageUrl']=='' and fixture.products[-1]['images']==[]
        checks.append('remove image persists empty imageUrl')
        page.close()

        # Data with empty/broken image routes through a shared placeholder, rather than fake unrelated goods
        page=render(browser,'/',False,(430,932),fixture)
        expect(page.locator('.home-product')).to_have_count(6)
        expect(page.locator('.home-product img').first).to_have_attribute('src',re.compile(r'.*product-placeholder\.svg'))
        checks.append('home uses common no-image placeholder')
        page.close()
        page=render(browser,'/ai',False,(430,932),fixture)
        page.locator('.quick-prompts button').first.click()
        expect(page.locator('.rec-item')).to_have_count(1)
        expect(page.locator('.rec-item img').first).to_have_attribute('src',re.compile(r'.*product-placeholder\.svg'))
        checks.append('AI recommendation uses same product placeholder')
        page.close()
        # 验证同源 /media URL 实际能被 img 渲染，损坏链接转到本地占位。
        fixture.products[0]['imageUrl']=''
        photo=render(browser,'/',False,(430,932),fixture)
        photo.route('**/media/**',lambda route: route.fulfill(status=200,body=data,content_type='image/png') if route.request.url.endswith('550e8400-e29b-41d4-a716-446655440000.png') else route.fulfill(status=404,body=''))
        placeholder=Path(__file__).resolve().parents[1]/'public/images/product-placeholder.svg'
        photo.route('**/images/product-placeholder.svg',lambda route: route.fulfill(status=200,body=placeholder.read_bytes(),content_type='image/svg+xml'))
        photo.evaluate("() => {const base=document.createElement('base');base.href='https://assets.fake/';document.head.prepend(base);}")
        fixture.products[0]['imageUrl']=first
        photo.get_by_role('textbox',name='搜索校园商品').fill('书写顺滑中性笔')
        photo.get_by_role('textbox',name='搜索校园商品').press('Enter')
        photo.wait_for_function("document.querySelector('.home-product img').naturalWidth===30")
        checks.append('published /media image loads as actual image in browser')
        fixture.products[0]['imageUrl']='/media/00000000-0000-0000-0000-000000000000.png'
        photo.get_by_role('textbox',name='搜索校园商品').fill('书写顺滑')
        photo.get_by_role('textbox',name='搜索校园商品').press('Enter')
        photo.wait_for_function("document.querySelector('.home-product img').naturalWidth===320")
        expect(photo.locator('.home-product img').first).to_have_attribute('src','./images/product-placeholder.svg')
        checks.append('missing /media file falls back to placeholder')
        photo.close()

        # QINIU：上传响应为 /media/qiniu/{小写分组 UUID}.png，必须被上传组件接受并按选择顺序写入表单；
        # 大写 UUID 与外链仍须拒绝。本段只证明离线 Chromium + 契约替身，不代表 Java/MySQL 联调。
        qiniu_fixture=BackendContractDouble();qiniu_fixture.logged=True
        qiniu_png=png_bytes()
        def qiniu_routes(p):
            p.route('**/media/**',lambda route: route.fulfill(status=200,body=qiniu_png,content_type='image/png'))
        qiniu=render(browser,'/merchant/products',False,(1448,1050),qiniu_fixture,routes=qiniu_routes,base='https://assets.fake/')
        qiniu.get_by_role('button',name='新增商品').click()
        qiniu.evaluate('''() => {const send=window.fetch;window.__imagePosts=0;window.__replies=[
            '/media/qiniu/3f2504e0-4f89-41d3-9a0c-0305e82c3301.png',
            '/media/qiniu/3f2504e0-4f89-41d3-9a0c-0305e82c3302.png',
            '/media/550e8400-e29b-41d4-a716-446655440000.png',
            '/media/qiniu/3F2504E0-4F89-41D3-9A0C-0305E82C3301.png',
            'https://evil.example.com/a.png',
        ];
        window.fetch=async (url,options={})=>{
            const isImage=String(url).endsWith('/images')&&(options.method||'GET')==='POST';
            const reply=await send(url,options);
            if(!isImage)return reply;
            const index=window.__imagePosts++;
            if(index>=window.__replies.length)return reply;
            return new Response(JSON.stringify({code:'0000',data:{url:window.__replies[index]}}),{status:200,headers:{'Content-Type':'application/json'}});
        };}''')
        qiniu_name=qiniu.locator('.merchant-modal input.admin-input').nth(0)
        qiniu_name.fill('云端图片商品')
        qiniu.locator('.merchant-modal input.admin-input').nth(1).fill('标准款')
        qiniu.locator('.merchant-modal input.admin-input').nth(2).fill('9.90')
        qiniu_uploads=qiniu.locator('.merchant-modal input[type=file]')
        qiniu_uploads.set_input_files({'name':'q1.png','mimeType':'image/png','buffer':qiniu_png})
        expect(qiniu.locator('.merchant-modal .product-image-tile')).to_have_count(1)
        expect(qiniu.locator('.merchant-modal .product-image-tile img').first).to_have_attribute('src','/media/qiniu/3f2504e0-4f89-41d3-9a0c-0305e82c3301.png')
        expect(qiniu.locator('.merchant-modal .image-field-notice')).to_contain_text('上传成功')
        qiniu.wait_for_function("document.querySelector('.merchant-modal .product-image-tile img').naturalWidth>0")
        checks.append('QINIU upload path is accepted, echoed in the tile and renders as an image')
        qiniu_uploads.set_input_files({'name':'q2.png','mimeType':'image/png','buffer':qiniu_png})
        expect(qiniu.locator('.merchant-modal .product-image-tile')).to_have_count(2)
        qiniu_uploads.set_input_files({'name':'local.png','mimeType':'image/png','buffer':qiniu_png})
        expect(qiniu.locator('.merchant-modal .product-image-tile')).to_have_count(3)
        assert not qiniu.locator('.merchant-modal .product-image-failures').count(),qiniu.locator('.merchant-modal .image-field-error').inner_text()
        mixed=['/media/qiniu/3f2504e0-4f89-41d3-9a0c-0305e82c3301.png','/media/qiniu/3f2504e0-4f89-41d3-9a0c-0305e82c3302.png','/media/550e8400-e29b-41d4-a716-446655440000.png']
        assert qiniu.evaluate("Array.from(document.querySelectorAll('.merchant-modal .product-image-tile img')).map(i=>i.getAttribute('src'))")==mixed
        checks.append('mixed LOCAL and QINIU uploads keep the selection order in the form')
        qiniu_uploads.set_input_files({'name':'upper.png','mimeType':'image/png','buffer':qiniu_png})
        expect(qiniu.locator('.merchant-modal .image-field-error')).to_contain_text('图片上传返回地址无效')
        qiniu_uploads.set_input_files({'name':'external.png','mimeType':'image/png','buffer':qiniu_png})
        expect(qiniu.locator('.merchant-modal .product-image-failures .product-image-failure')).to_have_count(2)
        expect(qiniu.locator('.merchant-modal .product-image-tile')).to_have_count(3)
        expect(qiniu.get_by_role('button',name='保存商品')).to_be_disabled()
        checks.append('uppercase QINIU UUID and external URLs stay rejected without entering the album')
        qiniu.get_by_role('button',name='移除失败图片upper.png').click()
        qiniu.get_by_role('button',name='移除失败图片external.png').click()
        expect(qiniu.locator('.merchant-modal .product-image-failures')).to_have_count(0)
        expect(qiniu.get_by_role('button',name='保存商品')).to_be_enabled()
        qiniu.get_by_role('button',name='保存商品').click()
        expect(qiniu.locator('.product-table')).to_contain_text('云端图片商品')
        qiniu_created=next(p for p in qiniu_fixture.products if p['productId']=='p-created')
        assert qiniu_created['imageUrl']==mixed[0],qiniu_created
        assert [image['url'] for image in qiniu_created['images']]==mixed,qiniu_created
        assert [image['provider'] for image in qiniu_created['images']]==['QINIU','QINIU','LOCAL'],qiniu_created
        checks.append('saving a mixed album persists the QINIU primary image and the ordered list')
        assert not qiniu_fixture.unhandled,qiniu_fixture.unhandled
        qiniu.close()
        assert not fixture.unhandled,fixture.unhandled
        assert not ERRORS,ERRORS
        browser.close()
    print('PASSED',len(checks),'CHECKS',checks)


CASES = [
    ("case_guide_conversation", case_guide_conversation),
    ("case_list_pagination", case_list_pagination),
    ("case_product_images", case_product_images),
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
