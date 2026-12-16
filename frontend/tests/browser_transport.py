"""等待契约替身的绑定回调完成后关闭页面，避免测试退出时遗留异步通道任务。"""

import re
import sys
from pathlib import Path
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))

from evidence import evidence_dir, evidence_path

BUNDLE_ORIGIN = 'https://campus-ui.local'


def add_campus_styles(page, ui):
    """离线 DOM 注入使用与同源样式入口相同的模块及层叠顺序。"""
    root = (ui / 'src/styles').resolve()
    imports = re.compile(r'(?m)^@import\s+[\'"](\./[\w./-]+\.css)[\'"];[ \t]*$')

    def expand(path, parents=()):
        path = path.resolve()
        if root not in path.parents or path in parents:
            raise ValueError('Invalid or cyclic campus stylesheet import')
        source = path.read_text(encoding='utf-8')
        return imports.sub(lambda match: expand(path.parent / match.group(1), (*parents, path)), source)

    page.add_style_tag(content=expand(root / 'app.css'))


def add_campus_bundle(page, ui):
    """以原生 ES Module 加载打包后的 ui.bundle.js 及按路由拆分的 chunks/*.js，兼容离线 DOM 契约页。"""
    root = ui.resolve()

    def serve_bundle(route):
        rel = urlparse(route.request.url).path.lstrip('/')
        target = (root / rel).resolve()
        if not rel.endswith('.js') or (root != target.parent and root not in target.parents) or not target.is_file():
            route.fulfill(status=404, body='Not Found')
            return
        route.fulfill(
            status=200,
            headers={
                'Content-Type': 'application/javascript; charset=utf-8',
                'Access-Control-Allow-Origin': '*',
            },
            body=target.read_bytes(),
        )

    page.route(f'{BUNDLE_ORIGIN}/**', serve_bundle)
    page.add_script_tag(url=f'{BUNDLE_ORIGIN}/ui.bundle.js', type='module')


def track_bindings(page):
    page.evaluate('''() => {
      const invoke = window.__contractApi;
      window.__contractBindingsPending = 0;
      window.__contractApi = (...args) => {
        window.__contractBindingsPending++;
        return invoke(...args).finally(() => window.__contractBindingsPending--);
      };
    }''')


def close_page(page):
    if not page.is_closed():
        page.wait_for_function('() => (window.__contractBindingsPending || 0) === 0')
        page.close()


def close_browser(browser):
    for context in browser.contexts:
        for page in context.pages:
            close_page(page)
    browser.close()
