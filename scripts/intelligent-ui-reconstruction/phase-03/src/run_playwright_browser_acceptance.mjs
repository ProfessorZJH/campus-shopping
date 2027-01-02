/**
 * Phase 03 Real-Browser (Playwright + Chromium) End-to-End Behavioral Acceptance Suite
 * (`run_playwright_browser_acceptance.mjs`).
 *
 * Verifies the full unmodified production chain (Sections 19 & 20):
 *   Real Phase 02 Incremental Compiler (`POST /api/compile-envelopes`)
 *   -> Actual JSON `BlockPatchEnvelope` wire payloads
 *   -> Chromium Dedicated Web Worker (`/dist/browser/runtime.worker.js`)
 *   -> Same-origin QuickJS-NG WASM (`/dist/browser/emscripten-module.wasm`, 528,551 B)
 *   -> Transactional Reactive State & Topological Derived Evaluation
 *   -> Platform-Agnostic `SafeRuntimeEvaluationOutput`
 *   -> Thin Zero-Business-Logic DOM Host (`/harness/index.html`)
 *   -> Real Playwright Browser User Inputs (clicks, range sliders, text inputs, checkboxes)
 *
 * Covers all 6 frozen core cases (`C01`, `C02`, `C03`, `C04`, `H03`, `F04`) against decoupled
 * `independentOracles.mjs` + mid-stream slider interaction across 100+ trailing patches +
 * Worker post-boot network/storage lockdown verification inside Chromium + desktop/mobile
 * layout overflow checks + before/after PNG screenshots.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runtimeReq = createRequire(
  new URL('../../../../packages/intelligent-ui-runtime/package.json', import.meta.url),
);
const { chromium } = runtimeReq('playwright');

import {
  FROZEN_PHASE00_C04_CATALOG,
  OracleC03UndoRedoModel,
  oracleC01ProportionalBudget,
  oracleC02SevenPersonSplit,
  oracleC04WeightedRanking,
  oracleH03PromoShipping,
} from './independentOracles.mjs';
import {
  HANDOVER_SAMPLES_DIR,
  PHASE03_SCRIPTS_DIR,
  resolveChromiumLaunchOptions,
  startThinBrowserHostServer,
} from './thinBrowserHostServer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RESULTS_DIR = path.join(PHASE03_SCRIPTS_DIR, 'results');
const SCREENSHOTS_DIR = path.join(RESULTS_DIR, 'screenshots');

const SAMPLE_02_C01_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_SAMPLES_DIR, '02-three-slider-linkage.json'), 'utf8'),
).rawSource;
const SAMPLE_04_C03_RAW = JSON.parse(
  fs.readFileSync(path.join(HANDOVER_SAMPLES_DIR, '04-undo-redo-editor.json'), 'utf8'),
).rawSource;

// Core Case C02: 7-Person Dormitory Category Opt-In Cost Splitter (Phase 00 Frozen Spec)
const CORE_C02_SOURCE = [
  '宿舍 **7 人**拼单分摊计算器：饮品总额由全员 7 人均摊，零食总额仅由勾选参与零食的舍友均摊（0 人参与零食时自动归零防除零）：',
  '',
  ':::js',
  'const members = ["陈同学", "林同学", "张同学", "王同学", "李同学", "赵同学", "周同学"];',
  'const drinkTotal = state(70);',
  'const snackTotal = state(60);',
  'const snackFlags = state([true, true, true, true, false, false, false]);',
  '',
  'const snackCount = derived(() => snackFlags.value.filter((x) => x).length);',
  'const perMemberShares = derived(() => {',
  '  const base = drinkTotal.value / 7;',
  '  const sc = snackFlags.value.filter((x) => x).length;',
  '  const extra = sc > 0 ? snackTotal.value / sc : 0;',
  '  return snackFlags.value.map((flag) => Number((base + (flag ? extra : 0)).toFixed(2)));',
  '});',
  '',
  'function setDrinkTotal(v) { drinkTotal.value = Math.max(0, Math.round(v)); }',
  'function setSnackTotal(v) { snackTotal.value = Math.max(0, Math.round(v)); }',
  'function toggleMemberSnack(idx) {',
  '  const next = [...snackFlags.value];',
  '  next[idx] = !next[idx];',
  '  snackFlags.value = next;',
  '}',
  ':::',
  '<Card title="宿舍 7 人分类勾选拼单分摊器">',
  '  <Stack gap="md">',
  '    <Row justify="between">',
  '      <Metric key="m-drink" label="饮品总额" value={drinkTotal.value} format="currency_cny" />',
  '      <Metric key="m-snack" label="零食总额" value={snackTotal.value} format="currency_cny" />',
  '      <Metric key="m-scnt" label="零食参与人数" value={snackCount.value} unit="人" />',
  '    </Row>',
  '    <Slider key="sl-drink" label="饮品总额调整" min={0} max={210} step={7} value={drinkTotal.value} onChange={(v) => setDrinkTotal(v)} unit="元" />',
  '    <Slider key="sl-snack" label="零食总额调整" min={0} max={180} step={5} value={snackTotal.value} onChange={(v) => setSnackTotal(v)} unit="元" />',
  '    <Divider />',
  '    <Stack gap="xs">',
  '      {members.map((name, idx) => (',
  '        <Row key={name} justify="between" align="center">',
  '          <Checkbox label={name + " 参与零食"} checked={snackFlags.value[idx]} onChange={() => toggleMemberSnack(idx)} />',
  '          <Metric label={name + " 应付"} value={perMemberShares.value[idx]} format="currency_cny" />',
  '        </Row>',
  '      ))}',
  '    </Stack>',
  '  </Stack>',
  '</Card>',
].join('\n');

// Core Case C04: Phase 00 Frozen 4-SKU Multi-Criteria Weighted Product Ranking
const CORE_C04_SOURCE = [
  '基于宿主受控只读商品快照的**价格优先 vs 蛋白质优先**多维加权动态排序工作台：',
  '',
  ':::js',
  'const initialCatalogCount = catalog.list().length;',
  'const priceWeight = state(80);',
  'const proteinWeight = state(20);',
  '',
  'const rankedRows = derived(() => {',
  '  const items = catalog.items;',
  '  const maxPrice = 22.5;',
  '  const maxProt = 48;',
  '  const wSum = Math.max(1, priceWeight.value + proteinWeight.value);',
  '  const scored = items.map((it) => {',
  '    const pYuan = it.priceCent / 100;',
  '    const pScore = ((maxPrice - pYuan) / maxPrice) * 100;',
  '    const protG = Number(it.proteinG || 0);',
  '    const protScore = (protG / maxProt) * 100;',
  '    const score = Number(((pScore * priceWeight.value + protScore * proteinWeight.value) / wSum).toFixed(1));',
  '    return {',
  '      skuId: it.skuId,',
  '      title: it.title,',
  '      priceText: "¥" + pYuan.toFixed(2),',
  '      proteinText: protG + "g",',
  '      score,',
  '      rawPrice: pYuan,',
  '    };',
  '  });',
  '  return [...scored].sort((a, b) => (b.score - a.score) || (a.rawPrice - b.rawPrice));',
  '});',
  '',
  'const topPickTitle = derived(() => (rankedRows.value.length > 0 ? rankedRows.value[0].title : "--"));',
  '',
  'function setPriceW(v) { priceWeight.value = Math.round(v); }',
  'function setProteinW(v) { proteinWeight.value = Math.round(v); }',
  ':::',
  '<Card title="宿舍补给多维加权比价排序表">',
  '  <Stack gap="md">',
  '    <Metric key="top-pick" label="当前综合首选" value={topPickTitle.value} />',
  '    <Slider key="w-price" label="低价权重" min={0} max={100} step={5} value={priceWeight.value} onChange={(v) => setPriceW(v)} />',
  '    <Slider key="w-protein" label="高蛋白权重" min={0} max={100} step={5} value={proteinWeight.value} onChange={(v) => setProteinW(v)} />',
  '    <Table',
  '      key="rank-table"',
  '      caption="实时综合评分榜单"',
  '      columns={[',
  '        { key: "title", label: "商品名称" },',
  '        { key: "priceText", label: "单价" },',
  '        { key: "proteinText", label: "蛋白质" },',
  '        { key: "score", label: "综合得分" }',
  '      ]}',
  '      rows={rankedRows.value}',
  '    />',
  '  </Stack>',
  '</Card>',
].join('\n');

// Core Case H03: Non-Linear Tiered Discount (100->10, 200->30, 300->65) vs 85% Off Cap ¥45 + Post-Discount <¥99 Shipping + Pass
const CORE_H03_SOURCE = [
  '校园数码与自习补给**非线性满减 vs 85 折封顶 45 元 + 折后实付满 99 免邮**实时测算器：',
  '',
  ':::js',
  'const qHeadphone = state(0);',
  'const qLamp = state(1);',
  'const qBag = state(1);',
  'const freeShipPass = state(false);',
  '',
  'const subtotal = derived(() => qHeadphone.value * 160 + qLamp.value * 90 + qBag.value * 25);',
  '',
  'const payA = derived(() => {',
  '  const s = subtotal.value;',
  '  const disc = s >= 300 ? 65 : (s >= 200 ? 30 : (s >= 100 ? 10 : 0));',
  '  const goods = s - disc;',
  '  const ship = s === 0 ? 0 : ((freeShipPass.value || goods >= 99) ? 0 : 6);',
  '  return Number((goods + ship).toFixed(2));',
  '});',
  '',
  'const payB = derived(() => {',
  '  const s = subtotal.value;',
  '  const disc = Math.min(Number((s * 0.15).toFixed(4)), 45);',
  '  const goods = Number((s - disc).toFixed(2));',
  '  const ship = s === 0 ? 0 : ((freeShipPass.value || goods >= 99) ? 0 : 6);',
  '  return Number((goods + ship).toFixed(2));',
  '});',
  '',
  'const bestPlan = derived(() => (payA.value < payB.value ? "A" : (payB.value < payA.value ? "B" : "TIE")));',
  '',
  'function adjHeadphone(d) { qHeadphone.value = Math.max(0, qHeadphone.value + d); }',
  'function adjLamp(d) { qLamp.value = Math.max(0, qLamp.value + d); }',
  'function adjBag(d) { qBag.value = Math.max(0, qBag.value + d); }',
  'function togglePass() { freeShipPass.value = !freeShipPass.value; }',
  'function clearCart() { batch(() => { qHeadphone.value = 0; qLamp.value = 0; qBag.value = 0; }); }',
  ':::',
  '<Card title="非线性满减与折后运费阈值对比器">',
  '  <Stack gap="md">',
  '    <Row justify="between">',
  '      <Metric key="m-sub" label="商品原价小计" value={subtotal.value} format="currency_cny" />',
  '      <Metric key="m-pa" label="方案A实付(阶梯满减)" value={payA.value} format="currency_cny" />',
  '      <Metric key="m-pb" label="方案B实付(85折封顶45)" value={payB.value} format="currency_cny" />',
  '      <Metric key="m-win" label="推荐方案" value={bestPlan.value} />',
  '    </Row>',
  '    <Row justify="between">',
  '      <Text>无线降噪耳机 (¥160) × {qHeadphone.value}</Text>',
  '      <Row gap="xs">',
  '        <Button key="hp-dec" onClick={() => adjHeadphone(-1)}>-1</Button>',
  '        <Button key="hp-inc" onClick={() => adjHeadphone(1)}>+1</Button>',
  '      </Row>',
  '    </Row>',
  '    <Row justify="between">',
  '      <Text>宿舍护眼台灯 (¥90) × {qLamp.value}</Text>',
  '      <Row gap="xs">',
  '        <Button key="lp-dec" onClick={() => adjLamp(-1)}>-1</Button>',
  '        <Button key="lp-inc" onClick={() => adjLamp(1)}>+1</Button>',
  '      </Row>',
  '    </Row>',
  '    <Row justify="between">',
  '      <Text>考试文具袋 (¥25) × {qBag.value}</Text>',
  '      <Row gap="xs">',
  '        <Button key="bg-dec" onClick={() => adjBag(-1)}>-1</Button>',
  '        <Button key="bg-inc" onClick={() => adjBag(1)}>+1</Button>',
  '      </Row>',
  '    </Row>',
  '    <Row justify="between">',
  '      <Checkbox key="cb-pass" label="持有校园免邮月卡" checked={freeShipPass.value} onChange={togglePass} />',
  '      <Button key="btn-clear" variant="secondary" onClick={clearCart}>清空商品</Button>',
  '    </Row>',
  '  </Stack>',
  '</Card>',
].join('\n');

// Core Case F04: Baseline A Zombie-UI Elimination (Exception + 150ms CPU Infinite-Loop Timeout + <15ms Rollback + Trailing Stream)
const CORE_F04_SOURCE = [
  '故障隔离与健康检查点恢复验收工作台：',
  '',
  ':::js',
  'const safeCount = state(1);',
  'function incHealthy() { safeCount.value = safeCount.value + 1; }',
  'function triggerException() { safeCount.value = 999; throw "simulated handler fault"; }',
  'function triggerCpuHang() { safeCount.value = 888; while (true) {} }',
  ':::',
  '<Card key="card-main" title="主交互区（含异常与死循环按钮）">',
  '  <Stack gap="sm">',
  '    <Metric key="m-safe" label="健康状态值" value={safeCount.value} />',
  '    <Row gap="sm">',
  '      <Button key="btn-healthy" variant="primary" onClick={incHealthy}>+1 健康计数</Button>',
  '      <Button key="btn-throw" variant="danger" onClick={triggerException}>触发运行期异常</Button>',
  '      <Button key="btn-hang" variant="danger" onClick={triggerCpuHang}>触发 150ms 死循环</Button>',
  '    </Row>',
  '  </Stack>',
  '</Card>',
  '',
  '以下为超时恢复后继续流式到达的第二张健康 UI 卡片：',
  '',
  ':::js',
  'const extraLikes = state(10);',
  'function addLike() { extraLikes.value = extraLikes.value + 5; }',
  ':::',
  '<Card key="card-trailing" title="后续流式追加健康卡片">',
  '  <Row justify="between">',
  '    <Metric key="m-extra" label="追加卡片计数" value={extraLikes.value} />',
  '    <Button key="btn-extra" onClick={addLike}>+5 追加互动</Button>',
  '  </Row>',
  '</Card>',
].join('\n');

async function setRangeInputInBrowser(locator, numericValue) {
  await locator.evaluate((el, val) => {
    el.value = String(val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, numericValue);
}

async function waitHarnessIdle(page) {
  await page.evaluate(() => window.__iuiBrowserHarness.waitForIdle());
}

async function readMetricDomText(page, key) {
  return page.locator(`[data-key="${key}"] .iui-metric-value`).textContent();
}

async function measureHorizontalOverflowPx(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return Math.max(0, doc.scrollWidth - doc.clientWidth);
  });
}

export async function runPlaywrightBrowserAcceptance() {
  fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  const startedAt = new Date().toISOString();
  const server = await startThinBrowserHostServer(0);

  let browser = null;
  try {
    browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const pageErrors = [];
    const wasmNetworkResponses = [];
    page.on('pageerror', (err) => pageErrors.push(String(err)));
    page.on('response', (resp) => {
      if (resp.url().endsWith('.wasm')) {
        wasmNetworkResponses.push({
          url: resp.url(),
          status: resp.status(),
          contentType: resp.headers()['content-type'] || '',
        });
      }
    });

    await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
    await page.waitForSelector('#iui-engine-badge[data-ready="true"]', { timeout: 15000 });

    // Verify genuine QuickJS-NG WASM loaded in Chromium Dedicated Web Worker over same-origin HTTP!
    const engineIdentity = await page.evaluate(() =>
      window.__iuiBrowserHarness.getHost().ensureReady(),
    );
    assert.equal(engineIdentity.engineFamily, 'quickjs-ng');
    assert.equal(engineIdentity.engineVersion, '0.12.1');
    assert.equal(engineIdentity.wasmLoaded, true);
    assert.equal(engineIdentity.wasmMagicVerified, true);
    assert.equal(engineIdentity.wasmByteLength, 528551);
    assert.equal(engineIdentity.wasmDeliveryMode, 'local_same_origin_url');
    assert.equal(engineIdentity.workerGlobalNetworkLocked, true);
    assert.equal(engineIdentity.workerGlobalStorageLocked, true);
    assert.equal(engineIdentity.hostRealmModelCodeExecutions, 0);
    assert.ok(
      engineIdentity.cEngineBanner.startsWith('QuickJS-ng memory usage -- 0.12.1 version'),
      `Unexpected C banner: ${engineIdentity.cEngineBanner}`,
    );
    assert.ok(
      wasmNetworkResponses.some((r) => r.status === 200 && r.url.endsWith('emscripten-module.wasm')),
      'Expected Chromium network load of local /dist/browser/emscripten-module.wasm with HTTP 200',
    );

    const caseEvidence = {};

    // =========================================================================
    // CASE 1: C01 — Three-Slider Proportional Budget Linkage with Locks
    // =========================================================================
    {
      await page.evaluate(
        (rawSource) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: 'browser_c01',
            messageId: 'msg_browser_c01',
            rawSource,
            chunkSize: 48,
          }),
        SAMPLE_02_C01_RAW,
      );
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C01-before.png') });

      const readBrowserSliders = () =>
        page.$$eval('input[type="range"]', (els) => els.map((e) => Number(e.value)));
      let oracleVals = [80, 70, 50];
      let oracleLocks = [false, false, false];
      const steps = [];

      assert.deepEqual(await readBrowserSliders(), oracleVals);

      // Step 1: Drag Slider 0 ("饮品") -> 120
      oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 0, 120);
      await setRangeInputInBrowser(page.locator('input[type="range"]').nth(0), 120);
      await waitHarnessIdle(page);
      assert.deepEqual(await readBrowserSliders(), oracleVals);
      steps.push({ step: 1, action: 'slider[0]=120', expected: [...oracleVals], actual: await readBrowserSliders() });

      // Step 2: Lock Category 1 ("零食" checkbox)
      oracleLocks = [false, true, false];
      await page.locator('input[type="checkbox"]').nth(1).click();
      await waitHarnessIdle(page);
      assert.equal(await page.locator('input[type="range"]').nth(1).isDisabled(), true);

      // Step 3: Drag Slider 0 ("饮品") -> 100 while Category 1 is locked at 47
      oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 0, 100);
      await setRangeInputInBrowser(page.locator('input[type="range"]').nth(0), 100);
      await waitHarnessIdle(page);
      assert.deepEqual(await readBrowserSliders(), oracleVals);
      steps.push({ step: 3, action: 'lock[1]=true, slider[0]=100', expected: [...oracleVals], actual: await readBrowserSliders() });

      // Step 4: Boundary over-budget input: Drag Slider 0 -> 195 (clamped to 200 - 47 = 153!)
      oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 0, 195);
      await setRangeInputInBrowser(page.locator('input[type="range"]').nth(0), 195);
      await waitHarnessIdle(page);
      assert.deepEqual(await readBrowserSliders(), oracleVals);
      steps.push({ step: 4, action: 'boundary clamp slider[0]=195 -> 153', expected: [...oracleVals], actual: await readBrowserSliders() });

      // Step 5: Unlock Category 1, drag Slider 2 -> 200 (making categories 0 & 1 both 0), then drag Slider 2 -> 100 (equal fallback [50, 50, 100])
      oracleLocks = [false, false, false];
      await page.locator('input[type="checkbox"]').nth(1).click();
      await waitHarnessIdle(page);
      oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 2, 200);
      await setRangeInputInBrowser(page.locator('input[type="range"]').nth(2), 200);
      await waitHarnessIdle(page);
      assert.deepEqual(await readBrowserSliders(), oracleVals);

      oracleVals = oracleC01ProportionalBudget(oracleVals, oracleLocks, 2, 100);
      await setRangeInputInBrowser(page.locator('input[type="range"]').nth(2), 100);
      await waitHarnessIdle(page);
      assert.deepEqual(await readBrowserSliders(), oracleVals);
      steps.push({ step: 5, action: 'zero-weight equal split slider[2]=200->100', expected: [...oracleVals], actual: await readBrowserSliders() });

      const sumText = await page.locator('.iui-metric-value').first().textContent();
      assert.equal(sumText?.trim(), '¥200.00');
      const desktopOverflowPx = await measureHorizontalOverflowPx(page);
      assert.ok(desktopOverflowPx <= 2, `C01 desktop overflow=${desktopOverflowPx}px`);
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C01-after.png') });
      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_c01'));

      caseEvidence.C01 = { passed: true, steps, finalTotalDisplay: sumText?.trim(), desktopOverflowPx };
    }

    // =========================================================================
    // CASE 2: C02 — 7-Person Dormitory Category Opt-In Cost Splitter
    // =========================================================================
    {
      await page.evaluate(
        (rawSource) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: 'browser_c02',
            messageId: 'msg_browser_c02',
            rawSource,
            chunkSize: 56,
          }),
        CORE_C02_SOURCE,
      );

      const readMemberDisplays = () =>
        page.$$eval('.iui-stack .iui-row .iui-metric-value', (els) =>
          els.slice(-7).map((e) => e.textContent?.trim().replace(/^¥/, '')),
        );

      let flags = [true, true, true, true, false, false, false];
      let drink = 70;
      let snack = 60;
      const steps = [];

      // Step 1: Initial check (4 snack participants: 25.00 vs 10.00)
      let exp = oracleC02SevenPersonSplit({ drinkTotalYuan: drink, snackTotalYuan: snack, snackOptInFlags: flags });
      assert.deepEqual(await readMemberDisplays(), exp.perMemberFormatted);
      steps.push({ step: 1, snackParticipants: exp.snackParticipants, shares: exp.perMemberFormatted });

      // Step 2: Opt-in roommate #5 (index 4 -> 5 snack participants: 22.00 vs 10.00)
      flags[4] = true;
      await page.locator('input[type="checkbox"]').nth(4).click();
      await waitHarnessIdle(page);
      exp = oracleC02SevenPersonSplit({ drinkTotalYuan: drink, snackTotalYuan: snack, snackOptInFlags: flags });
      assert.deepEqual(await readMemberDisplays(), exp.perMemberFormatted);
      steps.push({ step: 2, snackParticipants: exp.snackParticipants, shares: exp.perMemberFormatted });

      // Step 3: Adjust drinkTotal -> 105 (15.00 base + 12.00 snack = 27.00 vs 15.00)
      drink = 105;
      await setRangeInputInBrowser(page.locator('[data-key="sl-drink"] input[type="range"]'), 105);
      await waitHarnessIdle(page);
      exp = oracleC02SevenPersonSplit({ drinkTotalYuan: drink, snackTotalYuan: snack, snackOptInFlags: flags });
      assert.deepEqual(await readMemberDisplays(), exp.perMemberFormatted);
      steps.push({ step: 3, drinkTotal: 105, shares: exp.perMemberFormatted });

      // Step 4: Adjust snackTotal -> 90 (15.00 + 18.00 = 33.00 vs 15.00)
      snack = 90;
      await setRangeInputInBrowser(page.locator('[data-key="sl-snack"] input[type="range"]'), 90);
      await waitHarnessIdle(page);
      exp = oracleC02SevenPersonSplit({ drinkTotalYuan: drink, snackTotalYuan: snack, snackOptInFlags: flags });
      assert.deepEqual(await readMemberDisplays(), exp.perMemberFormatted);
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C02-after.png'), fullPage: true });

      // Step 5: Zero snack participants edge case (uncheck indices 0..4 -> all 7 pay ¥15.00, no NaN!)
      for (let idx = 0; idx < 5; idx += 1) {
        flags[idx] = false;
        await page.locator('input[type="checkbox"]').nth(idx).click();
        await waitHarnessIdle(page);
      }
      exp = oracleC02SevenPersonSplit({ drinkTotalYuan: drink, snackTotalYuan: snack, snackOptInFlags: flags });
      assert.deepEqual(await readMemberDisplays(), exp.perMemberFormatted);
      steps.push({ step: 5, zeroSnackParticipantsShares: exp.perMemberFormatted });

      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_c02'));
      caseEvidence.C02 = { passed: true, steps };
    }

    // =========================================================================
    // CASE 3: C03 — Immutable Undo / Redo Shopping Plan Stack
    // =========================================================================
    {
      await page.evaluate(
        (rawSource) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: 'browser_c03',
            messageId: 'msg_browser_c03',
            rawSource,
            chunkSize: 52,
          }),
        SAMPLE_04_C03_RAW,
      );
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C03-before.png') });

      const oracle = new OracleC03UndoRedoModel([
        { id: 'i1', name: '农夫山泉 550ml', price: 2, qty: 6 },
        { id: 'i2', name: '东方树叶乌龙茶 500ml', price: 5.5, qty: 2 },
      ]);
      const readTotalText = async () =>
        (await page.locator('.iui-metric-value').first().textContent())?.trim();
      const undoBtn = page.getByRole('button', { name: '撤销', exact: true });
      const redoBtn = page.getByRole('button', { name: '重做', exact: true });
      const steps = [];

      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      assert.equal(await undoBtn.isDisabled(), true);
      assert.equal(await redoBtn.isDisabled(), true);

      // Step 1: Add item "每日坚果" @ 12.5
      oracle.addItem('每日坚果', '12.5');
      await page.getByLabel('新增商品名称').fill('每日坚果');
      await waitHarnessIdle(page);
      await page.getByLabel('单价(元)').fill('12.5');
      await waitHarnessIdle(page);
      await page.getByRole('button', { name: '添加', exact: true }).click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      assert.equal(await undoBtn.isDisabled(), false);
      steps.push({ step: 1, action: 'addItem(每日坚果, 12.5)', total: await readTotalText() });

      // Step 2: Click "+" on first item (i1 qty 6 -> 7)
      oracle.adjustQty('i1', 1);
      await page.getByRole('button', { name: '+', exact: true }).first().click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      steps.push({ step: 2, action: 'adjustQty(i1, +1)', total: await readTotalText() });

      // Step 3: Click "删除" on second item (i2)
      oracle.removeItem('i2');
      await page.getByRole('button', { name: '删除', exact: true }).nth(1).click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      steps.push({ step: 3, action: 'removeItem(i2)', total: await readTotalText() });

      // Step 4: Undo #1 -> restores i2!
      oracle.undo();
      await undoBtn.click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      assert.equal(await redoBtn.isDisabled(), false);
      steps.push({ step: 4, action: 'undo #1', total: await readTotalText() });

      // Step 5: Undo #2 -> restores i1 qty back to 6!
      oracle.undo();
      await undoBtn.click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      steps.push({ step: 5, action: 'undo #2', total: await readTotalText() });

      // Step 6: Redo #1 -> i1 qty 7 again!
      oracle.redo();
      await redoBtn.click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      steps.push({ step: 6, action: 'redo #1', total: await readTotalText() });

      // Step 7: Undo, then make a NEW edit ("+" on second row i2) -> MUST clear redo branch!
      oracle.undo();
      await undoBtn.click();
      await waitHarnessIdle(page);
      assert.equal(await redoBtn.isDisabled(), false);

      oracle.adjustQty('i2', 1);
      await page.getByRole('button', { name: '+', exact: true }).nth(1).click();
      await waitHarnessIdle(page);
      assert.equal(await readTotalText(), `¥${oracle.snapshot().totalAmount.toFixed(2)}`);
      assert.equal(await redoBtn.isDisabled(), true, 'New edit after undo MUST clear redo branch!');
      steps.push({ step: 7, action: 'undo + new edit clears redo branch', total: await readTotalText(), redoDisabled: true });

      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C03-after.png') });
      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_c03'));
      caseEvidence.C03 = { passed: true, steps };
    }

    // =========================================================================
    // CASE 4: C04 — Multi-Criteria Weighted Product Ranking on Read-Only Catalog
    // =========================================================================
    {
      await page.evaluate(
        ({ rawSource, catalogItems }) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: 'browser_c04',
            messageId: 'msg_browser_c04',
            rawSource,
            catalogItems,
            chunkSize: 64,
          }),
        { rawSource: CORE_C04_SOURCE, catalogItems: FROZEN_PHASE00_C04_CATALOG },
      );

      const readTableRows = () =>
        page.$$eval('.iui-table tbody tr', (trs) =>
          trs.map((tr) => {
            const tds = Array.from(tr.querySelectorAll('td')).map((td) => td.textContent?.trim() ?? '');
            return { title: tds[0], score: Number(tds[3]) };
          }),
        );

      const steps = [];

      // Step 1: Initial (priceWeight=80, proteinWeight=20)
      let exp = oracleC04WeightedRanking(80, 20);
      let rows = await readTableRows();
      assert.deepEqual(
        rows,
        exp.map((r) => ({ title: r.title, score: r.score })),
      );
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C04-price-first.png') });
      steps.push({ step: 1, weights: [80, 20], topSku: rows[0].title, order: rows.map((r) => r.title) });

      // Step 2: Protein-priority (priceWeight=10, proteinWeight=90) -> Pure milk (48g) #1, Beef jerky (42g) #2!
      await setRangeInputInBrowser(page.locator('[data-key="w-price"] input[type="range"]'), 10);
      await waitHarnessIdle(page);
      await setRangeInputInBrowser(page.locator('[data-key="w-protein"] input[type="range"]'), 90);
      await waitHarnessIdle(page);
      exp = oracleC04WeightedRanking(10, 90);
      rows = await readTableRows();
      assert.deepEqual(
        rows,
        exp.map((r) => ({ title: r.title, score: r.score })),
      );
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'C04-protein-first.png') });
      steps.push({ step: 2, weights: [10, 90], topSku: rows[0].title, order: rows.map((r) => r.title) });

      // Step 3: Balanced (50, 50)
      await setRangeInputInBrowser(page.locator('[data-key="w-price"] input[type="range"]'), 50);
      await waitHarnessIdle(page);
      await setRangeInputInBrowser(page.locator('[data-key="w-protein"] input[type="range"]'), 50);
      await waitHarnessIdle(page);
      exp = oracleC04WeightedRanking(50, 50);
      rows = await readTableRows();
      assert.deepEqual(
        rows,
        exp.map((r) => ({ title: r.title, score: r.score })),
      );
      steps.push({ step: 3, weights: [50, 50], topSku: rows[0].title, order: rows.map((r) => r.title) });

      // Step 4: Both weights 0 boundary
      await setRangeInputInBrowser(page.locator('[data-key="w-price"] input[type="range"]'), 0);
      await waitHarnessIdle(page);
      await setRangeInputInBrowser(page.locator('[data-key="w-protein"] input[type="range"]'), 0);
      await waitHarnessIdle(page);
      exp = oracleC04WeightedRanking(0, 0);
      rows = await readTableRows();
      assert.deepEqual(
        rows,
        exp.map((r) => ({ title: r.title, score: r.score })),
      );
      steps.push({ step: 4, weights: [0, 0], topSku: rows[0].title });

      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_c04'));
      caseEvidence.C04 = { passed: true, steps };
    }

    // =========================================================================
    // CASE 5: H03 — Non-Linear Promo + Cap ¥45 + Post-Discount <¥99 Shipping Cliff
    // =========================================================================
    {
      await page.evaluate(
        (rawSource) =>
          window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
            sessionId: 'browser_h03',
            messageId: 'msg_browser_h03',
            rawSource,
            chunkSize: 64,
          }),
        CORE_H03_SOURCE,
      );
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'H03-before.png') });

      // Anti-cheat check: future totals (¥174.25, ¥235.00, ¥82.50) must NOT be statically pre-dumped in initial DOM!
      const initialBodyText = (await page.locator('#iui-stage').textContent()) ?? '';
      assert.equal(initialBodyText.includes('174.25'), false, 'Static pre-dump anti-cheat failed');
      assert.equal(initialBodyText.includes('235.00'), false, 'Static pre-dump anti-cheat failed');

      const verifyH03Step = async (qH, qL, qB, pass, stepNo, label) => {
        const exp = oracleH03PromoShipping(qH, qL, qB, pass);
        const subTxt = (await readMetricDomText(page, 'm-sub'))?.trim();
        const paTxt = (await readMetricDomText(page, 'm-pa'))?.trim();
        const pbTxt = (await readMetricDomText(page, 'm-pb'))?.trim();
        const winTxt = (await readMetricDomText(page, 'm-win'))?.trim();
        assert.equal(subTxt, `¥${exp.subtotal.toFixed(2)}`, `H03 step ${stepNo} subtotal`);
        assert.equal(paTxt, `¥${exp.payAStr}`, `H03 step ${stepNo} payA`);
        assert.equal(pbTxt, `¥${exp.payBStr}`, `H03 step ${stepNo} payB`);
        assert.equal(winTxt, exp.winner, `H03 step ${stepNo} winner`);
        return { step: stepNo, label, subtotal: subTxt, payA: paTxt, payB: pbTxt, winner: winTxt };
      };

      const steps = [];
      // Step 1: Initial (0, 1, 1, false) -> S=115: A=105.00, B=97.75+6=103.75 (B wins despite shipping cliff!)
      steps.push(await verifyH03Step(0, 1, 1, false, 1, 'initial S=115 post-discount shipping cliff'));

      // Step 2: Add 1 lamp -> (0, 2, 1, false) -> S=205: A=175.00, B=174.25 (B)
      await page.locator('[data-key="lp-inc"]').click();
      await waitHarnessIdle(page);
      steps.push(await verifyH03Step(0, 2, 1, false, 2, 'S=205 tier 200 vs 85%'));

      // Step 3: Set (1, 1, 2, false) -> S=300: A=235.00, B=255.00 (¥45 cap! A overtakes B!)
      await page.locator('[data-key="hp-inc"]').click();
      await waitHarnessIdle(page);
      await page.locator('[data-key="lp-dec"]').click();
      await waitHarnessIdle(page);
      await page.locator('[data-key="bg-inc"]').click();
      await waitHarnessIdle(page);
      steps.push(await verifyH03Step(1, 1, 2, false, 3, 'S=300 tier 65 overtakes capped 45'));
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'H03-after.png') });

      // Step 4: Clear cart -> (0, 0, 0, false) -> S=0: both ¥0.00 (no shipping on empty cart!)
      await page.locator('[data-key="btn-clear"]').click();
      await waitHarnessIdle(page);
      steps.push(await verifyH03Step(0, 0, 0, false, 4, 'S=0 empty cart zero shipping'));

      // Step 5: Add 1 lamp (0, 1, 0, false) -> S=90 (<99 => +6 shipping: A=96.00, B=82.50)
      await page.locator('[data-key="lp-inc"]').click();
      await waitHarnessIdle(page);
      steps.push(await verifyH03Step(0, 1, 0, false, 5, 'S=90 without pass (+6 shipping)'));

      // Step 6: Toggle free-shipping pass ON -> (0, 1, 0, true) -> A=90.00, B=76.50
      await page.locator('[data-key="cb-pass"] input[type="checkbox"]').click();
      await waitHarnessIdle(page);
      steps.push(await verifyH03Step(0, 1, 0, true, 6, 'S=90 with campus free-shipping pass'));

      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_h03'));
      caseEvidence.H03 = { passed: true, steps };
    }

    // =========================================================================
    // CASE 6: F04 — Timeout / Exception Recovery (<15ms Rollback) + Trailing Stream
    // =========================================================================
    {
      // Compile all envelopes first, pause right after Block 1 (`card-main`) becomes interactive!
      const streamInfo = await page.evaluate(async (rawSource) => {
        const resp = await fetch('/api/compile-envelopes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'browser_f04',
            messageId: 'msg_browser_f04',
            conversationId: 'conv_browser_f04',
            rawSource,
            chunkSize: 44,
          }),
        });
        const { envelopes } = await resp.json();
        // Find index where Block 1 Card buttons are ready, BEFORE Block 2 finishes
        const block2StartIdx = envelopes.findIndex((env) =>
          (env.programDelta?.commitFragments || []).some((f) => f.blockId === 'block:ui-2'),
        );
        const pauseIdx = block2StartIdx > 1 ? block2StartIdx - 1 : Math.floor(envelopes.length / 2);
        return window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
          sessionId: 'browser_f04',
          messageId: 'msg_browser_f04',
          conversationId: 'conv_browser_f04',
          rawSource,
          chunkSize: 44,
          pauseAfterEnvelopeIndex: pauseIdx,
        });
      }, CORE_F04_SOURCE);

      assert.ok(streamInfo.remainingEnvelopes.length > 0, 'Expected trailing Block 2 envelopes');
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '1');

      // Step 1: Healthy button click -> 1 -> 2
      await page.locator('[data-key="btn-healthy"]').click();
      await waitHarnessIdle(page);
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '2');

      // Step 2: Runtime exception button -> dirty 999 rolled back in <15ms -> stays 2!
      await page.locator('[data-key="btn-throw"]').click();
      await waitHarnessIdle(page);
      const throwReceipt = await page.evaluate(() => window.__iuiBrowserHarness.getLastReceipt());
      assert.equal(throwReceipt.status, 'ROLLED_BACK');
      assert.equal(throwReceipt.diagnostics[0]?.errorCode, 'IUI-RT-EXEC-004');
      assert.ok(
        throwReceipt.rollbackRecoveryMs !== null && throwReceipt.rollbackRecoveryMs < 15,
        `Expected throw rollback < 15ms, got ${throwReceipt.rollbackRecoveryMs}ms`,
      );
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '2');

      // Step 3: 150ms Infinite-loop button -> CPU interrupt + rollback <15ms -> stays 2!
      await page.locator('[data-key="btn-hang"]').click();
      await waitHarnessIdle(page);
      const hangReceipt = await page.evaluate(() => window.__iuiBrowserHarness.getLastReceipt());
      assert.equal(hangReceipt.status, 'ROLLED_BACK');
      assert.equal(hangReceipt.diagnostics[0]?.errorCode, 'IUI-RT-CPU-008');
      assert.ok(
        hangReceipt.rollbackRecoveryMs !== null && hangReceipt.rollbackRecoveryMs < 15,
        `Expected CPU timeout rollback < 15ms, got ${hangReceipt.rollbackRecoveryMs}ms`,
      );
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '2');

      // Step 4: Healthy button IMMEDIATELY works after CPU timeout (2 -> 3, ZERO zombie UI!)
      await page.locator('[data-key="btn-healthy"]').click();
      await waitHarnessIdle(page);
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '3');

      // Step 5: Stream remaining trailing envelopes (Block 2 arrives!) -> Block 1 stays 3 AND Block 2 works!
      await page.evaluate(
        (rem) => window.__iuiBrowserHarness.applyRemainingEnvelopes('browser_f04', rem),
        streamInfo.remainingEnvelopes,
      );
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '3');
      assert.equal((await readMetricDomText(page, 'm-extra'))?.trim(), '10');
      await page.locator('[data-key="btn-extra"]').click();
      await waitHarnessIdle(page);
      assert.equal((await readMetricDomText(page, 'm-extra'))?.trim(), '15');
      assert.equal((await readMetricDomText(page, 'm-safe'))?.trim(), '3');

      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'F04-recovered.png') });
      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_f04'));

      caseEvidence.F04 = {
        passed: true,
        exceptionRollbackRecoveryMs: throwReceipt.rollbackRecoveryMs,
        cpuTimeoutExecutionElapsedMs: hangReceipt.executionElapsedMs,
        cpuTimeoutRollbackRecoveryMs: hangReceipt.rollbackRecoveryMs,
        cpuTimeoutUserPerceivedTotalMs: hangReceipt.userPerceivedTotalMs,
        postTimeoutHealthyValue: 3,
        trailingPatchBlockInteractiveValue: 15,
      };
    }

    // =========================================================================
    // CASE 7: Mid-Stream Slider Edit (0 -> 7) + >100 Trailing Incremental Patches in Browser
    // =========================================================================
    {
      const trailingParagraphs = Array.from(
        { length: 65 },
        (_, idx) => `流式增量段落 #${idx + 1}：校园便利仓实时配送覆盖南区与北区宿舍楼。`,
      ).join('\n\n');
      const midStreamSrc = [
        ':::js',
        'const count = state(0);',
        'function setCount(v) { count.value = Math.round(v); }',
        ':::',
        '<Card title="流式状态不丢失验证"><Metric key="m-cnt" label="当前数量" value={count.value} /><Slider key="sl-cnt" label="调整数量" min={0} max={20} step={1} value={count.value} onChange={(v) => setCount(v)} /></Card>',
        '',
        trailingParagraphs,
      ].join('\n');

      const paused = await page.evaluate(async (rawSource) => {
        const resp = await fetch('/api/compile-envelopes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'browser_100p',
            messageId: 'msg_browser_100p',
            conversationId: 'conv_100p',
            rawSource,
            chunkSize: 18,
          }),
        });
        const { envelopes } = await resp.json();
        // Find earliest envelope index where Slider + Card are committed & interactive
        let interactiveIdx = 0;
        for (let i = 0; i < envelopes.length; i += 1) {
          const hasCommittedSlider = (envelopes[i].programDelta?.componentInstructions || []).some(
            (inst) => inst.componentType === 'Slider' && inst.completionStatus === 'COMMITTED',
          );
          if (hasCommittedSlider) {
            interactiveIdx = Math.min(envelopes.length - 1, i + 1);
            break;
          }
        }
        return window.__iuiBrowserHarness.compileAndStreamFromPhase02Server({
          sessionId: 'browser_100p',
          messageId: 'msg_browser_100p',
          conversationId: 'conv_100p',
          rawSource,
          chunkSize: 18,
          pauseAfterEnvelopeIndex: interactiveIdx,
        });
      }, midStreamSrc);

      assert.ok(
        paused.remainingEnvelopes.length >= 100,
        `Expected >= 100 trailing envelopes, got ${paused.remainingEnvelopes.length}`,
      );

      // User sets count from 0 -> 7 mid-stream in real Chromium!
      await setRangeInputInBrowser(page.locator('[data-key="sl-cnt"] input[type="range"]'), 7);
      await waitHarnessIdle(page);
      assert.equal((await readMetricDomText(page, 'm-cnt'))?.trim(), '7');

      // Apply 100+ trailing incremental patches to EOF_NORMAL!
      const finalOut = await page.evaluate(
        (rem) => window.__iuiBrowserHarness.applyRemainingEnvelopes('browser_100p', rem),
        paused.remainingEnvelopes,
      );
      assert.equal((await readMetricDomText(page, 'm-cnt'))?.trim(), '7');
      assert.equal(finalOut.committedStateSnapshot['state::block:ui-1::count'], 7);
      assert.equal(finalOut.timing.stateInitializerCallsBySlot['state::block:ui-1::count'], 1);

      // Responsive Mobile Viewport Check (390x844)
      await page.setViewportSize({ width: 390, height: 844 });
      const mobileOverflowPx = await measureHorizontalOverflowPx(page);
      assert.ok(mobileOverflowPx <= 2, `Mobile 390px horizontal overflow=${mobileOverflowPx}px`);

      await page.evaluate(() => window.__iuiBrowserHarness.disposeSession('browser_100p'));
      const postObs = await page.evaluate(() => window.__iuiBrowserHarness.getObservability());
      assert.equal(postObs.totalLiveVmCount, 0);
      assert.equal(postObs.totalLiveContextCount, 0);
      assert.equal(postObs.totalLiveHandleCount, 0);

      caseEvidence.MID_STREAM_100_PATCHES = {
        passed: true,
        trailingPatchesAppliedAfterUserEdit: paused.remainingEnvelopes.length,
        preservedValue: 7,
        stateInitializerCallCount: 1,
        mobile390OverflowPx: mobileOverflowPx,
        postSuiteLiveHandleCount: postObs.totalLiveHandleCount,
      };
    }

    assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);

    const report = {
      suite: 'phase-03-playwright-chromium-browser-acceptance',
      generatedAt: startedAt,
      completedAt: new Date().toISOString(),
      browserVersion: `Chromium ${browser.version()}`,
      engineIdentity,
      wasmNetworkResponses,
      pageErrorCount: pageErrors.length,
      allCoreCasesPassed: true,
      cases: caseEvidence,
      screenshots: fs.readdirSync(SCREENSHOTS_DIR).sort(),
    };

    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RESULTS_DIR, 'browser-behavior-report.json'),
      JSON.stringify(report, null, 2),
      'utf8',
    );
    return report;
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = await runPlaywrightBrowserAcceptance();
  console.log(
    `[phase-03 browser acceptance] ALL CORE CASES PASSED in ${report.browserVersion} (WASM=${report.engineIdentity.wasmByteLength}B, screenshots=${report.screenshots.length})`,
  );
}
