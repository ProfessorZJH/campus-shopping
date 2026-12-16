import assert from 'node:assert/strict';
import test from 'node:test';

function createMockHead() {
  const links = [];
  const makeLink = () => {
    const attrs = new Map();
    const el = {
      tagName: 'LINK',
      rel: '',
      href: '',
      parentNode: null,
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      remove() {
        const idx = links.indexOf(el);
        if (idx >= 0) links.splice(idx, 1);
      },
    };
    return el;
  };
  return {
    links,
    makeLink,
    querySelector(selector) {
      const m = /link\[data-design-theme-slot="([^"]+)"\]/.exec(selector);
      if (!m) return null;
      return links.find((l) => l.getAttribute('data-design-theme-slot') === m[1]) || null;
    },
    appendChild(el) {
      el.parentNode = this;
      links.push(el);
      return el;
    },
    removeChild(el) {
      el.remove();
    },
  };
}

test('design-theme dynamically loads and unloads non-default skin CSS without bloating initial load', async (t) => {
  const head = createMockHead();
  const rootEl = { dataset: {} };
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  t.after(() => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  });

  globalThis.window = {
    location: { search: '', hash: '' },
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {} },
  };
  globalThis.document = {
    documentElement: rootEl,
    head,
    createElement: (tag) => (tag === 'link' ? head.makeLink() : {}),
  };

  const { initDesignTheme, setConsumerTheme, setAdminTheme, resetDesignTheme } =
    await import('../src/services/design-theme.js');

  initDesignTheme();
  assert.equal(rootEl.dataset.consumerTheme, 'taobao');
  assert.equal(rootEl.dataset.adminTheme, 'antd');
  assert.equal(head.links.length, 0);

  setConsumerTheme('jd');
  assert.equal(head.links.length, 1);
  assert.equal(head.links[0].getAttribute('data-design-theme-slot'), 'consumer');
  assert.equal(head.links[0].getAttribute('data-design-theme-id'), 'jd');
  assert.equal(head.links[0].href, './src/styles/themes/consumer-jd.css');

  setConsumerTheme('youpin');
  assert.equal(head.links.length, 1);
  assert.equal(head.links[0].getAttribute('data-design-theme-id'), 'youpin');
  assert.equal(head.links[0].href, './src/styles/themes/consumer-youpin.css');

  setAdminTheme('arco');
  assert.equal(head.links.length, 2);
  const adminLink = head.querySelector('link[data-design-theme-slot="admin"]');
  assert.equal(adminLink?.getAttribute('data-design-theme-id'), 'arco');
  assert.equal(adminLink?.href, './src/styles/themes/admin-arco.css');

  setAdminTheme('meituan');
  assert.equal(head.links.length, 2);
  assert.equal(adminLink?.href, './src/styles/themes/admin-meituan.css');

  resetDesignTheme();
  assert.equal(rootEl.dataset.consumerTheme, 'taobao');
  assert.equal(rootEl.dataset.adminTheme, 'antd');
  assert.equal(head.links.length, 0);
});
