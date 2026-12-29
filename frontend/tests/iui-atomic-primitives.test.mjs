import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import 'react-dom';
import * as VueRuntime from 'vue';
import { compileScript, parse as parseSfc } from '@vue/compiler-sfc';
import ts from 'typescript';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const FRONTEND_SRC_ROOT = fileURLToPath(new URL('../src', import.meta.url));

async function loadSetupSfcModule(relPath, extraDeps = {}) {
  const absPath = join(FRONTEND_SRC_ROOT, relPath);
  const raw = readFileSync(absPath, 'utf8');
  const { descriptor } = parseSfc(raw, { filename: absPath });
  const compiled = compileScript(descriptor, {
    id: relPath.replace(/[^a-zA-Z0-9]/g, '_'),
    inlineTemplate: false,
  });
  const jsCode = ts.transpileModule(compiled.content, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: `${absPath}.ts`,
  }).outputText;

  const moduleObj = { exports: {} };
  const fn = new Function('require', 'module', 'exports', jsCode);
  const customRequire = (spec) => {
    if (spec === 'vue') return extraDeps.vue ?? VueRuntime;
    if (Object.prototype.hasOwnProperty.call(extraDeps, spec)) return extraDeps[spec];
    throw new Error(`Unexpected require in iui-atomic-primitives test harness: ${spec}`);
  };
  fn(customRequire, moduleObj, moduleObj.exports);
  return {
    component: moduleObj.exports.default,
    template: descriptor.template?.content || '',
  };
}

function createMinimalDom() {
  const createNode = (nodeType, tagName = '') => {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      nodeType,
      tagName: tagName.toUpperCase(),
      nodeName: nodeType === 3 ? '#text' : tagName.toUpperCase(),
      nodeValue: '',
      childNodes: [],
      parentNode: null,
      ownerDocument: null,
      style: {
        setProperty(k, v) {
          this[k] = v;
        },
        removeProperty(k) {
          delete this[k];
        },
        getPropertyValue(k) {
          return this[k] || '';
        },
      },
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      className: '',
      namespaceURI: 'http://www.w3.org/1999/xhtml',
      get firstChild() {
        return this.childNodes[0] ?? null;
      },
      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] ?? null;
      },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
          ? this.parentNode.childNodes[idx + 1]
          : null;
      },
      get previousSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
      },
      get textContent() {
        if (this.nodeType === 3) return this.nodeValue ?? '';
        return this.childNodes.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        if (this.nodeType === 3) {
          this.nodeValue = String(v ?? '');
          return;
        }
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = [];
        if (v !== '' && v != null) this.appendChild(doc.createTextNode(String(v)));
      },
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = this;
        child.ownerDocument = doc;
        this.childNodes.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (!ref) return this.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = this.childNodes.indexOf(ref);
        child.parentNode = this;
        child.ownerDocument = doc;
        if (idx === -1) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
        return child;
      },
      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(k, v) {
        attrs.set(String(k), String(v));
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      removeAttribute(k) {
        attrs.delete(String(k));
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev?.type) || []) fn(ev);
        return true;
      },
      select() {},
      focus() {},
      blur() {},
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      prepend(child) {
        return this.insertBefore(child, this.firstChild);
      },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getElementsByTagName() {
        return [];
      },
    };
    return node;
  };

  const doc = createNode(9, '#document');
  doc.defaultView = null;
  doc.documentElement = createNode(1, 'html');
  doc.head = createNode(1, 'head');
  doc.body = createNode(1, 'body');
  doc.documentElement.ownerDocument = doc;
  doc.head.ownerDocument = doc;
  doc.body.ownerDocument = doc;
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.execCommand = () => false;
  doc.getElementById = () => null;
  doc.createElement = (tag) => {
    const el = createNode(1, tag);
    el.ownerDocument = doc;
    return el;
  };
  doc.createElementNS = (ns, tag) => {
    const el = createNode(1, tag);
    el.namespaceURI = ns;
    el.ownerDocument = doc;
    return el;
  };
  doc.createTextNode = (text) => {
    const t = createNode(3);
    t.nodeValue = String(text ?? '');
    t.ownerDocument = doc;
    return t;
  };
  doc.createComment = (text) => {
    const c = createNode(8);
    c.nodeValue = String(text ?? '');
    c.ownerDocument = doc;
    return c;
  };
  doc.createDocumentFragment = () => {
    const f = createNode(11, '#document-fragment');
    f.ownerDocument = doc;
    return f;
  };
  doc.activeElement = doc.body;

  const winListeners = new Map();
  const win = {
    document: doc,
    HTMLElement: class MiniHTMLElement {},
    HTMLIFrameElement: class MiniHTMLIFrameElement {},
    Element: class MiniElement {},
    SVGElement: class MiniSVGElement {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9 },
    Event: class MiniEvent {
      constructor(type) {
        this.type = type;
      }
      preventDefault() {}
      stopPropagation() {}
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev?.type) || []) fn(ev);
      return true;
    },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }),
  };
  doc.defaultView = win;
  return { doc, win };
}

function findNodes(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes || []) findNodes(child, predicate, out);
  return out;
}

const SAMPLE_AUTHORITY = {
  proposalId: 'prop-atomic-1',
  budgetMaxCent: 3000,
  totalCent: 2390,
  defaultSkuIds: ['sku-tea', 'sku-coffee'],
  proposalQuantities: { 'sku-tea': 2, 'sku-coffee': 1 },
  itemsBySku: {
    'sku-tea': {
      skuId: 'sku-tea',
      title: '无糖原叶乌龙茶',
      storeName: '学一优选店',
      specKey: '500ml',
      imageUrl: '/media/oolong-tea.png',
      priceCent: 550,
      unitPriceCent: 110,
      unitPriceLabel: '¥1.10/100ml',
      available: 8,
      tradable: true,
    },
    'sku-coffee': {
      skuId: 'sku-coffee',
      title: '12h冰萃美式黑咖啡',
      storeName: '图书馆咖啡屋',
      specKey: '330ml',
      imageUrl: 'https://cdn.campus.test/coffee.webp',
      priceCent: 1290,
      unitPriceCent: 391,
      unitPriceLabel: '¥3.91/100ml',
      available: 3,
      tradable: true,
    },
    'sku-soldout': {
      skuId: 'sku-soldout',
      title: '限量抹茶拿铁',
      merchantName: '南区轻食站',
      specKey: '400ml',
      imageUrl: 'javascript:alert(1)',
      priceCent: 1680,
      available: 0,
      tradable: false,
    },
    'sku-noimg': {
      skuId: 'sku-noimg',
      title: '零度气泡水',
      merchantName: '北苑小卖部',
      specKey: '350ml',
      imageUrl: '',
      priceCent: 400,
      available: 25,
      tradable: true,
    },
  },
};

test('New authoritative pure host functions read strictly from AuthoritySnapshot & handle unknown/sold-out SKUs safely', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const {
    AuthorityContext,
    CartBridgeContext,
    createCampusOpenUiLibrary,
    enforceReactiveLineTotalInCode,
  } = await import('../src/genui/openui/reactIsland.ts');

  const lib = createCampusOpenUiLibrary({ current: SAMPLE_AUTHORITY });

  // Direct host function contract checks
  assert.equal(lib.functions.AuthTitle.fn({ skuId: 'sku-tea' }), '无糖原叶乌龙茶');
  assert.equal(lib.functions.AuthTitle.fn({ skuId: 'sku-soldout' }), '限量抹茶拿铁');
  assert.equal(lib.functions.AuthTitle.fn({ skuId: 'sku-unknown' }), '');

  assert.equal(lib.functions.AuthStore.fn({ skuId: 'sku-tea' }), '学一优选店');
  assert.equal(lib.functions.AuthStore.fn({ skuId: 'sku-soldout' }), '南区轻食站');
  assert.equal(lib.functions.AuthStore.fn({ skuId: 'sku-unknown' }), '');

  assert.equal(lib.functions.AuthSpec.fn({ skuId: 'sku-coffee' }), '330ml');
  assert.equal(lib.functions.AuthSpec.fn({ skuId: 'sku-unknown' }), '');

  assert.equal(lib.functions.AuthImage.fn({ skuId: 'sku-tea' }), '/media/oolong-tea.png');
  assert.equal(
    lib.functions.AuthImage.fn({ skuId: 'sku-coffee' }),
    'https://cdn.campus.test/coffee.webp',
  );
  assert.equal(lib.functions.AuthImage.fn({ skuId: 'sku-soldout' }), '');
  assert.equal(lib.functions.AuthImage.fn({ skuId: 'sku-unknown' }), '');

  assert.equal(lib.functions.AuthAvailable.fn({ skuId: 'sku-tea' }), 8);
  assert.equal(lib.functions.AuthAvailable.fn({ skuId: 'sku-soldout' }), 0);
  assert.equal(lib.functions.AuthAvailable.fn({ skuId: 'sku-unknown' }), 0);

  assert.equal(lib.functions.AuthUnitLabel.fn({ skuId: 'sku-tea' }), '¥1.10/100ml');
  assert.equal(lib.functions.AuthUnitLabel.fn({ skuId: 'sku-noimg' }), '');
  assert.equal(lib.functions.AuthUnitLabel.fn({ skuId: 'sku-unknown' }), '');

  // @CartTotal integer-cent math, stock clamping, unknown/sold-out ignoring
  assert.equal(
    lib.functions.CartTotal.fn({
      s1: 'sku-tea',
      q1: 2,
      s2: 'sku-coffee',
      q2: 1,
      s3: 'sku-soldout',
      q3: 5,
      s4: 'sku-unknown',
      q4: 9,
    }),
    23.9,
  );
  // Clamps qty > available (sku-coffee has available=3, 3 * 12.90 = 38.70)
  assert.equal(lib.functions.CartTotal.fn({ s1: 'sku-coffee', q1: 99 }), 38.7);

  // @AASplit cent-fair splitting
  assert.equal(
    lib.functions.AASplit.fn({ totalYuan: 71.3, people: 4 }),
    '人均 ¥17.82（其中 2 人 ¥17.83）',
  );
  assert.equal(lib.functions.AASplit.fn({ totalYuan: 71.2, people: 4 }), '人均 ¥17.80');
  assert.equal(lib.functions.AASplit.fn({ totalYuan: Number.NaN, people: 4 }), '实时锁定价');

  // @CaffeineAt & @CaffeineSafeHour
  assert.equal(lib.functions.CaffeineAt.fn({ mg: 120, hours: 5 }), 60);
  assert.equal(lib.functions.CaffeineAt.fn({ mg: 120, hours: 0 }), 120);
  assert.equal(lib.functions.CaffeineAt.fn({ mg: -20, hours: -3 }), 0);
  assert.equal(lib.functions.CaffeineSafeHour.fn({ mg: 100, drinkHour: 14, thresholdMg: 50 }), 19);
  assert.equal(lib.functions.CaffeineSafeHour.fn({ mg: 200, drinkHour: 16 }), 26);
  assert.equal(lib.functions.CaffeineSafeHour.fn({ mg: 30, drinkHour: 14, thresholdMg: 50 }), 14);

  // @Div(0, 0.5) NaN sentinel preserved + QtyStepper bound var recognized by enforceReactiveLineTotalInCode
  assert.ok(Number.isNaN(lib.functions.Div.fn({ a: 0, b: 0.5 })));
  assert.equal(lib.functions.Yuan.fn({ amount: Number.NaN }), '实时锁定价');

  const stepperBoundCode = [
    '$teaQty = 2',
    'st = QtyStepper("sku-tea", $teaQty)',
    't = Text(@Yuan(@LineTotal("sku-tea", $teaQty)))',
  ].join('\n');
  assert.equal(
    enforceReactiveLineTotalInCode(stepperBoundCode, SAMPLE_AUTHORITY),
    stepperBoundCode,
    'QtyStepper-bound variable must be accepted by enforceReactiveLineTotalInCode',
  );
  const unboundCode = 't = Text(@Yuan(@LineTotal("sku-tea", 99)))';
  assert.match(
    enforceReactiveLineTotalInCode(unboundCode, SAMPLE_AUTHORITY),
    /@Div\(0, 0\.5\)/,
    'Hardcoded @LineTotal literal must still degrade to @Div(0, 0.5) NaN sentinel',
  );

  // End-to-end inside OpenUI <Renderer> with @CartTotal + @AASplit + @Auth* functions
  const program = [
    'root = Col([tTitle, tStore, tSpec, tUnit, tTotal, tAa, tCaf, tSafe])',
    'tot = @CartTotal("sku-tea", 2, "sku-coffee", 1, "sku-soldout", 3, "sku-ghost", 5)',
    'tTitle = Text(@AuthTitle("sku-tea"))',
    'tStore = Text(@AuthStore("sku-tea"))',
    'tSpec = Text(@AuthSpec("sku-coffee"))',
    'tUnit = Text(@AuthUnitLabel("sku-tea"))',
    'tTotal = Text("合计 " + @Yuan(tot))',
    'tAa = Text(@AASplit(tot, 4))',
    'tCaf = Text("残余 " + @CaffeineAt(120, 5) + "mg")',
    'tSafe = Text("安全时刻 " + @CaffeineSafeHour(100, 14, 50) + "点")',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: SAMPLE_AUTHORITY },
      React.createElement(
        CartBridgeContext.Provider,
        { value: { reportSkuQty() {}, reportBudgetYuan() {} } },
        React.createElement(Renderer, { response: program, library: lib, isStreaming: false }),
      ),
    ),
  );
  assert.match(html, /无糖原叶乌龙茶/);
  assert.match(html, /学一优选店/);
  assert.match(html, /330ml/);
  assert.match(html, /¥1\.10\/100ml/);
  assert.match(html, /合计 ¥23\.90/);
  assert.match(html, /人均 ¥5\.97（其中 2 人 ¥5\.98）/);
  assert.match(html, /残余 60mg/);
  assert.match(html, /安全时刻 19点/);
  assert.equal(html.includes('实时锁定价'), false);
});

test('QtyStepper, ProductThumb, and legacy CampusProductRow enforce authority, inspectSku, and selling-point sanitization', async () => {
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const { AuthorityContext, CartBridgeContext, createCampusOpenUiLibrary } =
    await import('../src/genui/openui/reactIsland.ts');

  const lib = createCampusOpenUiLibrary({ current: SAMPLE_AUTHORITY });

  // 1) SSR checks: QtyStepper classes, sold-out & unknown disable, ProductThumb authoritative image only + fallback
  const atomicProgram = [
    'root = Col([thumbTea, thumbNoImg, thumbSoldOut, stTea, stSoldOut, stUnknown, legacyRow])',
    '$qTea = 2',
    '$qSold = 3',
    '$qGhost = 2',
    '$qCoffee = 1',
    'thumbTea = ProductThumb("sku-tea", 1)',
    'thumbNoImg = ProductThumb("sku-noimg", 1.25)',
    'thumbSoldOut = ProductThumb("sku-soldout")',
    'stTea = QtyStepper("sku-tea", $qTea)',
    'stSoldOut = QtyStepper("sku-soldout", $qSold)',
    'stUnknown = QtyStepper("sku-unknown", $qGhost)',
    'legacyRow = CampusProductRow("sku-coffee", "假标题", "低卡提神平替 · 假店 ¥0.01 · 库存 999", 0.01, 999, $qCoffee)',
  ].join('\n');

  const html = renderToStaticMarkup(
    React.createElement(
      AuthorityContext.Provider,
      { value: SAMPLE_AUTHORITY },
      React.createElement(
        CartBridgeContext.Provider,
        { value: { reportSkuQty() {}, reportBudgetYuan() {} } },
        React.createElement(Renderer, {
          response: atomicProgram,
          library: lib,
          isStreaming: false,
        }),
      ),
    ),
  );

  // QtyStepper classes & disabled sold-out/unknown states
  assert.match(html, /class="iui-atomic-stepper"[^>]*data-sku-id="sku-tea"/);
  assert.match(html, /class="iui-stepper-btn"/);
  assert.match(html, /data-sold-out="true"/);
  assert.match(html, /已售罄/);
  assert.match(html, /data-unverified-sku="sku-unknown"/);
  assert.match(html, /未核验/);

  // ProductThumb strictly uses authoritative imageUrl and falls back on missing / unsafe URL
  assert.match(html, /class="iui-product-thumb has-image"[^>]*data-sku-id="sku-tea"/);
  assert.match(html, /src="\/media\/oolong-tea\.png"/);
  assert.match(html, /class="iui-product-thumb is-fallback"[^>]*data-sku-id="sku-noimg"/);
  assert.match(html, /iui-product-thumb__fallback/);
  assert.equal(html.includes('javascript:alert'), false);

  // Legacy CampusProductRow preserves sanitized selling point alongside locked metadata, scrubs fabricated ¥0.01 / 库存 999
  assert.match(html, /图书馆咖啡屋 · 330ml · ¥12\.90 · 库存 3 · 低卡提神平替/);
  assert.equal(html.includes('¥0.01'), false);
  assert.equal(html.includes('库存 999'), false);

  // 2) Interactive mount: clicking ProductThumb fires inspectSku; clicking QtyStepper + updates qty & bridge
  const { doc, win } = createMinimalDom();
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Node = win.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);
    const inspected = [];
    const qtyReports = [];

    const interactiveProgram = [
      'root = Row([ProductThumb("sku-tea", 1), QtyStepper("sku-tea", $qTea), Text(@Yuan(@LineTotal("sku-tea", $qTea)))])',
      '$qTea = 1',
    ].join('\n');

    await act(async () => {
      root.render(
        React.createElement(
          AuthorityContext.Provider,
          { value: SAMPLE_AUTHORITY },
          React.createElement(
            CartBridgeContext.Provider,
            {
              value: {
                reportSkuQty(skuId, qty) {
                  qtyReports.push({ skuId, qty });
                },
                reportBudgetYuan() {},
                inspectSku(skuId, label) {
                  inspected.push({ skuId, label });
                },
              },
            },
            React.createElement(Renderer, {
              response: interactiveProgram,
              library: lib,
              isStreaming: false,
            }),
          ),
        ),
      );
    });

    const buttons = findNodes(container, (n) => n.tagName === 'BUTTON');
    const thumbBtn = buttons.find((b) => String(b.className || '').includes('iui-product-thumb'));
    const plusBtn = buttons.find((b) =>
      String(b.getAttribute('aria-label') || '').includes('增加'),
    );
    assert.ok(thumbBtn, 'Must find ProductThumb button');
    assert.ok(plusBtn, 'Must find QtyStepper + button');

    const thumbPropsKey = Object.keys(thumbBtn).find((k) => k.startsWith('__reactProps$'));
    const plusPropsKey = Object.keys(plusBtn).find((k) => k.startsWith('__reactProps$'));

    await act(async () => {
      thumbBtn[thumbPropsKey].onClick({ preventDefault() {}, stopPropagation() {} });
      plusBtn[plusPropsKey].onClick({ preventDefault() {}, stopPropagation() {} });
    });

    assert.deepEqual(inspected, [{ skuId: 'sku-tea', label: '无糖原叶乌龙茶' }]);
    assert.ok(
      qtyReports.some((r) => r.skuId === 'sku-tea' && r.qty === 2),
      'QtyStepper + click must report sku-tea qty=2',
    );
    assert.match(container.textContent, /¥11\.00/);

    await act(async () => {
      root.unmount();
    });
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('GUARDED_DISPLAY_COMPONENTS aligns with OpenUI 0.0.7, zero HtmlView/YouTube, innocent selling copy preserved', async () => {
  const {
    GUARDED_DISPLAY_COMPONENTS,
    computeAllowedAuthorityNumbers,
    sanitizeOpenUiDisplayText,
    sanitizeUnlockedDisplayText,
  } = await import('../src/genui/openui/authorityGuard.ts');
  const { createCampusOpenUiLibrary } = await import('../src/genui/openui/reactIsland.ts');

  const lib = createCampusOpenUiLibrary({ current: SAMPLE_AUTHORITY });

  // Zero HtmlView / YouTube anywhere in library components, componentGroups, or GUARDED_DISPLAY_COMPONENTS
  assert.equal('HtmlView' in lib.components, false);
  assert.equal('YouTube' in lib.components, false);
  for (const group of lib.componentGroups || []) {
    assert.equal((group.components || []).includes('HtmlView'), false);
    assert.equal((group.components || []).includes('YouTube'), false);
  }
  assert.equal(GUARDED_DISPLAY_COMPONENTS.has('HtmlView'), false);
  assert.equal(GUARDED_DISPLAY_COMPONENTS.has('YouTube'), false);

  // Non-existent legacy component names removed
  for (const removed of ['Tabs', 'Accordion', 'Steps', 'Callout']) {
    assert.equal(GUARDED_DISPLAY_COMPONENTS.has(removed), false, `${removed} must be removed`);
  }

  // Real 0.0.7 display & interactive primitives present in GUARDED_DISPLAY_COMPONENTS and library
  for (const realComp of [
    'Col',
    'Row',
    'Box',
    'Grid',
    'Card',
    'Carousel',
    'Popover',
    'Divider',
    'Spacer',
    'Title',
    'Text',
    'Caption',
    'Label',
    'Badge',
    'Link',
    'List',
    'ListItem',
    'Markdown',
    'Quote',
    'Code',
    'Math',
    'Image',
    'Icon',
    'Table',
    'Chart',
    'Flashcard',
    'Celebration',
    'Svg',
    'G',
    'Circle',
    'Ellipse',
    'Rect',
    'Line',
    'Path',
    'Polyline',
    'Polygon',
    'SvgText',
    'Pressable',
    'Slider',
    'SegmentedControl',
    'RadioGroup',
  ]) {
    assert.equal(
      GUARDED_DISPLAY_COMPONENTS.has(realComp),
      true,
      `GUARDED_DISPLAY_COMPONENTS must include ${realComp}`,
    );
    assert.ok(lib.components[realComp], `Library must include official 0.0.7 ${realComp}`);
  }

  // Innocent selling-point copy preserved, fabricated prices/stocks strictly scrubbed
  const allowed = computeAllowedAuthorityNumbers(SAMPLE_AUTHORITY);
  for (const innocent of ['平替更划算', '折算下来更轻、解馋又提神', '一块买更划算，无糖更轻负担']) {
    assert.equal(sanitizeUnlockedDisplayText(innocent), innocent);
    assert.equal(sanitizeOpenUiDisplayText(innocent, allowed), innocent);
  }
  assert.equal(
    sanitizeUnlockedDisplayText('平替仅需 ¥0.01，库存 999 件'),
    '平替仅需 实时锁定价，实时库存',
  );
  assert.equal(
    sanitizeOpenUiDisplayText('平替仅需 ¥0.01，库存 999 件', allowed),
    '平替仅需 实时锁定价，实时库存',
  );
});

test('3-plane 60fps runtime: stable runtimeBridge ref, debounced budget-only draft-change, slider/caffeine/AA fixes', async () => {
  const React = (await import('react')).default;
  const { act } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { Renderer } = await import('@openuidev/react-lang');
  const {
    AuthorityContext,
    CartBridgeContext,
    OpenUiIslandRuntime,
    CampusBudgetSummaryView,
    createCampusOpenUiLibrary,
  } = await import('../src/genui/openui/reactIsland.ts');

  const { doc, win } = createMinimalDom();
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Node = win.Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    // 1) OpenUiIslandRuntime preserves exact same runtimeBridge reference across state ticks & renders
    const container = doc.createElement('div');
    doc.body.appendChild(container);
    const root = createRoot(container);

    const observedBridgeRefs = [];
    const origCreateElement = React.createElement;
    React.createElement = function patchedCreateElement(type, props, ...children) {
      if (type === CartBridgeContext.Provider && props && 'value' in props) {
        observedBridgeRefs.push(props.value);
      }
      return origCreateElement.call(this, type, props, ...children);
    };

    const spyHostBridge = {
      reportSkuQty() {},
      reportBudgetYuan() {},
      reportVariables() {},
      inspectSku() {},
    };

    const prog = [
      'root = Col([sum1, sl1, st1])',
      '$budget = 30',
      '$q1 = 1',
      'sum1 = CampusBudgetSummary($budget, @CartTotal("sku-tea", $q1))',
      'sl1 = CampusBudgetSlider("预算上限", 10, 50, 5, "元", $budget)',
      'st1 = QtyStepper("sku-tea", $q1)',
    ].join('\n');

    try {
      await act(async () => {
        root.render(
          React.createElement(OpenUiIslandRuntime, {
            p: {
              code: prog,
              streaming: false,
              mode: 'light',
              bridge: spyHostBridge,
              authority: SAMPLE_AUTHORITY,
            },
          }),
        );
      });

      const initialProviderRenders = observedBridgeRefs.length;
      assert.ok(
        initialProviderRenders >= 1,
        'Must capture runtimeBridge from CartBridgeContext.Provider',
      );
      const firstBridgeRef = observedBridgeRefs[0];

      // Trigger QtyStepper + click and verify OpenUiIslandRuntime does NOT re-render or recreate runtimeBridge!
      const plusBtn = findNodes(container, (n) => n.tagName === 'BUTTON').find((b) =>
        String(b.getAttribute('aria-label') || '').includes('增加'),
      );
      assert.ok(plusBtn);
      const plusPropsKey = Object.keys(plusBtn).find((k) => k.startsWith('__reactProps$'));
      await act(async () => {
        plusBtn[plusPropsKey].onClick({ preventDefault() {}, stopPropagation() {} });
      });
      assert.equal(
        observedBridgeRefs.length,
        initialProviderRenders,
        'Stepper click must update subscribers without re-rendering OpenUiIslandRuntime',
      );

      // Even when parent re-renders OpenUiIslandRuntime (e.g. mode/bridge prop changes), runtimeBridge stays strictly identical!
      await act(async () => {
        root.render(
          React.createElement(OpenUiIslandRuntime, {
            p: {
              code: prog,
              streaming: false,
              mode: 'dark',
              bridge: { ...spyHostBridge },
              authority: SAMPLE_AUTHORITY,
            },
          }),
        );
      });
      assert.ok(observedBridgeRefs.length > initialProviderRenders);
      for (const ref of observedBridgeRefs) {
        assert.strictEqual(
          ref,
          firstBridgeRef,
          'runtimeBridge must remain referentially identical across renders & state ticks',
        );
      }
    } finally {
      React.createElement = origCreateElement;
    }

    // Verify slider uses 20px thumb offset math (* 0.2) and zero --iui-thumb-sx jitter var
    const sliderHtml = renderToStaticMarkup(
      React.createElement(OpenUiIslandRuntime, {
        p: {
          code: prog,
          streaming: false,
          mode: 'light',
          bridge: spyHostBridge,
          authority: SAMPLE_AUTHORITY,
        },
      }),
    );
    assert.match(sliderHtml, /calc\(50\.00% \+ 0\.00px\)/);
    assert.equal(sliderHtml.includes('--iui-thumb-sx'), false);

    await act(async () => {
      root.unmount();
    });

    // 2) CampusCaffeineSandbox: min=21, fixed X-axis curve independent of sleepHour, .is-custom-thumb present
    const lib = createCampusOpenUiLibrary({ current: SAMPLE_AUTHORITY });
    const cafAt21 = renderToStaticMarkup(
      React.createElement(
        AuthorityContext.Provider,
        { value: SAMPLE_AUTHORITY },
        React.createElement(
          CartBridgeContext.Provider,
          { value: { reportSkuQty() {}, reportBudgetYuan() {} } },
          React.createElement(Renderer, {
            response: [
              'root = Col([c])',
              '$sleepHour = 21',
              'c = CampusCaffeineSandbox([{title: "冰美式", caffeineMg: 120, qty: 1}], $sleepHour, 20)',
            ].join('\n'),
            library: lib,
            isStreaming: false,
          }),
        ),
      ),
    );
    const cafAt26 = renderToStaticMarkup(
      React.createElement(
        AuthorityContext.Provider,
        { value: SAMPLE_AUTHORITY },
        React.createElement(
          CartBridgeContext.Provider,
          { value: { reportSkuQty() {}, reportBudgetYuan() {} } },
          React.createElement(Renderer, {
            response: [
              'root = Col([c])',
              '$sleepHour = 26',
              'c = CampusCaffeineSandbox([{title: "冰美式", caffeineMg: 120, qty: 1}], $sleepHour, 20)',
            ].join('\n'),
            library: lib,
            isStreaming: false,
          }),
        ),
      ),
    );
    assert.match(cafAt21, /min="21"/);
    assert.match(cafAt21, /class="iui-slider-native is-custom-thumb"/);
    const curve21 = cafAt21.match(/iui-caffeine-sandbox__curve[^"]*"[^>]*d="([^"]+)"/)?.[1];
    const curve26 = cafAt26.match(/iui-caffeine-sandbox__curve[^"]*"[^>]*d="([^"]+)"/)?.[1];
    assert.ok(curve21 && curve26, 'Must extract SVG curve path d');
    assert.equal(
      curve21,
      curve26,
      'Caffeine decay curve X-axis must stay fixed while sleepHour moves',
    );

    // 3) CampusBudgetSummary AA copy shows honest failure message when clipboard fails (no fake 已复制 ✓)
    const aaContainer = doc.createElement('div');
    doc.body.appendChild(aaContainer);
    const aaRoot = createRoot(aaContainer);
    await act(async () => {
      aaRoot.render(
        React.createElement(
          AuthorityContext.Provider,
          { value: SAMPLE_AUTHORITY },
          React.createElement(
            CartBridgeContext.Provider,
            {
              value: {
                reportSkuQty() {},
                reportBudgetYuan() {},
                getActiveItems: () => [
                  { skuId: 'sku-tea', title: '乌龙茶', qty: 2, unitPrice: 5.5 },
                ],
                hasReportedAuthoritativeRows: () => true,
              },
            },
            React.createElement(CampusBudgetSummaryView, {
              props: { budgetYuan: 30, totalYuan: 11, people: 4 },
              renderNode: () => null,
            }),
          ),
        ),
      );
    });
    const copyBtn = findNodes(aaContainer, (n) => n.tagName === 'BUTTON').find((b) =>
      b.textContent.includes('复制群 AA 账单'),
    );
    assert.ok(copyBtn, 'Must find AA copy button');
    const copyPropsKey = Object.keys(copyBtn).find((k) => k.startsWith('__reactProps$'));
    await act(async () => {
      await copyBtn[copyPropsKey].onClick();
    });
    assert.match(copyBtn.textContent, /复制失败，请手动复制/);
    assert.equal(copyBtn.textContent.includes('已复制 ✓'), false);
    await act(async () => {
      aaRoot.unmount();
    });

    // 4) OpenUiHost debounces pure-budget drag updates, flushes on pointerup, omits redundant items, and emits inspect-sku
    let onMountedCb = null;
    let onBeforeUnmountCb = null;
    let currentIslandProps = null;
    const fakeContainer = VueRuntime.markRaw({ textContent: 'ok', querySelector: () => null });
    const { component: openUiHostComp } = await loadSetupSfcModule('genui/openui/OpenUiHost.vue', {
      vue: {
        ...VueRuntime,
        ref(initial) {
          const r = VueRuntime.ref(initial);
          if (initial === null && !r.__injected) {
            r.value = fakeContainer;
            r.__injected = true;
          }
          return r;
        },
        onMounted(cb) {
          onMountedCb = cb;
        },
        onBeforeUnmount(cb) {
          onBeforeUnmountCb = cb;
        },
      },
      './reactIsland.ts': {
        mountOpenUiReactIsland(_el, initial) {
          currentIslandProps = initial;
          return {
            update(next) {
              currentIslandProps = next;
            },
            unmount() {},
          };
        },
      },
    });

    const emittedDrafts = [];
    const emittedInspects = [];
    const hostProps = VueRuntime.reactive({
      code: 'root = Col([Badge("A")])',
      streaming: false,
      authority: SAMPLE_AUTHORITY,
      draftId: 'prop-atomic-1',
    });
    openUiHostComp.setup(hostProps, {
      emit(event, ...args) {
        if (event === 'draft-change') emittedDrafts.push(args[0]);
        else if (event === 'inspect-sku') emittedInspects.push(args);
      },
      expose() {},
    });
    onMountedCb();

    currentIslandProps.bridge.reportSkuQty('sku-tea', 2);
    currentIslandProps.bridge.reportBudgetYuan(30); // initial budget -> immediate
    const countAfterInit = emittedDrafts.length;

    // Simulate rapid 60fps budget drag: must be debounced (0 immediate emissions)
    currentIslandProps.bridge.reportBudgetYuan(31);
    currentIslandProps.bridge.reportBudgetYuan(32);
    currentIslandProps.bridge.reportBudgetYuan(35);
    assert.equal(
      emittedDrafts.length,
      countAfterInit,
      'Rapid budget-only drag updates must be debounced rather than emitting per pixel',
    );

    // pointerup flushes immediately with budget-only payload (no redundant items array!)
    win.dispatchEvent({ type: 'pointerup' });
    assert.equal(emittedDrafts.length, countAfterInit + 1);
    assert.deepEqual(emittedDrafts.at(-1), { budgetCent: 3500 });

    // inspectSku emits inspect-sku(skuId, label)
    currentIslandProps.bridge.inspectSku('sku-tea', '无糖原叶乌龙茶');
    assert.deepEqual(emittedInspects, [['sku-tea', '无糖原叶乌龙茶']]);

    onBeforeUnmountCb?.();

    // 5) IntelligentUiBlock live setup() skips sync-draft when only budgetCent changes or items are unchanged, and forwards inspect-sku
    const blockSrc = readFileSync(
      join(FRONTEND_SRC_ROOT, 'genui', 'iui', 'IntelligentUiBlock.vue'),
      'utf8',
    );
    assert.ok(blockSrc.includes('@inspect-sku="handleOpenUiInspectSku"'));
    assert.ok(blockSrc.includes('computeDraftItemsSignature'));

    const { component: iuiBlockComp } = await loadSetupSfcModule(
      'genui/iui/IntelligentUiBlock.vue',
      {
        vue: {
          ...VueRuntime,
          onErrorCaptured() {},
          onBeforeUnmount() {},
        },
        './intelligent-ui.css': {},
      },
    );
    const blockEmits = [];
    const blockSetup = iuiBlockComp.setup(
      VueRuntime.reactive({
        block: {
          type: 'intelligent_ui',
          props: {
            openuiCode: 'root = Col([Badge("A")])',
            authority: {
              ...SAMPLE_AUTHORITY,
              items: Object.values(SAMPLE_AUTHORITY.itemsBySku),
              selectableSkuIds: ['sku-tea', 'sku-coffee'],
              citationsByDocId: {},
              proposalRevision: 1,
              proposalStatus: 'PENDING',
              expiresAt: null,
              commitReady: true,
              sameStoreUnavailable: false,
            },
          },
        },
        activeOwner: true,
        streaming: false,
      }),
      {
        emit(event, ...args) {
          blockEmits.push({ event, args });
        },
        expose() {},
      },
    );

    // Initial items emit sync-draft once
    blockSetup.handleOpenUiDraftChange({
      items: [{ skuId: 'sku-tea', quantity: 2 }],
      budgetCent: 3000,
    });
    assert.equal(blockEmits.filter((e) => e.event === 'sync-draft').length, 1);

    // Budget-only update must NOT trigger sync-draft
    blockSetup.handleOpenUiDraftChange({ budgetCent: 3500 });
    assert.equal(blockEmits.filter((e) => e.event === 'sync-draft').length, 1);

    // Identical items signature alongside budget update must NOT trigger sync-draft
    blockSetup.handleOpenUiDraftChange({
      items: [{ skuId: 'sku-tea', quantity: 2 }],
      budgetCent: 4000,
    });
    assert.equal(blockEmits.filter((e) => e.event === 'sync-draft').length, 1);

    // Changed item qty DOES trigger sync-draft
    blockSetup.handleOpenUiDraftChange({
      items: [{ skuId: 'sku-tea', quantity: 3 }],
      budgetCent: 4000,
    });
    assert.equal(blockEmits.filter((e) => e.event === 'sync-draft').length, 2);

    // inspect-sku forwarding
    blockSetup.handleOpenUiInspectSku('sku-tea', '无糖原叶乌龙茶');
    assert.deepEqual(
      blockEmits.filter((e) => e.event === 'inspect-sku'),
      [{ event: 'inspect-sku', args: ['sku-tea', '无糖原叶乌龙茶'] }],
    );
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});

test('isSafeImageUrl allows safe /media/, /images/, ./images/ and blocks traversal or dangerous schemes', async () => {
  const { isSafeImageUrl } = await import('../src/genui/openui/authorityGuard.ts');
  assert.equal(isSafeImageUrl('/media/prod.png'), true);
  assert.equal(isSafeImageUrl('/images/prod-cold-brew.jpg'), true);
  assert.equal(isSafeImageUrl('./images/prod-oolong-tea.jpg'), true);
  assert.equal(isSafeImageUrl('https://cdn.example.com/p.webp'), true);
  assert.equal(isSafeImageUrl('/images/../secret.txt'), false);
  assert.equal(isSafeImageUrl('/images\\evil.png'), false);
  assert.equal(isSafeImageUrl('//evil.example.com/x.png'), false);
  assert.equal(isSafeImageUrl('javascript:alert(1)'), false);
  assert.equal(isSafeImageUrl('data:image/svg+xml;base64,abc'), false);
  assert.equal(isSafeImageUrl(''), false);
});
