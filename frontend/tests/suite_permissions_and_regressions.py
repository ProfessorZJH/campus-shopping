#!/usr/bin/env python3
"""表单审计、权限正确性、RBAC、R1 并发竞态、整改回归与 SDD 集成契约测试套组（整合原 8 份 ui_*.py）。

真实 Chromium + 打包 Vue + 显式 API 契约替身（不替代真实 Java/MySQL 联调）。
"""
import argparse
import os
import sys
import time

def case_audit_contract():
    """真实 Chromium + Vue 表单限制回归；后端为显式接口替身，非全栈验收。"""
    import json
    import os
    from pathlib import Path
    import shutil
    import subprocess
    import sys

    from playwright.sync_api import sync_playwright, expect
    from browser_transport import track_bindings, close_page, close_browser, evidence_path
    from ui_harness import render, BackendContractDouble, ERRORS

    ROOT = Path(__file__).resolve().parents[2]
    SCHEMAS = json.loads((ROOT/'docs/api/openapi.json').read_text('utf-8'))['components']['schemas']
    OUTPUT = evidence_path('audit-20261029', 'frontend.json')


    def main():
        checks = []
        try:
            with sync_playwright() as p:
                options = {'headless': True, 'args': ['--no-sandbox']}
                executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium')
                if executable:
                    options['executable_path'] = executable
                browser = p.chromium.launch(**options)
                fixture = BackendContractDouble()
                page = render(browser, '/', False, fixture=fixture)
                page.locator('.header-login').click()
                expect(page.locator('#login-name')).to_have_attribute('maxlength',
                    str(SCHEMAS['RegisterRequestDTO']['properties']['username']['maxLength']))
                page.locator('.login-switch').click()
                expect(page.locator('#login-display')).to_have_attribute('maxlength',
                    str(SCHEMAS['RegisterRequestDTO']['properties']['displayName']['maxLength']))
                page.locator('#login-display').fill('测'*50)
                assert len(page.locator('#login-display').input_value()) == 50
                checks.append('username 32 and display name 50 match OpenAPI in compiled Vue')
                close_page(page)
                fixture.logged = True
                page = render(browser, '/apply', False, fixture=fixture)
                expect(page.get_by_label('联系人', exact=True)).to_have_attribute('maxlength',
                    str(SCHEMAS['SubmitMerchantApplicationRequestDTO']['properties']['contactName']['maxLength']))
                checks.append('merchant contact name limited to database/API length 50')
                close_page(page)
                page = render(browser, '/admin/categories', False, (1448, 1000), fixture)
                for index, field in enumerate(('code', 'name')):
                    expect(page.locator('.ops-sideform input').nth(index)).to_have_attribute('maxlength',
                        str(SCHEMAS['CategoryRequestDTO']['properties'][field]['maxLength']))
                checks.append('category code 32 and name 50 match OpenAPI')
                close_page(page)
                assert not ERRORS, ERRORS
                subprocess.run([sys.executable, str(ROOT/'scripts/build-ui-bundle.py'), '--check'], cwd=ROOT, check=True)
                checks.append('Spring static and editable frontend artifacts match')
                close_browser(browser)
        finally:
            OUTPUT.parent.mkdir(parents=True, exist_ok=True)
            OUTPUT.write_text(json.dumps({'status': 'PASS' if len(checks) == 4 and not ERRORS else 'FAIL',
                'testType': 'REAL_CHROMIUM_WITH_EXPLICIT_API_DOUBLE', 'checks': checks,
                'browserErrors': ERRORS, 'realJavaMySqlTested': False}, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')
        print('PASS', len(checks), 'frontend audit checks')


    main()


def case_permission_correctness():
    """Chromium/Vue with API doubles: state guards and contract input limits."""
    import json
    import shutil
    from urllib.parse import urlparse, parse_qs
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page
    from browser_transport import close_page, close_browser
    from ui_harness import ERRORS

    class Backend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.queries=[]
            self.sales=[dict(id='sale'+str(i),orderId='order'+str(i),status=status,reason='测试原因') for i,status in enumerate(('REQUESTED','REJECTED','DISPUTED','REFUNDED'))]
        def handle(self, route):
            parsed=urlparse(route.request.url)
            path=parsed.path.removeprefix('/api/v1')
            if path=='/merchants/m1/rbac/roles':
                route.fulfill(status=200,json=self.data([dict(code='OWNER',name='经营者'),dict(code='CLERK',name='店员')]))
                return
            if path in ('/admin/aftersales/page','/merchants/m1/aftersales/page'):
                self.queries.append(parse_qs(parsed.query))
                # 保留混合响应，以证明控件也能拒绝非待办记录。
                route.fulfill(status=200,json=self.data(dict(items=self.sales,page=1,size=10,total=len(self.sales),hasNext=False)))
                return
            if path=='/merchants/m1/stock-movements/page':
                route.fulfill(status=200,json=self.data(dict(items=[dict(id=t,type=t,quantity=3) for t in ('REPLENISH','RESERVE','RELEASE','CONSUME')],page=1,size=10,total=4,hasNext=False)))
                return
            return super().handle(route)

    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            f=Backend();page=browser_page(browser,'/admin/disputes',f)
            expect(page.locator('.dispute-line')).to_have_count(4)
            assert f.queries[-1]['state']==['DISPUTED']
            expect(page.get_by_role('button',name='查看处理')).to_have_count(1)
            checks.append('disputes query DISPUTED; mixed history has one decision entry')
            close_page(page)
            page=browser_page(browser,'/merchant/aftersales',f)
            expect(page.get_by_role('button',name='审核',exact=True)).to_have_count(1)
            expect(page.locator('.ops-list-line')).to_have_count(4)
            checks.append('merchant only reviews REQUESTED and preserves history')
            close_page(page)
            page=browser_page(browser,'/merchant/inventory',f)
            for text in ('实物增加 3','预占增加 3','预占减少 3','实物减少 3，预占减少 3'):
                expect(page.get_by_text(text,exact=True)).to_be_visible()
            checks.append('all four inventory movement meanings')
            close_page(page)
            f.members.append(dict(merchantId='m1',userId='old',role='CLERK',status='REVOKED'))
            page=browser_page(browser,'/merchant/team',f)
            row=page.locator('.ops-list-line').filter(has_text='old')
            expect(row).to_contain_text('已撤销');expect(row.get_by_role('button',name='撤销')).to_have_count(0)
            checks.append('revoked member history has no revoke operation')
            close_page(page)
            f.products[0]['skus']=[dict(skuId='inactive',status='INACTIVE',priceCent=1),dict(skuId='expensive',status='ACTIVE',priceCent=2300),dict(skuId='cheap',status='ACTIVE',priceCent=1200)]
            page=browser_page(browser,'/admin/products',f)
            row=page.locator('tr').filter(has_text=f.products[0]['title'])
            expect(row).to_contain_text('¥12 起')
            checks.append('platform minimum price excludes inactive SKUs')
            close_page(page)
            f=Backend();f.cart=[dict(skuId='cart'+str(i),merchantId='m1',title='测试商品'+str(i),specKey='规格',quantity=1,priceCent=100,available=30,sellable=True) for i in range(21)]
            page=browser_page(browser,'/cart',f)
            page.get_by_role('button',name='提交订单',exact=True).click()
            expect(page.locator('.toast')).to_contain_text('最多支持20个SKU行')
            assert not any(x['path']=='/orders' for x in f.writes)
            checks.append('21 SKU rows cannot submit an order')
            close_page(page)
            f=Backend();page=browser_page(browser,'/merchant/knowledge',f)
            page.get_by_role('button',name='上传文档',exact=True).click()
            upload=page.locator('input[type=file]')
            upload.set_input_files(dict(name='rules.md',mimeType='text/markdown',buffer=b'x'*2000001))
            expect(page.locator('.toast')).to_contain_text('2,000,000')
            upload.set_input_files(dict(name='x'*118+'.md',mimeType='text/markdown',buffer=b'x'))
            expect(page.locator('.toast')).to_contain_text('文件名不能超过120')
            checks.append('upload rejects over 2,000,000 bytes and 120 character filename')
            close_page(page)
            f=Backend();page=browser_page(browser,'/merchant/products',f)
            page.get_by_role('button',name='规格售价',exact=True).click()
            expect(page.get_by_role('button',name='停用标准装',exact=True)).to_be_disabled()
            page.get_by_role('button',name='修改售价',exact=True).click()
            page.get_by_label('售价（元）',exact=True).fill('1000000.01')
            page.get_by_role('button',name='保存售价',exact=True).click()
            expect(page.locator('.toast')).to_contain_text('不能超过1,000,000元')
            checks.append('last active SKU cannot be disabled; price above server maximum rejected')
            close_page(page)
            f.products[0]['status']='UNPUBLISHED';f.products[0]['skus'][0]['status']='INACTIVE'
            page=browser_page(browser,'/merchant/products',f)
            page.get_by_role('button',name='基本信息',exact=True).click()
            publish_buttons=page.get_by_role('button',name='上架商品',exact=False)
            assert publish_buttons.count()>=1
            for idx in range(publish_buttons.count()):
                expect(publish_buttons.nth(idx)).to_be_disabled()
            expect(page.get_by_text('请先启用至少一个规格再上架',exact=True)).to_be_visible()
            checks.append('product without active SKU cannot publish and explains why')
            close_page(page)
            f=Backend();f.logged=False;page=browser_page(browser,'/account',f)
            page.get_by_role('button',name='立即登录 / 注册',exact=True).click()
            page.locator('form.login-dialog .login-switch').click()
            page.get_by_label('账号',exact=True).fill('bad!name')
            page.get_by_label('密码',exact=True).fill('abcdefgh')
            page.get_by_role('button',name='注册',exact=True).click()
            expect(page.locator('.login-error')).to_contain_text('用户名须为4~32位')
            page.get_by_label('账号',exact=True).fill('valid_name')
            page.get_by_label('密码',exact=True).fill('密'*25)
            page.get_by_role('button',name='注册',exact=True).click()
            expect(page.locator('.login-error')).to_contain_text('72 字节')
            checks.append('registration format and UTF-8 password limit are checked before API')
            close_page(page)
            assert not ERRORS,ERRORS
            close_browser(browser)
        print(json.dumps(dict(status='PASS',kind='CHROMIUM_WITH_API_DOUBLES',checks=checks),ensure_ascii=False,indent=2))

    main()


def case_rbac_regression():
    from browser_transport import track_bindings, close_page, close_browser
    #!/usr/bin/env python3
    """RBAC browser acceptance using the delivered compiled Vue UI and an explicit HTTP contract double.
    NOT a Java/Spring/MySQL integration test. Run: python frontend/tests/ui_rbac_regression.py
    """
    import copy
    import json
    import re
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import TwoMerchantBackend, browser_page, ERRORS

    PERMS={'dashboard.read':'经营统计','product.read':'查看商品','product.write':'管理商品及价格',
           'stock.read':'查看库存与流水','stock.replenish':'补货','order.read':'查看订单',
           'order.prepare':'备货','pickup.verify':'自提核销','aftersale.read':'查看售后',
           'aftersale.review':'审核售后','knowledge.read':'读取知识库','knowledge.manage':'管理知识库',
           'team.manage':'邀请和撤销成员','store.manage':'修改门店资料','role.manage':'角色与权限管理'}
    BUILTIN=[{'code':'OWNER','name':'经营者','permissions':list(PERMS),'builtin':True},
             {'code':'CLERK','name':'店员','permissions':['product.read','stock.read','stock.replenish','order.read','order.prepare','pickup.verify'],'builtin':True}]
    PROTECTED={'team.manage','store.manage','role.manage'}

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

    def check(cond,text):
        assert cond,text
        return text

    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            f=RoleBackend()
            page=browser_page(browser,'/merchant/roles',f)
            expect(page.locator('.rbac-role')).to_have_count(2,timeout=15000)
            checks.append('Owner 可打开角色管理，默认 OWNER/CLERK 两个内置角色')
            expect(page.locator('.rbac-editor input[type=checkbox]:disabled')).to_have_count(15)
            checks.append('默认 Owner 权限只读、不可直接修改')
            page.get_by_role('button',name='新增自定义角色').click()
            page.locator('.rbac-editor input.admin-input').fill('商品运营')
            lock=page.locator('label.rbac-permission[data-permission="role.manage"]')
            assert lock.locator('input').is_disabled()
            role_grant=page.locator('label.rbac-permission[data-permission="product.write"]')
            role_grant.locator('input').check()
            assert page.locator('label.rbac-permission[data-permission="product.read"]').locator('input').is_checked()
            checks.append('新建角色时写入权限自动依赖读取权限，治理权限不可授予')
            page.get_by_role('button',name='保存角色').click()
            expect(page.locator('.rbac-role')).to_have_count(3,timeout=10000)
            assert f.custom['m1'][0]['permissions'] == ['product.read','order.read','product.write'] or set(f.custom['m1'][0]['permissions'])=={'product.read','order.read','product.write'}
            code=f.custom['m1'][0]['code']
            checks.append('新增角色已调用 RBAC POST，后端返回结果与界面一致')
            # Save role edit and verify changed permissions persist in contract double.
            page.locator('label.rbac-permission[data-permission="knowledge.read"]').locator('input').check()
            page.get_by_role('button',name='保存角色').click()
            expect(page.locator('.rbac-role')).to_have_count(3)
            checks.append(check('knowledge.read' in f.custom['m1'][0]['permissions'],'角色权限更新通过 PUT 生效'))
            # A given role cannot be reused in another merchant.
            page.locator('.topbar-merchant-select select').select_option('m2')
            expect(page.locator('.rbac-role')).to_have_count(2)
            checks.append(check(not f.custom['m2'],'m2 不会继承 m1 自定义角色'))
            page.locator('.topbar-merchant-select select').select_option('m1')
            expect(page.locator('.rbac-role')).to_have_count(3)
            close_page(page)
            # The owner changes a staff member's role, UI and endpoint use the same role code.
            page=browser_page(browser,'/merchant/team',f)
            expect(page.locator('.ops-list-line')).to_have_count(2,timeout=15000)
            page.locator('.ops-list-line').filter(has_text='u2').locator('select').select_option(code)
            page.wait_for_function("() => !!document.querySelector('.toast') && document.querySelector('.toast').textContent.includes('操作成功')")
            checks.append(check(next(m for m in f.members if m['userId']=='u2')['role']==code,'Owner 在店员管理中为成员分配自定义角色'))
            close_page(page)
            # Re-login as staff; live workspace yields custom grants, not Owner rights.
            f.user={'userId':'u2','username':'staff002','displayName':'商品运营','status':'ACTIVE'}
            page=browser_page(browser,'/merchant/products',f)
            expect(page.locator('.product-table tbody tr')).to_have_count(4,timeout=15000)
            nav=page.locator('.merchant-nav').inner_text()
            assert '角色权限' not in nav and '店员管理' not in nav and '门店设置' not in nav
            assert '商品管理' in nav and '库存管理' not in nav
            checks.append('自定义角色的前端导航严格按返回权限展示，不能访问 Owner 专属入口')
            page.evaluate("location.hash='/merchant/roles'")
            expect(page.locator('.access-denied')).to_contain_text('无权管理角色')
            checks.append('店员直接进入角色管理 URL 被页面级权限校验阻止')
            close_page(page)
            # One merchant's custom staff cannot read another merchant's internal knowledge.
            f.bases=[{'id':'kb-m1','merchantId':'m1','name':'m1 资料','visibility':'MERCHANT_INTERNAL'},
                     {'id':'kb-m2','merchantId':'m2','name':'m2 资料','visibility':'MERCHANT_INTERNAL'}]
            page=browser_page(browser,'/merchant/knowledge',f)
            expect(page.locator('.kb-base')).to_have_count(1,timeout=15000)
            assert 'm1 资料' in page.locator('.kb-list').inner_text() and 'm2 资料' not in page.locator('.kb-list').inner_text()
            checks.append('m1 自定义知识只读角色不能看到 m2 内部知识库')
            close_page(page)
            # AI history belongs to the authenticated user, not a cached merchant/account view.
            page=browser_page(browser,'/ai',f)
            page.locator('.ai-history-head').get_by_role('button', name='历史会话').click()
            expect(page.locator('.ai-history-list .ai-history-item-main')).to_have_count(1,timeout=15000)
            assert '只有u2的历史会话' in page.locator('.ai-history-list').inner_text()
            assert '只有u1' not in page.locator('.ai-history-list').inner_text()
            page.locator('.ai-history-list .ai-history-item-main').first.click()
            expect(page.locator('.chat-thread')).to_contain_text('u2 的私有 AI 回答')
            checks.append('AI 历史会话按登录主体读取，u2 不会获取 u1 的私有会话')
            close_page(page)
            f.user={'userId':'u1','username':'owner001','displayName':'经营者','status':'ACTIVE'}
            page=browser_page(browser,'/ai',f)
            page.locator('.ai-history-head').get_by_role('button', name='历史会话').click()
            expect(page.locator('.ai-history-list')).to_contain_text('只有u1的历史会话',timeout=15000)
            page.locator('.ai-history-list .ai-history-item-main').first.click()
            expect(page.locator('.chat-thread')).to_contain_text('u1 的私有 AI 回答')
            # Logout on the same Vue page must clear the local chat content immediately.
            page.locator('.account-pill').click()
            expect(page.locator('.home-product')).to_have_count(6,timeout=15000)
            expect(page.locator('body')).not_to_contain_text('u1 的私有 AI 回答',timeout=10000)
            checks.append('同一 AI 页面退出登录后清空上一账号的私有回答')
            close_page(page)
            # A read-only inventory role must see movements without gaining replenishment controls.
            f.logged=True
            f.user={'userId':'u2','username':'staff002','displayName':'库存查看员','status':'ACTIVE'}
            read_role='R000000000999'
            f.custom['m1'].append({'code':read_role,'name':'库存查看员','permissions':['stock.read'],'builtin':False})
            next(m for m in f.members if m['userId']=='u2' and m['merchantId']=='m1')['role']=read_role
            page=browser_page(browser,'/merchant/inventory',f)
            expect(page.locator('.ops-card.ops-sideform')).to_contain_text('库存流水',timeout=15000)
            expect(page.locator('.ops-card.ops-sideform .ops-list-line')).to_have_count(1,timeout=15000)
            assert page.get_by_role('button',name='确认补货').count()==0
            checks.append('仅 stock.read 的角色可查看库存流水但没有补货操作')
            close_page(page)
            # An /admin URL does not imply platform privileges.
            page=browser_page(browser,'/admin/knowledge',f)
            expect(page.locator('.access-denied')).to_contain_text('没有知识库查看权限',timeout=15000)
            assert page.get_by_role('button',name='新建知识库').count()==0
            checks.append('非平台管理员直接打开平台知识库 URL 时显示无权限且无管理操作')
            close_page(page)
            assert not ERRORS,ERRORS
            close_browser(browser)
        print('PASSED',len(checks),'RBAC BROWSER CONTRACT CHECKS',json.dumps(checks,ensure_ascii=False))

    main()


def case_fix_regression():
    from browser_transport import add_campus_bundle, add_campus_styles, track_bindings, close_page, close_browser
    #!/usr/bin/env python3
    import shutil
    """2026-10-28 修复回归：真实 Chromium + Vue 交付 JS + 明确的 API 契约替身。

    使用可控旧响应乱序测试 UI，不代表 MySQL/Spring 集成通过。
    运行: python frontend/tests/ui_fix_regression.py
    """
    import json
    import os
    import re
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import BackendContractDouble
    from ui_harness import UI, ERRORS, IMAGES, fixture_call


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


    def paged(product):
        return {'items':[product],'page':1,'size':20,'total':1,'hasNext':False}


    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            f=TwoMerchantBackend()
            page=browser_page(browser,'/',f,race=True)
            expect(page.locator('.home-product')).to_have_count(6)
            field=page.get_by_role('textbox',name='搜索校园商品')
            field.fill('alpha');page.locator('.big-search button:not(.big-search-clear)').click()
            page.wait_for_function("window.__pending.some(p=>p.url.includes('q=alpha'))")
            field.fill('beta');page.locator('.big-search button:not(.big-search-clear)').click()
            page.wait_for_function("window.__pending.some(p=>p.url.includes('q=beta'))")
            beta={**f.products[0],'productId':'product-beta','title':'匹配beta'}
            alpha={**f.products[0],'productId':'product-alpha','title':'过期alpha'}
            page.evaluate('data=>window.__release("q=beta",data)',paged(beta))
            expect(page.locator('.home-product')).to_have_count(1)
            expect(page.locator('.home-product').first).to_contain_text('匹配beta')
            page.evaluate('data=>window.__release("q=alpha",data)',paged(alpha))
            page.wait_for_timeout(200)
            assert '匹配beta' in page.locator('.home-product').inner_text()
            assert '过期alpha' not in page.locator('.home-product').inner_text()
            checks.append('首页 alpha/beta 乱序只提交 beta')
            close_page(page)

            page=browser_page(browser,'/merchant/products',f,race=True)
            expect(page.locator('.product-table tbody tr')).to_have_count(4)
            page.evaluate('window.__holdMerchant=true')
            page.get_by_role('button',name='刷新',exact=False).click()
            page.wait_for_function("window.__pending.some(p=>p.url.includes('/merchants/m1/products/page'))")
            page.locator('.topbar-merchant-select select').select_option('m2')
            expect(page.locator('.product-table tbody tr')).to_have_count(2,timeout=15000)
            assert page.locator('.topbar-merchant-select select').input_value()=='m2'
            old={'items':[x for x in f.products if x['merchantId']=='m1'],'page':1,'size':9,'total':4,'hasNext':False}
            # 先完成新商户，再放回旧商户的商品结果：旧数据必须被抛弃。
            page.evaluate('data=>window.__release("/merchants/m1/products/page",data)',old)
            page.wait_for_timeout(200)
            assert page.locator('.product-table tbody tr').count()==2
            assert '当季新鲜苹果' in page.locator('.product-table').inner_text()
            assert '轻量空白笔记本' not in page.locator('.product-table').inner_text()
            checks.append('商户 m1/m2 切换时旧数据不能覆盖新商户')
            close_page(page)

            page=browser_page(browser,'/merchant/knowledge',f)
            expect(page.locator('.kb-base')).to_have_count(1)
            assert '商户一私有资料' in page.locator('.kb-list').inner_text()
            assert '商户二私有资料' not in page.locator('.kb-list').inner_text()
            page.locator('.topbar-merchant-select select').select_option('m2')
            expect(page.locator('.kb-list')).to_contain_text('商户二私有资料')
            assert '商户一私有资料' not in page.locator('.kb-list').inner_text()
            checks.append('知识库按当前商户过滤，切换后不会继续显示前商户')
            close_page(page)

            page=browser_page(browser,'/merchant/aftersales',f)
            expect(page.get_by_role('button',name='审核')).to_be_visible()
            page.get_by_role('button',name='审核').click()
            expect(page.get_by_role('button',name='同意退款')).to_be_disabled()
            page.locator('.review-inline textarea').fill('审核通过，等待模拟退款')
            expect(page.get_by_role('button',name='同意退款')).to_be_enabled()
            page.get_by_role('button',name='同意退款').click()
            expect(page.locator('.toast')).to_contain_text('操作成功')
            assert '审核通过，等待模拟退款' in f.refund_reasons
            checks.append('商户批准退款必须填写审核说明')
            close_page(page)

            page=browser_page(browser,'/admin/disputes',f)
            expect(page.get_by_role('button',name='查看处理')).to_be_visible()
            page.get_by_role('button',name='查看处理').click()
            expect(page.get_by_role('button',name='批准退款')).to_be_disabled()
            page.locator('.review-inline textarea').fill('平台复核同意')
            expect(page.get_by_role('button',name='批准退款')).to_be_enabled()
            checks.append('平台批准退款必须填写审核说明')
            close_page(page)

            f.members=[{'merchantId':'m1','userId':'u1','role':'CLERK','status':'ACTIVE'}]
            page=browser_page(browser,'/merchant/orders',f)
            expect(page.locator('.merchant-nav')).to_be_visible()
            for text in ('售后处理','店员管理','知识库','门店设置'):
                assert text not in page.locator('.merchant-nav').inner_text(),text
            page.evaluate("location.hash='/merchant/aftersales'")
            expect(page.locator('.access-denied')).to_contain_text('无权限访问')
            checks.append('店员菜单隐藏 Owner 入口，直接输入 Owner URL 被界面拒绝')
            close_page(page)
            # 已登录用户退出/重新登录：必须恢复首页公共列表，不能留空。
            f.logged=True
            page=browser_page(browser,'/',f)
            expect(page.locator('.home-product')).to_have_count(6)
            expect(page.locator('.account-pill')).to_be_visible()
            page.locator('.account-pill').click()
            expect(page.get_by_role('button',name='登录',exact=True)).to_be_visible()
            expect(page.locator('.home-product')).to_have_count(6)
            page.get_by_role('button',name='登录',exact=True).click()
            page.locator('#login-name').fill('testuser')
            page.locator('#login-password').fill('safe-test-password')
            page.locator('.login-dialog').get_by_role('button',name='登录',exact=True).click()
            expect(page.locator('.account-pill')).to_be_visible()
            expect(page.locator('.home-product')).to_have_count(6)
            checks.append('退出及重新登录后恢复公开商品，旧缓存不会造成空列表')
            close_page(page)

            # 跳出商户端后，旧商户商品晚到不应覆盖公开首页。
            page=browser_page(browser,'/merchant/products',f,race=True)
            expect(page.locator('.product-table tbody tr')).to_have_count(4)
            page.evaluate('window.__holdMerchant=true')
            page.get_by_role('button',name='刷新',exact=False).click()
            page.wait_for_function("window.__pending.some(p=>p.url.includes('/merchants/m1/products/page'))")
            page.locator('.sidebar-back').click()
            expect(page.locator('.home-product')).to_have_count(6)
            old={'items':[x for x in f.products if x['merchantId']=='m1'],'page':1,'size':9,'total':4,'hasNext':False}
            page.evaluate('data=>window.__release("/merchants/m1/products/page",data)',old)
            page.wait_for_timeout(160)
            expect(page.locator('.home-product')).to_have_count(6)
            checks.append('商户端切回购物端时旧库存/商品响应被丢弃')
            close_page(page)
            # 切换不同登录主体，后台原有数据不得留在无权账号页面。
            f.platform_admin=True
            f.user={'userId':'u1','username':'student001','displayName':'管理员A','status':'ACTIVE'}
            f.shops[1]['status']='SUSPENDED'
            page=browser_page(browser,'/admin/merchants',f)
            expect(page.locator('.ops-table tbody tr')).to_have_count(2)
            expect(page.locator('.ops-table tbody tr').filter(has_text='鲜果小站').get_by_text('暂停营业', exact=True)).to_be_visible()
            checks.append('平台商户列表正确展示暂停营业状态')
            f.platform_admin=False
            f.user={'userId':'u2','username':'student002','displayName':'普通用户B','status':'ACTIVE'}
            page.locator('.topbar-avatar').click()
            page.locator('#login-name').fill('student002')
            page.locator('#login-password').fill('safe-test-password')
            page.locator('.login-dialog').get_by_role('button',name='登录',exact=True).click()
            expect(page.locator('.access-denied')).to_contain_text('无权限访问')
            assert page.locator('.ops-table tbody tr').count()==0
            checks.append('管理员 A 登录切换至普通账号 B 后清空私有表格并阻止展示')
            close_page(page)

            f.platform_admin=False
            f.user={'userId':'u1','username':'student001','displayName':'商户A','status':'ACTIVE'}
            f.members=[{'merchantId':'m1','userId':'u1','role':'OWNER','status':'ACTIVE'},
                       {'merchantId':'m2','userId':'u2','role':'OWNER','status':'ACTIVE'}]
            page=browser_page(browser,'/merchant/inventory',f)
            expect(page.locator('.ops-table tbody tr')).to_have_count(4)
            f.user={'userId':'u2','username':'student002','displayName':'商户B','status':'ACTIVE'}
            page.locator('.topbar-avatar').click()
            page.locator('#login-name').fill('student002')
            page.locator('#login-password').fill('safe-test-password')
            page.locator('.login-dialog').get_by_role('button',name='登录',exact=True).click()
            expect(page.locator('.topbar-merchant-select select')).to_have_value('m2')
            expect(page.locator('.ops-table tbody tr')).to_have_count(2)
            assert 'sku0' not in page.locator('.ops-table tbody').inner_text()
            assert 'sku4' in page.locator('.ops-table tbody').inner_text()
            checks.append('账号 A/m1 切到账号 B/m2 后库存只显示新账号商户')
            close_page(page)
            assert not ERRORS, ERRORS
            close_browser(browser)
        print('PASSED',len(checks),'FIX REGRESSION CHECKS',json.dumps(checks,ensure_ascii=False))

    main()


def case_r1_correctness():
    """R1 D: Chromium + Vue + explicit API doubles; not a Java/MySQL acceptance claim."""
    import json
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import browser_page, TwoMerchantBackend
    from browser_transport import close_page, close_browser
    from ui_harness import ERRORS

    class Backend(TwoMerchantBackend):
        def __init__(self):
            super().__init__()
            self.attempts=[]
            self.cart=[dict(skuId='sku0',merchantId='m1',title='测试笔',specKey='标准装',quantity=1,priceCent=1200,quoteVersion=1,available=30,sellable=True)]
        def handle(self, route):
            path=urlparse(route.request.url).path.removeprefix('/api/v1')
            if path in ('/orders','/merchant-applications') and route.request.method=='POST':
                self.attempts.append({'path':path,'body':route.request.post_data_json,'key':route.request.headers.get('idempotency-key')})
                route.fulfill(status=503,json=self.data(None,'TEST','可重试的测试故障'))
                return
            return super().handle(route)

    def hold(page, path):
        page.evaluate('''path=>{
          window.__savedFetch=window.fetch;window.__held=[];
          window.fetch=(url,options={})=>String(url).split('?')[0]===path
            ?new Promise(resolve=>window.__held.push({resolve,url:String(url),options}))
            :window.__savedFetch(url,options);
          window.__finish=(data,status=200,code='0000')=>{const next=window.__held.shift();if(!next)throw Error('missing held request');next.resolve(new Response(JSON.stringify({code,info:'test',data}),{status}));};
        }''','/api/v1'+path)

    def pending(page):
        page.wait_for_function('window.__held.length>0')

    def wait_attempts(page, backend, count):
        for _ in range(100):
            if len(backend.attempts) >= count:
                return
            page.wait_for_timeout(50)
        raise AssertionError(f'expected {count} order attempts, got {len(backend.attempts)}')

    def finish(page,data,status=200,code='0000'):
        page.evaluate('([d,s,c])=>window.__finish(d,s,c)',[data,status,code])

    def main():
        checks=[]
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
            f=Backend();page=browser_page(browser,'/cart',f)
            expect(page.locator('.cart-line')).to_have_count(1)
            submit=page.get_by_role('button',name='提交订单',exact=True)
            submit.click()
            dialog=page.get_by_role('dialog',name='确认订单')
            expect(dialog).to_be_visible()
            confirm=dialog.get_by_role('button',name='确认下单（模拟支付）')
            confirm.click();wait_attempts(page,f,1)
            expect(dialog.locator('.mobile-hint')).to_contain_text('提交结果未知')
            confirm.click();wait_attempts(page,f,2)
            assert f.attempts[0]['key'] and f.attempts[0]['key']==f.attempts[1]['key']
            dialog.get_by_role('button',name='返回调整').click()
            expect(dialog).to_have_count(0)
            page.get_by_role('button',name='增加测试笔',exact=True).click();expect(page.locator('.mini-qty span')).to_have_text('2')
            submit.click()
            expect(dialog).to_be_visible()
            dialog.get_by_role('button',name='确认下单（模拟支付）').click();wait_attempts(page,f,3)
            assert f.attempts[-1]['key'] and f.attempts[-1]['key']!=f.attempts[0]['key']
            dialog.get_by_role('button',name='返回调整').click()
            expect(dialog).to_have_count(0)
            checks.append('cart unknown-result retry reuses key; changed quantity gets a fresh nonempty key')
            hold(page,'/cart');page.get_by_role('button',name='刷新',exact=True).click();pending(page)
            expect(page.locator('.status-panel--loading')).to_contain_text('加载购物车');expect(page.locator('.mobile-empty')).to_have_count(0)
            page.locator('.mobile-tabbar').get_by_role('button',name='订单',exact=True).click()
            expect(page.locator('.order-tabs')).to_be_visible();finish(page,f.cart)
            expect(page.locator('.cart-line')).to_have_count(0)
            checks.append('late cart read cannot repaint another route; loading is not empty')
            close_page(page)

            f=Backend();page=browser_page(browser,'/apply',f)
            for name,value in [('经营名称','测试店'),('联系人','测试人'),('联系电话','10000000000'),('首个门店名称','测试门店'),('自提位置','测试楼')]:
                page.get_by_label(name,exact=True).fill(value)
            submit=page.get_by_role('button',name='提交入驻申请',exact=True)
            submit.click();expect(page.locator('.toast')).to_contain_text('测试故障')
            submit.click();page.wait_for_timeout(100)
            assert f.attempts[0]['key']==f.attempts[1]['key'] and f.attempts[0]['key']
            page.get_by_label('经营名称',exact=True).fill('另一家测试店');submit.click();page.wait_for_timeout(100)
            assert f.attempts[-1]['key']!=f.attempts[0]['key']
            checks.append('application retry key tracks body changes')
            close_page(page)

            f=Backend();page=browser_page(browser,'/product/p0',f)
            expect(page.locator('.detail-info h1')).to_have_text(f.products[0]['title'])
            hold(page,'/products/p0');page.get_by_role('button',name='加入购物车',exact=True).click();pending(page)
            expect(page.get_by_role('button',name='增加',exact=True)).to_be_disabled()
            expect(page.locator('.sku-picker button')).to_be_disabled()
            finish(page,f.products[0]);expect(page.locator('.toast')).to_contain_text('已加入购物车')
            assert f.cart[0]['quantity']==2
            assert any(w['path']=='/cart' and w['method']=='POST' for w in f.writes)
            checks.append('add captures requested SKU/quantity and disables mutation during IO')
            close_page(page)

            for route in ['/product/%E0%A4%A','/orders/%ZZ','/shops/%E0%A4%A']:
                page=browser_page(browser,route,Backend());page.wait_for_timeout(100)
                expect(page.locator('.application')).to_be_visible();close_page(page)
            checks.append('malformed route escapes do not crash Vue')

            f=Backend();page=browser_page(browser,'/',f)
            page.locator('.big-search-camera-btn').first.focus();page.keyboard.press('Enter')
            expect(page.get_by_role('dialog')).to_be_visible()
            page.keyboard.press('Shift+Tab');assert page.evaluate("!!document.activeElement.closest('[role=dialog]')")
            page.keyboard.press('Escape');expect(page.get_by_role('dialog')).to_have_count(0)
            assert page.evaluate("document.activeElement.classList.contains('big-search-camera-btn')")
            checks.append('home modal keyboard entry, trap, escape and focus restoration')
            for width in [320,360,390,768]:
                page.set_viewport_size({'width':width,'height':900});page.wait_for_timeout(50)
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),width
            checks.append('home has no document overflow at 320/360/390/768px')
            close_page(page)

            f=Backend()
            f.orders=[dict(orderId=k,merchantId='m1',status='PAID',totalCent=1200,items=[],pickup={'status':'READY'}) for k in ['order-a','order-b']]
            page=browser_page(browser,'/orders/order-a',f)
            expect(page.locator('.order-metadata')).to_contain_text('order-a')
            hold(page,'/orders/order-a/pickup-token')
            page.get_by_role('button',name='领取自提凭证',exact=True).click();pending(page)
            page.evaluate("location.hash='/orders/order-b'")
            expect(page.locator('.order-metadata')).to_contain_text('order-b')
            finish(page,{'token':'old-order-secret','expiresAt':'2099-01-01T00:00:00Z'})
            expect(page.locator('.pickup-code code')).to_have_count(0)
            checks.append('late pickup token cannot enter another order detail')
            close_page(page)

            f=Backend();f.bases=[dict(id=k,merchantId='m1',name=k,visibility='PUBLIC') for k in ['base-a','base-b']]
            f.docs=[dict(id='doc-'+str(i),rootId='root-'+str(i),baseId='base-a',title='document-'+str(i),version=1,status='DRAFT',indexStatus='READY') for i in range(27)]
            page=browser_page(browser,'/merchant/knowledge',f)
            expect(page.locator('.kb-docs .ops-card-header')).to_contain_text('27 项')
            page.get_by_role('button',name='上传新版本',exact=True).first.click()
            page.locator('.kb-forms input[type=file]').set_input_files({'name':'test.txt','mimeType':'text/plain','buffer':b'test'})
            page.locator('.kb-base').filter(has_text='base-b').click()
            expect(page.locator('.kb-forms')).to_have_count(0)
            page.get_by_role('button',name='上传文档',exact=True).click()
            expect(page.locator('.kb-forms input:not([type=file])')).to_have_value('')
            assert page.locator('.kb-forms input[type=file]').evaluate('(el)=>el.files.length')==0
            expect(page.locator('.kb-forms h2')).to_have_text('上传文档')
            checks.append('base switch clears version root/title/file and shows server document total')
            close_page(page)

            f=Backend();page=browser_page(browser,'/merchant/products',f)
            page.get_by_role('button',name='新增商品',exact=True).click()
            hold(page,'/merchants/m1/images')
            import base64
            image=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAMAAAADCAIAAADZSiLoAAAAE0lEQVR4nGP8//8/AxgwQSgUFgBUJAMDB977AAAAAABJRU5ErkJggg==')
            page.locator('.merchant-modal input[type=file]').set_input_files({'name':'test.png','mimeType':'image/png','buffer':image});pending(page)
            page.locator('.merchant-modal-header button').click()
            page.locator('.topbar-merchant-select select').select_option('m2')
            page.get_by_role('button',name='新增商品',exact=True).click()
            finish(page,{'url':'/media/11111111-1111-1111-1111-111111111111.png'})
            expect(page.locator('.merchant-modal .product-image-list-field')).to_have_count(1)
            expect(page.locator('.merchant-modal .product-image-list img[src="/media/11111111-1111-1111-1111-111111111111.png"]')).to_have_count(0)
            expect(page.locator('.merchant-modal .image-field-notice')).to_have_count(0)
            page.keyboard.press('Escape')
            for width in [320,360,390,768]:
                page.set_viewport_size({'width':width,'height':900});page.wait_for_timeout(60)
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1'),('merchant',width)
            checks.append('late image upload cannot modify a new merchant form; narrow table stays inside scroller')
            close_page(page)

            f=Backend();page=browser_page(browser,'/merchant/products',f)
            expect(page.locator('.inspector-product')).to_contain_text('书写顺滑中性笔')
            page.locator('.inspector-tabs').get_by_role('button',name='基本信息').click()
            page.locator('.inspector-body input[type=file]').set_input_files({'name':'bad.svg','mimeType':'image/svg+xml','buffer':b'<svg/>'})
            expect(page.get_by_role('button',name='保存修改')).to_be_disabled()
            page.locator('.inspector-tabs').get_by_role('button',name='库存',exact=True).click()
            page.locator('.inspector-tabs').get_by_role('button',name='基本信息').click()
            expect(page.locator('.inspector-body .image-field-error')).to_be_visible()
            expect(page.get_by_role('button',name='保存修改')).to_be_disabled()
            page.locator('.product-table tbody tr').filter(has_text='书写顺滑中性笔').click()
            page.locator('.inspector-tabs').get_by_role('button',name='基本信息').click()
            expect(page.locator('.inspector-body .image-field-error')).to_be_visible()
            expect(page.get_by_role('button',name='保存修改')).to_be_disabled()
            page.get_by_role('button',name='放弃本次图片选择').click()
            expect(page.get_by_role('button',name='保存修改')).to_be_enabled()
            assert not f.uploaded_images
            checks.append('invalid image survives tab switches and same-product reselection until explicitly abandoned')
            hold(page,'/merchants/m1/images')
            page.locator('.inspector-body input[type=file]').set_input_files({'name':'test.png','mimeType':'image/png','buffer':image});pending(page)
            page.get_by_role('textbox',name='搜索商品').fill('轻量空白笔记本')
            expect(page.locator('.inspector-product')).to_contain_text('轻量空白笔记本')
            finish(page,{'url':'/media/22222222-2222-2222-2222-222222222222.png'})
            page.wait_for_timeout(100)
            expect(page.locator('.inspector-body .product-image-list-field')).to_have_count(1)
            expect(page.locator('.inspector-body .product-image-list img[src="/media/22222222-2222-2222-2222-222222222222.png"]')).to_have_count(0)
            expect(page.get_by_role('button',name='保存修改')).to_be_enabled()
            checks.append('late image upload cannot enter the next product after a paged search')
            close_page(page)

            f=Backend();page=browser_page(browser,'/',f)
            expect(page.locator('.home-product')).to_have_count(6)
            hold(page,'/merchants/public/page')
            page.locator('.account-pill').click();pending(page)
            page.get_by_role('textbox',name='搜索校园商品').click()
            page.locator('.popular-tags button').first.click()
            for _ in range(page.evaluate('window.__held.length')):
                finish(page,{'items':f.shops,'page':1,'size':50,'total':2,'hasNext':False})
            expect(page.locator('.merchant-card')).to_have_count(2)
            expect(page.locator('.category-item')).to_have_count(4)
            checks.append('product search cannot discard delayed base merchants/categories')
            close_page(page)
            assert not ERRORS,ERRORS
            close_browser(browser)
        print('PASS',len(checks),json.dumps(checks,ensure_ascii=True))
    main()


def case_remediation():
    """Chromium + HTTP doubles: remediation behavior and request ownership (no live DB)."""
    import json
    import shutil
    from urllib.parse import urlparse, parse_qs
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import RoleBackend
    from ui_harness import browser_page, ERRORS
    from browser_transport import close_page, close_browser


    class Backend(RoleBackend):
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


    def main():
        checks = []
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'))
            f = Backend()
            page = browser_page(browser, '/', f, before_mount="""() => {
              const fetch = window.fetch;
              window.fetch = async (url, options) => {
                if (String(url).endsWith('/auth/me')) await new Promise(resolve => window.releaseSession = resolve);
                return fetch(url, options);
              };
            }""")
            page.wait_for_function('typeof window.releaseSession === "function"')
            page.evaluate("location.hash='/account'")
            expect(page.get_by_text('正在恢复身份与权限…', exact=True)).to_be_visible()
            expect(page.locator('.account-profile')).to_have_count(0)
            page.evaluate('window.releaseSession()')
            expect(page.locator('.account-profile')).to_contain_text(f.user['username'])
            assert f.count('/auth/me') == 1
            checks.append('navigation during session recovery waits for one shared identity request')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/merchant/settings', f)
            field = page.locator('.ops-settings input').first
            expect(field).not_to_have_value('')
            before = len(f.requests)
            field.fill('新的经营名称')
            page.get_by_role('button', name='保存设置').click()
            expect(page.locator('.toast')).to_contain_text('门店资料已保存')
            expect(field).to_have_value('新的经营名称')
            assert not any(m == 'GET' and path != '/auth/csrf' for m, path, _ in f.requests[before:]), f.requests[before:]
            checks.append('profile PUT response updates form without follow-up GET')
            close_page(page)

            page = browser_page(browser, '/merchant/team', f)
            select = page.locator('.compact-select').first
            expect(select).to_have_value('CLERK')
            # Add an allowed target option so the failing request is exercised.
            page.evaluate("document.querySelector('.compact-select').add(new Option('测试角色','Rtest'))")
            select.select_option('Rtest')
            expect(page.locator('.toast')).to_contain_text('拒绝角色修改')
            expect(select).to_have_value('CLERK')
            checks.append('rejected role update restores server role')
            close_page(page)

            f = Backend()
            f.products[0]['skus'] = [dict(skuId='a', specKey='规格A', status='ACTIVE', priceCent=1500, available=5), dict(skuId='b', specKey='规格B', status='ACTIVE', priceCent=800, available=2)]
            page = browser_page(browser, '/', f)
            card = page.locator('.home-product').first
            expect(card).to_contain_text('¥8.00 起')
            card.click()
            expect(page.locator('.sku-picker button').first).to_have_attribute('aria-pressed', 'true')
            for _ in range(4):
                page.get_by_role('button', name='增加', exact=True).click()
            expect(page.locator('.quantity-picker b')).to_have_text('5')
            page.get_by_role('button', name='规格B', exact=True).click()
            expect(page.locator('.quantity-picker b')).to_have_text('1')
            checks.append('minimum price label matches SKU; switching stock resets quantity')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/admin/merchants', f)
            dialogs = []
            def dismiss(dialog):
                dialogs.append((dialog.type, dialog.message))
                dialog.dismiss()
            page.on('dialog', dismiss)
            page.get_by_role('button', name='停用', exact=True).first.click()
            assert dialogs[-1][0] == 'prompt' and f.shops[0]['name'] in dialogs[-1][1]
            assert not any(m == 'POST' and path.endswith('/state') for m, path, _ in f.requests)
            page.remove_listener('dialog', dismiss)
            def accept(dialog):
                dialogs.append((dialog.type, dialog.message))
                dialog.accept('违规经营' if dialog.type == 'prompt' else None)
            page.on('dialog', accept)
            page.get_by_role('button', name='停用', exact=True).first.click()
            expect(page.locator('.toast')).to_contain_text('操作成功')
            assert [d[0] for d in dialogs[-2:]] == ['prompt', 'confirm']
            checks.append('merchant suspension requires reason and named confirmation; cancel writes nothing')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/admin/products', f)
            page.on('dialog', dismiss)
            page.get_by_role('button', name='强制下架', exact=True).first.click()
            assert dialogs[-1][0] == 'confirm' and f.products[0]['title'] in dialogs[-1][1]
            assert not any(m == 'POST' and path.endswith('/unpublish') for m, path, _ in f.requests)
            checks.append('force unpublish confirms product name and cancellation makes no write')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/merchant/orders', f)
            expect(page.locator('.sdd-pager')).to_be_visible()
            assert f.count('/merchants/m1/orders/page') == 1
            assert f.count('/merchants/m1/products/page') == 0
            assert f.count('/merchants/m1/stocks/page') == 0
            page.get_by_role('button', name='下一页', exact=True).click()
            page.wait_for_function("document.querySelector('.sdd-pager').innerText.includes('2')")
            page.wait_for_timeout(100)
            before = f.count('/merchants/m1/orders/page')
            page.get_by_role('button', name='已支付', exact=True).click()
            page.wait_for_timeout(400)
            assert f.count('/merchants/m1/orders/page') == before + 1
            checks.append('orders own their only initial GET; page-two filter triggers one GET')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/merchant/products', f)
            expect(page.locator('.product-table tbody tr')).not_to_have_count(0)
            before = f.count('/merchants/m1/products/page')
            # Use the actual product search input independent of its copy.
            search = page.locator('.merchant-search input, .admin-search input, .ops-search input, .table-search input')
            if search.count() == 0:
                search = page.locator('input[placeholder]').first
            search.first.fill('leave immediately')
            page.evaluate("location.hash='/cart'")
            expect(page.locator('.mobile-page-top b')).to_have_text('购物车')
            page.wait_for_timeout(400)
            assert f.count('/merchants/m1/products/page') == before
            checks.append('leaving products cancels pending search timer; cart does not fetch public products')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/apply', f)
            expect(page.get_by_role('button', name='提交入驻申请', exact=True)).to_be_visible()
            assert f.count('/invitations') == 0 and f.count('/merchant-applications/mine/page') == 0
            checks.append('application form does not fetch history or invitations')
            close_page(page)

            f = Backend()
            page = browser_page(browser, '/', f)
            expect(page.locator('.home-product').first).to_be_visible()
            page.evaluate("""() => {
              const fetch = window.fetch;
              window.fetch = async (url, options) => {
                if (String(url).endsWith('/workspace')) await new Promise(resolve => window.releaseContext = resolve);
                return fetch(url, options);
              };
              location.hash='/admin/products';
            }""")
            expect(page.get_by_text('正在恢复身份与权限…', exact=True)).to_be_visible()
            expect(page.locator('.access-denied')).to_have_count(0)
            page.wait_for_function('typeof window.releaseContext === "function"')
            page.evaluate('window.releaseContext()')
            expect(page.get_by_role('button', name='强制下架', exact=True).first).to_be_visible()
            page.evaluate("""() => {
              const fetch = window.fetch;
              window.fetch = (url, options) => String(url).includes('/admin/products/page')
                ? Promise.resolve(new Response(JSON.stringify({code:'FAIL',info:'加载商品失败'}), {status:500}))
                : fetch(url, options);
            }""")
            page.get_by_role('button', name='刷新', exact=True).click()
            expect(page.locator('.status-panel--error')).to_contain_text('加载商品失败')
            expect(page.get_by_role('button', name='强制下架', exact=True)).to_have_count(0)
            expect(page.get_by_role('button', name='重新加载', exact=True)).to_be_visible()
            checks.append('workspace recovery has no forbidden flash; list error offers retry and hides writes')
            close_page(page)

            f = Backend()
            f.cart = [dict(skuId='cart1', merchantId='m1', title='测试商品', specKey='规格', quantity=1, priceCent=100, available=30, sellable=True)]
            page = browser_page(browser, '/cart', f)
            expect(page.get_by_role('button', name='提交订单', exact=True)).to_be_visible()
            page.evaluate("""() => {
              const fetch = window.fetch;
              window.fetch = (url, options) => String(url).endsWith('/cart') && options.method === 'GET'
                ? new Promise(() => {}) : fetch(url, options);
            }""")
            page.get_by_role('button', name='刷新', exact=True).click()
            expect(page.get_by_role('button', name='提交订单', exact=True)).to_be_disabled()
            checks.append('cart refresh locks checkout while old rows remain visible')
            close_page(page)

            page = browser_page(browser, '/merchant/unknown', f)
            expect(page.get_by_text('404', exact=True)).to_be_visible()
            close_page(page)
            checks.append('unknown backoffice route displays 404')
            assert not ERRORS, ERRORS
            close_browser(browser)
        print(json.dumps(dict(status='PASS', kind='CHROMIUM_WITH_API_DOUBLES', checks=checks), ensure_ascii=False))


    main()


def case_review_regression():
    """PR48 review edges: Chromium with explicit HTTP doubles and abort-aware delays."""
    import json
    import shutil
    from urllib.parse import urlparse
    from playwright.sync_api import sync_playwright, expect
    from ui_harness import RemediationBackend as Backend
    from ui_harness import browser_page, ERRORS
    from browser_transport import close_page, close_browser


    class AuthBackend(Backend):
        def handle(self, route):
            path = urlparse(route.request.url).path.removeprefix('/api/v1')
            if path == '/workspace' and not self.logged:
                self.requests.append(('GET', path, {}))
                return route.fulfill(status=401, json=self.data(None, 'A0004', '请先登录'))
            return super().handle(route)


    def login(page):
        page.get_by_role('button', name='登录', exact=True).click()
        dialog = page.locator('form.login-dialog')
        dialog.locator('#login-name').fill('fixture_admin')
        dialog.locator('#login-password').fill('fixture-password')
        dialog.locator('button[type=submit]').click()


    def anonymous_backend(browser):
        for route, title in [('/admin', '平台总览'), ('/admin/products', '商品监管'), ('/admin/knowledge', '知识库'), ('/merchant/settings', '门店设置')]:
            f = AuthBackend(); f.logged = False
            page = browser_page(browser, route, f)
            try:
                login(page)
                expect(page.locator('.merchant-page-heading h1')).to_have_text(title)
                expect(page.locator('form.login-dialog')).to_have_count(0)
                expect(page.locator('.access-denied')).to_have_count(0)
                assert page.evaluate('location.hash') in ('', '#' + route)
                # Logged-in context is restored exactly once; anonymous never requests it.
                assert f.count('/workspace') == 1
            finally:
                close_page(page)


    def slow_initial_data(browser):
        f = AuthBackend()
        page = browser_page(browser, '/', f, before_mount="""() => {
          const fetch = window.fetch;
          window.initialPending = []; window.baseAborted = [];
          window.releaseInitial = () => window.initialPending.splice(0).forEach(resolve => resolve());
          window.fetch = async (url, options = {}) => {
            const u = new URL(url, 'http://contract.local');
            const base = u.pathname.endsWith('/categories') || u.pathname.includes('/merchants/public/page');
            if (base || (u.pathname.endsWith('/products/page') && !u.searchParams.has('q'))) {
              options.signal?.addEventListener('abort', () => { if (base) window.baseAborted.push(u.pathname); });
              await new Promise(resolve => window.initialPending.push(resolve));
              if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError');
            }
            return fetch(url, options);
          };
        }""")
        try:
            page.wait_for_function('window.initialPending.length === 3')
            search = page.get_by_role('textbox', name='搜索校园商品')
            search.fill(f.products[0]['title'])
            page.locator('.big-search button:not(.big-search-clear)').click()
            expect(page.locator('.home-product')).to_have_count(1)
            assert page.evaluate('window.baseAborted') == []
            page.evaluate('window.releaseInitial()')
            expect(page.locator('.category-item')).not_to_have_count(0)
            expect(page.locator('.merchant-card')).not_to_have_count(0)
            expect(page.locator('.home-product')).to_have_count(1)
        finally:
            close_page(page)


    def identity_request_counts(browser):
        f = AuthBackend(); f.logged = False
        page = browser_page(browser, '/', f)
        try:
            expect(page.locator('.home-product').first).to_be_visible()
            paths = ['/products/page', '/categories', '/merchants/public/page']
            assert [f.count(path) for path in paths] == [1, 1, 1]
            login(page)
            expect(page.locator('.account-pill')).to_be_visible()
            expect(page.locator('.home-product').first).to_be_visible()
            page.wait_for_timeout(150)
            assert [f.count(path) for path in paths] == [2, 2, 2]
            page.locator('.account-pill').click()
            expect(page.locator('.header-login')).to_be_visible()
            expect(page.locator('.home-product').first).to_be_visible()
            page.wait_for_timeout(150)
            assert [f.count(path) for path in paths] == [3, 3, 3]
        finally:
            close_page(page)


    def session_failure(browser):
        for route in ['/', '/admin/products']:
            for mode in ['503', 'timeout']:
                f = AuthBackend(); f.logged = False
                script = """mode => {
                  const fetch = window.fetch;
                  if (mode === 'timeout') {
                    const timer = window.setTimeout;
                    window.setTimeout = (fn, ms, ...args) => {
                      if (ms === 15000) { window.setTimeout = timer; return timer(fn, 40, ...args); }
                      return timer(fn, ms, ...args);
                    };
                  }
                  window.fetch = (url, options = {}) => {
                    if (String(url).endsWith('/auth/me')) {
                      if (mode === '503') return Promise.resolve(new Response(JSON.stringify({code:'UNAVAILABLE',info:'会话暂不可用'}), {status:503}));
                      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('aborted','AbortError'))));
                    }
                    return fetch(url, options);
                  };
                }"""
                page = browser_page(browser, route, f, before_mount='(' + script + ')(' + json.dumps(mode) + ')')
                try:
                    if route == '/':
                        expect(page.locator('.home-product').first).to_be_visible()
                        expect(page.locator('.header-login')).to_be_visible()
                        login(page)
                        # 登录后再次核验会话；第二次超时使用真实的默认 15 秒。
                        expect(page.locator('.account-pill')).to_be_visible(timeout=20000)
                        expect(page.locator('.home-product').first).to_be_visible()
                        expect(page.locator('form.login-dialog')).to_have_count(0)
                    else:
                        expect(page.get_by_role('button', name='重试', exact=True)).to_be_visible()
                        expect(page.locator('.merchant-shell')).to_have_count(0)
                        assert f.count('/workspace') == 0 and f.count('/admin/products/page') == 0
                finally:
                    close_page(page)


    def main():
        passed, failed = [], []
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'))
            for case in [anonymous_backend, slow_initial_data, identity_request_counts, session_failure]:
                try:
                    case(browser); passed.append(case.__name__)
                except Exception as error:
                    failed.append(dict(case=case.__name__, error=str(error)))
            close_browser(browser)
        print(json.dumps(dict(status='FAILED' if failed or ERRORS else 'PASS', kind='CHROMIUM_WITH_API_DOUBLES', passed=passed, failed=failed, browserErrors=ERRORS), ensure_ascii=False))
        if failed or ERRORS:
            raise SystemExit(1)


    main()


def case_sdd_integration():
    from browser_transport import track_bindings, close_page, close_browser
    #!/usr/bin/env python3
    import shutil
    """SDD A/B 修复：使用真实 Vue/Chromium + 明确标识的 HTTP 契约替身。非 Java/MySQL 联调。"""
    import json
    from copy import deepcopy
    from playwright.sync_api import sync_playwright,expect
    from ui_harness import render, BackendContractDouble, ERRORS
    from urllib.parse import urlparse

    checks=[]
    def check(cond,msg):
     assert cond,msg
     checks.append(msg)

    class BackofficeBackend(BackendContractDouble):
     def __init__(self):
      super().__init__()
      self.logged=True
      self.bodies=[]
     def handle(self,route):
      if route.request.method=='POST':
       self.bodies.append((urlparse(route.request.url).path,route.request.post_data_json))
      return super().handle(route)

    with sync_playwright() as x:
     browser=x.chromium.launch(headless=True,executable_path=os.environ.get('CHROMIUM_PATH') or shutil.which('chromium'),args=['--no-sandbox'])
     f=BackendContractDouble();f.logged=True
     # 130+ products force a second/third page, search must reach beyond first 100.
     for i in range(135):
      p=deepcopy(f.products[0]);p.update(productId='large-'+str(i).zfill(3),merchantId='m1',title='测试商品 '+str(i).zfill(3),status='PUBLISHED')
      p['skus'][0]['skuId']='large-sku-'+str(i).zfill(3)
      f.products.append(p)
     p=render(browser,'/',False,(430,932),f)
     expect(p.locator('.home-product')).to_have_count(20)
     check(p.locator('.sdd-pager').inner_text().find('141')>=0,'首页读取真实 total，不限 100 条')
     p.locator('.sdd-pager').get_by_role('button',name='下一页').click()
     expect(p.locator('.home-product')).to_have_count(20)
     expect(p.locator('.home-product').first).to_contain_text('测试商品');check(True,'消费者首页服务器翻页')
     p.get_by_role('textbox',name='搜索校园商品').fill('测试商品 134')
     p.get_by_role('button',name='搜索',exact=True).click()
     expect(p.locator('.home-product')).to_have_count(1)
     check('134' in p.locator('.home-product').inner_text(),'公开商品服务器搜索覆盖第 100 条之后')
     close_page(p)
     p=render(browser,'/shops/m1',False,(430,932),f)
     expect(p.locator('.shop-hero')).to_contain_text('林间文具铺')
     expect(p.locator('.shop-product-card')).to_have_count(12)
     p.locator('.shop-pagination').get_by_role('button',name='下一页').click()
     expect(p.locator('.shop-product-card')).to_have_count(12)
     check(True,'公开商户详情 + 商户商品独立分页')
     close_page(p)
     p=render(browser,'/merchant/products',False,(1448,980),f)
     expect(p.locator('.product-table tbody tr')).to_have_count(9)
     expect(p.locator('.product-tabs button').first).to_contain_text(str(sum(z['merchantId']=='m1' for z in f.products)))
     check(True,'商户商品页签显示服务器总数而非当前页行数')
     p.get_by_role('textbox',name='搜索商品').fill('测试商品 134')
     expect(p.locator('.product-table')).to_contain_text('测试商品 134')
     check(p.locator('.product-table tbody tr').count()==1,'商户商品远端过滤覆盖全部数据')
     p.get_by_role('textbox',name='搜索商品').fill('')
     expect(p.locator('.product-table tbody tr')).to_have_count(9)
     p.locator('.table-footer').get_by_role('button',name='下一页').click()
     expect(p.locator('.product-table tbody tr')).to_have_count(9)
     check(True,'商户商品分页从服务端返回')
     p.get_by_role('button',name='新增商品').click()
     p.locator('.merchant-modal input.admin-input').nth(0).fill('双规格笔记本')
     p.locator('.merchant-modal .sku-create-row').nth(0).locator('input.admin-input').nth(0).fill('A5')
     p.locator('.merchant-modal .sku-create-row').nth(0).locator('input.admin-input').nth(1).fill('5.00')
     p.get_by_role('button',name='添加规格').click()
     p.locator('.merchant-modal .sku-create-row').nth(1).locator('input.admin-input').nth(0).fill('A4')
     p.locator('.merchant-modal .sku-create-row').nth(1).locator('input.admin-input').nth(1).fill('9.00')
     p.get_by_role('button',name='保存商品').click()
     expect(p.locator('.toast')).to_contain_text('商品已创建')
     product=next(z for z in f.products if z['productId']=='p-created')
     check(len(product['skus'])==2,'创建商品提交多规格 SKU 数组')
     # 商品可能位于任意服务器分页，必须搜索而非假定在当前页。
     p.get_by_role('textbox',name='搜索商品').fill('双规格笔记本')
     expect(p.locator('.product-table tbody tr').filter(has_text='双规格笔记本')).to_have_count(1)
     p.locator('.product-table tbody tr').filter(has_text='双规格笔记本').click()
     p.locator('.inspector-tabs').get_by_role('button',name='规格售价').click()
     p.get_by_role('button',name='新增规格').click()
     p.locator('.merchant-modal input.admin-input').nth(0).fill('B5')
     p.locator('.merchant-modal input.admin-input').nth(1).fill('7.50')
     p.get_by_role('button',name='保存规格').click()
     check(len(product['skus'])==3,'已创建商品可追加 SKU')
     close_page(p)
     p=render(browser,'/admin/products',False,(1448,980),f)
     expect(p.locator('.ops-table tbody tr')).to_have_count(12)
     p.locator('.sdd-pager').get_by_role('button',name='下一页').click()
     expect(p.locator('.ops-table tbody tr')).to_have_count(12)
     check(True,'平台商品监管返回分页结果')
     close_page(p)
     # Document version upload must retain the same rootId instead of creating a new tree.
     k=BackendContractDouble();k.logged=True
     k.bases=[{'id':'kb1','name':'校内规范','merchantId':'m1','visibility':'PUBLIC'}]
     k.docs=[{'id':'doc1','rootId':'root1','baseId':'kb1','title':'原始规范','version':1,'status':'PUBLISHED','indexStatus':'READY','createdAt':'2026-10-28T08:00:00Z'}]
     p=render(browser,'/merchant/knowledge',False,(1448,980),k)
     expect(p.locator('.kb-doc')).to_have_count(1)
     p.locator('.kb-doc-actions').get_by_role('button',name='上传新版本').click()
     expect(p.locator('.kb-forms h2')).to_contain_text('上传新版本')
     p.locator('.kb-forms input[type=file]').set_input_files({'name':'new.md','mimeType':'text/markdown','buffer':b'# updated documentation'})
     p.get_by_role('button',name='上传并索引').click()
     expect(p.locator('.kb-doc')).to_have_count(2)
     check(k.doc_uploads and k.doc_uploads[-1]['rootId']=='root1' and k.docs[-1]['version']==2,'知识新版本保持 rootId 并递增版本号')
     close_page(p)
     # Historic order images are immutable snapshots. Old rows without a picture
     # must show a placeholder, never the new image from the current Catalog.
     history=BackendContractDouble();history.logged=True
     history.products[0]['imageUrl']='/media/changed-after-purchase.png'
     history.orders=[{'orderId':'old-order-1','buyerId':'u1','merchantId':'m1','merchantName':'林间文具铺（测试）','storeId':'s1',
       'status':'COMPLETED','totalCent':1200,'createdAt':'2026-10-20T12:00:00Z','deadline':None,'pickup':None,'afterSale':None,
       'items':[{'skuId':'sku0','title':'书写顺滑中性笔','specKey':'标准装','unitPriceCent':1200,'quantity':1,'imageUrl':''}]}]
     p=render(browser,'/orders',False,(430,932),history)
     expect(p.locator('.consumer-order-card')).to_have_count(1)
     expect(p.locator('.consumer-order-card img')).to_have_attribute('src','./images/product-placeholder.svg')
     p.locator('.consumer-order-card').click()
     expect(p.locator('.order-detail-line')).to_have_count(1)
     expect(p.locator('.order-detail-line img')).to_have_attribute('src','./images/product-placeholder.svg')
     check(True,'旧订单无图使用占位图，不回查商户修改后的商品主图')
     close_page(p)
     check(not history.unhandled,'旧订单页面未调用未实现的契约替身接口')
     # Extracted back-office views must still update parent state and submit the same scoped actions.
     back=BackofficeBackend()
     back.orders=[
      {'orderId':'order-one','merchantId':'m1','status':'PAID','totalCent':1200,'createdAt':'2026-11-01T08:00:00Z',
       'pickup':{'status':'WAIT_PREP'},'items':[{'skuId':'sku0','title':'测试商品一','specKey':'标准','quantity':1}]},
      {'orderId':'order-two','merchantId':'m1','status':'PAID','totalCent':2000,'createdAt':'2026-11-02T08:00:00Z',
       'pickup':{'status':'WAIT_PREP'},'items':[{'skuId':'sku1','title':'测试商品二','specKey':'标准','quantity':1}]},
     ]
     p=render(browser,'/merchant/orders',False,(1448,980),back)
     expect(p.locator('.ops-table tbody tr')).to_have_count(2)
     p.locator('.ops-table tbody tr').nth(1).get_by_role('button',name='#order-two',exact=True).click()
     expect(p.locator('.order-inspector')).to_contain_text('order-two')
     p.get_by_role('button',name='开始备货').click()
     expect(p.get_by_role('button',name='备货完成')).to_be_visible()
     check(any(w['path']=='/merchants/m1/orders/order-two/prepare' and w['csrf'] for w in back.writes),'订单选择与备货操作保留商户作用域')
     close_page(p)
     p=render(browser,'/merchant/inventory',False,(1448,980),back)
     expect(p.locator('.ops-table tbody tr')).to_have_count(4)
     p.locator('.ops-table tbody tr').first.get_by_role('button',name='补货').click()
     expect(p.locator('#merchantops-field-1')).to_have_value('sku0')
     p.locator('#merchantops-field-2').fill('3')
     p.get_by_role('button',name='确认补货').click()
     expect(p.locator('.toast')).to_contain_text('操作成功')
     check(any(w['path']=='/merchants/m1/stocks/sku0/replenish' and w['hasIdempotency'] for w in back.writes)
           and any(path.endswith('/stocks/sku0/replenish') and body['quantity']==3 for path,body in back.bodies),
           '库存行选择与补货保留数量和幂等键')
     close_page(p)
     p=render(browser,'/admin/applications',False,(1448,980),back)
     expect(p.locator('.ops-sideform')).to_contain_text(back.applications[0]['merchantName'])
     expect(p.get_by_role('button',name='驳回')).to_be_disabled()
     p.locator('#platform-field-1').fill('资料需要补充')
     p.get_by_role('button',name='驳回').click()
     expect(p.locator('.ops-sideform')).to_contain_text('已驳回')
     check(any(path.endswith('/admin/merchant-applications/a1/review') and body=={'approved':False,'reason':'资料需要补充'} for path,body in back.bodies),
           '平台审核意见与拒绝操作从视图正确传回页面')
     close_page(p)
     check(not f.unhandled,'没有调用未实现的契约替身接口')
     check(not ERRORS,'没有 Chromium 未捕获异常')
     close_browser(browser)
    print('PASSED',len(checks),'SDD browser checks',json.dumps(checks,ensure_ascii=False))


CASES = [
    ("case_audit_contract", case_audit_contract),
    ("case_permission_correctness", case_permission_correctness),
    ("case_rbac_regression", case_rbac_regression),
    ("case_fix_regression", case_fix_regression),
    ("case_r1_correctness", case_r1_correctness),
    ("case_remediation", case_remediation),
    ("case_review_regression", case_review_regression),
    ("case_sdd_integration", case_sdd_integration),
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
