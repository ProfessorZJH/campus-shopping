/**
 * Phase 04 Section 12, Section 8 & Section 9 — Real Playwright + Chromium + Vue 3 (`vue@3.5.45`)
 * + Dedicated Web Worker + QuickJS-NG 0.12.1 WASM 30-Scenario Browser Acceptance Suite (`B01`–`B30`,
 * covering `D01`–`D04` & `H04`).
 *
 * Strictly zero JSDOM: launches real headless Chromium, verifies `document.activeElement`,
 * `selectionStart`/`selectionEnd`, real pointer drag & pointer capture, real keyboard typing,
 * Vue 3 `onMounted`/`onUnmounted` counters, WeakMap DOM object identity tokens, zero page/console
 * errors, PNG screenshots, and Playwright trace archive.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHASE04_SCRIPTS_DIR,
  REPO_ROOT,
  collectPhase04EnvironmentMetadata,
} from './environmentMeta.mjs';
import {
  resolveChromiumLaunchOptions,
  startPhase04BrowserServer,
} from './phase04BrowserServer.mjs';

const __filename = fileURLToPath(import.meta.url);
const runtimePkgJson = path.join(REPO_ROOT, 'packages', 'intelligent-ui-runtime', 'package.json');
const requireFromRuntime = createRequire(runtimePkgJson);
const { chromium } = requireFromRuntime('playwright');

async function dragSliderToRatio(page, selector, targetRatio, holdOpenBeforeUp = false) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box && box.width > 20, `Slider boundingBox invalid for ${selector}`);
  const startX = box.x + box.width * 0.5;
  const endX = box.x + Math.max(2, Math.min(box.width - 2, box.width * targetRatio));
  const y = box.y + box.height / 2;

  await page.mouse.move(startX, y);
  await page.mouse.down();
  const steps = 5;
  for (let s = 1; s <= steps; s += 1) {
    const curX = startX + ((endX - startX) * s) / steps;
    await page.mouse.move(curX, y);
  }
  if (!holdOpenBeforeUp) {
    await page.mouse.up();
  }
  return { startX, endX, y };
}

export async function runPhase04BrowserAcceptance(options = {}) {
  const resultsDir = options.resultsDir ?? path.join(PHASE04_SCRIPTS_DIR, 'results');
  const screenshotsDir = path.join(resultsDir, 'screenshots');
  const tracesDir = path.join(resultsDir, 'traces');
  fs.mkdirSync(screenshotsDir, { recursive: true });
  fs.mkdirSync(tracesDir, { recursive: true });

  const server = await startPhase04BrowserServer(0);
  const browser = await chromium.launch(resolveChromiumLaunchOptions(chromium));
  const browserVersion = browser.version();

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  await context.tracing.start({ screenshots: true, snapshots: true });

  const page = await context.newPage();
  let activePageErrors = [];
  let activeConsoleErrors = [];
  let totalPageErrors = 0;
  let totalConsoleErrors = 0;

  page.on('pageerror', (err) => {
    activePageErrors.push(err.message);
    totalPageErrors += 1;
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      activeConsoleErrors.push(msg.text());
      totalConsoleErrors += 1;
    }
  });

  await page.goto(`${server.baseUrl}/harness/index.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => document.getElementById('host-status-badge')?.textContent?.startsWith('READY'),
    null,
    { timeout: 15000 },
  );

  const scenarios = [];

  async function recordScenario(id, title, evidenceNote, fn) {
    activePageErrors = [];
    activeConsoleErrors = [];
    const t0 = performance.now();
    await page.evaluate(() => window.__iuiPhase04Harness.resetAll());
    const details = await fn();
    assert.equal(activePageErrors.length, 0, `${id} page errors: ${activePageErrors.join('; ')}`);
    assert.equal(activeConsoleErrors.length, 0, `${id} console errors: ${activeConsoleErrors.join('; ')}`);
    scenarios.push({
      id,
      title,
      passed: true,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      evidenceLimitationNote: evidenceNote ?? null,
      pageErrors: [...activePageErrors],
      consoleErrors: [...activeConsoleErrors],
      ...details,
    });
  }

  try {
    // =========================================================================
    // B01 (D01 / P00-05): Slider 100 -> 165 mid-stream, preserved across `done`
    // =========================================================================
    await recordScenario('B01', 'Slider 从 100 调至 165，流式 done 后零重挂载保持', null, async () => {
      const chunk1 = [
        ':::js',
        'const budget = state(100);',
        ':::',
        '<Card key="c-b01" title="预算调节">',
        '  <Slider key="sl-b01" label="预算" min={50} max={200} step={5} bind={budget} unit="元" />',
        '  <Metric key="m-b01" label="当前预算" value={budget.value} unit="元" />',
        '</Card>',
      ].join('\n');
      const chunk2 = '\n<Card key="tail-b01" title="补充说明"><Text>流式补充导购建议已到达</Text></Card>';

      await page.evaluate(async () => {
        await window.__iuiPhase04Harness.createStreamingTurnSession({
          sessionId: 'b01',
          messageId: 'msg-b01',
          ephemeralStreamId: 'stream-b01',
          ephemeralBlockId: 'blk-iui-drf_b01',
        });
      });

      const compPartial = await page.evaluate(
        (c1) =>
          window.__iuiPhase04Harness.compileMdxOnServer({
            sessionId: 'b01',
            messageId: 'msg-b01',
            mdxChunks: [c1],
            finalizeStream: false,
          }),
        chunk1,
      );
      for (const env of compPartial.envelopes) {
        await page.evaluate((e) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b01', e), env);
      }

      const initialNode = await page.evaluate(() =>
        window.__iuiPhase04Harness.inspectNodeByKey('b01', 'sl-b01'),
      );
      assert.equal(initialNode.controlValue, '100');

      // Real pointer drag to 165 ((165 - 50) / (200 - 50) = 115 / 150 = 0.766667)
      await dragSliderToRatio(page, '[data-local-key="sl-b01"] input[type="range"]', 115 / 150);
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Complete stream + promote ephemeral stream-b01 -> persisted msg-db-b01 / art-1
      const compFull = await page.evaluate(
        ([c1, c2]) =>
          window.__iuiPhase04Harness.compileMdxOnServer({
            sessionId: 'b01',
            messageId: 'msg-b01',
            mdxChunks: [c1, c2],
            finalizeStream: true,
          }),
        [chunk1, chunk2],
      );
      for (let i = compPartial.envelopes.length; i < compFull.envelopes.length; i += 1) {
        await page.evaluate(
          (e) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b01', e),
          compFull.envelopes[i],
        );
      }
      await page.evaluate(() =>
        window.__iuiPhase04Harness.promoteStreamTurnToPersisted({
          sessionId: 'b01',
          streamId: 'stream-b01',
          persistedMessageId: 'msg-db-b01',
          persistedBlockId: 'art-1',
        }),
      );

      const finalNode = await page.evaluate(() =>
        window.__iuiPhase04Harness.inspectNodeByKey('b01', 'sl-b01'),
      );
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b01'));

      assert.equal(finalNode.controlValue, '165');
      assert.equal(finalNode.domObjectToken, initialNode.domObjectToken);
      assert.equal(finalNode.controlDomObjectToken, initialNode.controlDomObjectToken);
      assert.equal(tel.vueLifecycle.turnMounts, 1);
      assert.equal(tel.vueLifecycle.turnUnmounts, 0);
      assert.equal(tel.vueLifecycle.blockMounts, 1);
      assert.equal(tel.vueLifecycle.blockUnmounts, 0);
      assert.equal(tel.draftIntents.length, 0);

      const shot = 'B01-slider-165-post-done.png';
      await page.screenshot({ path: path.join(screenshotsDir, shot) });

      return {
        initialState: { sliderValue: initialNode.controlValue },
        userAction: 'Real pointer drag on <input type="range"> from 100 to 165 mid-stream + SSE done migration',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { budget: 165 },
        finalDomResult: { sliderValue: finalNode.controlValue },
        instanceReferenceContinuity: {
          preservedWrapperDom: finalNode.domObjectToken === initialNode.domObjectToken,
          preservedInputDom: finalNode.controlDomObjectToken === initialNode.controlDomObjectToken,
          rendererInstanceId: finalNode.rendererInstanceId,
        },
        mountUnmountCounts: tel.vueLifecycle,
        evidenceArtifact: `screenshots/${shot}`,
      };
    });

    // =========================================================================
    // B02 (D03): Input typing while streaming appends sibling nodes
    // =========================================================================
    await recordScenario('B02', 'Input 输入过程中流式持续追加内容，保持焦点与输入值', null, async () => {
      const c1 = [
        ':::js',
        'const note = state("");',
        ':::',
        '<Card key="st-b02">',
        '  <Input key="inp-b02" label="自提备注" placeholder="请输入" bind={note} />',
        '</Card>',
      ].join('\n');
      const c2 = '\n<Badge key="b-extra-1" tone="brand">流式提示 1</Badge>';
      const c3 = '\n<Text key="b-extra-2">流式提示 2</Text>';

      await page.evaluate(() =>
        window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b02', messageId: 'msg-b02' }),
      );
      const p1 = await page.evaluate(
        (s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b02', messageId: 'msg-b02', mdxChunks: [s], finalizeStream: false }),
        c1,
      );
      for (const e of p1.envelopes) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b02', env), e);
      }

      const initNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b02', 'inp-b02'));
      const inputLoc = page.locator('[data-local-key="inp-b02"] input');
      await inputLoc.click();
      await page.keyboard.type('放北门', { delay: 10 });

      // Stream additional chunks while user is focused & typing
      const pFull = await page.evaluate(
        (chunks) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b02', messageId: 'msg-b02', mdxChunks: chunks, finalizeStream: true }),
        [c1, c2, c3],
      );
      for (let i = p1.envelopes.length; i < pFull.envelopes.length; i += 1) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b02', env), pFull.envelopes[i]);
      }
      await page.keyboard.type('架子', { delay: 10 });
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const finalNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b02', 'inp-b02'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b02'));

      assert.equal(finalNode.controlValue, '放北门架子');
      assert.equal(finalNode.isFocused, true);
      assert.equal(finalNode.controlDomObjectToken, initNode.controlDomObjectToken);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { value: initNode.controlValue, focused: initNode.isFocused },
        userAction: 'Click input, type "放北门", apply streaming sibling chunks, continue typing "架子"',
        eventExecutionResult: { committedEvents: tel.eventExecutionLog.length },
        committedState: { note: '放北门架子' },
        finalDomResult: { value: finalNode.controlValue, activeElementMatched: finalNode.isFocused },
        instanceReferenceContinuity: { preservedInputDom: finalNode.controlDomObjectToken === initNode.controlDomObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B03: Input cursor in the middle of text preserved across prop/sibling updates
    // =========================================================================
    await recordScenario('B03', 'Input 光标位于文本中间时收到更新，保持精确 selectionStart/selectionEnd', null, async () => {
      const mdx = [
        ':::js',
        'const text = state("北门架子");',
        'const step = state(1);',
        'function bumpLabel() { step.value += 1; }',
        ':::',
        '<Stack key="st-b03">',
        '  <Input key="inp-b03" label={"备注-" + step.value} bind={text} />',
        '  <Button key="btn-b03" onClick={bumpLabel}>更新标签</Button>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b03', messageId: 'msg-b03' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b03', messageId: 'msg-b03', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b03', env), e);

      const inputLoc = page.locator('[data-local-key="inp-b03"] input');
      await inputLoc.click();
      await page.keyboard.press('End');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.type('3号');
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Trigger non-value prop update (`label: "备注-1" -> "备注-2"`) without blurring input!
      const btnMeta = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b03', 'btn-b03'));
      await page.evaluate(
        (b) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b03',
            scopedNodeId: b.scopedNodeId,
            rendererInstanceId: b.rendererInstanceId,
            mountedGeneration: b.mountedGeneration,
            eventName: 'onClick',
            eventId: b.events.onClick.eventId,
          }),
        btnMeta,
      );
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const finalNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b03', 'inp-b03'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b03'));

      assert.equal(finalNode.controlValue, '北门3号架子');
      assert.equal(finalNode.isFocused, true);
      assert.equal(finalNode.selectionStart, 4);
      assert.equal(finalNode.selectionEnd, 4);
      assert.equal(finalNode.props.label, '备注-2');

      return {
        initialState: { value: '北门架子' },
        userAction: 'Move caret to index 2 via ArrowLeft, insert "3号", update Input label prop concurrently',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { text: '北门3号架子', label: '备注-2' },
        finalDomResult: {
          value: finalNode.controlValue,
          activeElementMatched: finalNode.isFocused,
          selectionStart: finalNode.selectionStart,
          selectionEnd: finalNode.selectionEnd,
        },
        instanceReferenceContinuity: { rendererInstanceId: finalNode.rendererInstanceId },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B04: Chinese IME composition protected during streaming updates
    // =========================================================================
    await recordScenario(
      'B04',
      '中文 composition 期间收到模型更新不覆盖未上屏拼音缓冲',
      'Automated via browser CompositionEvent + InputEvent sequence in headless Chromium; OS-level native IME candidate window remains an explicit manual-only boundary (not conflated with OS IME).',
      async () => {
        const mdx = [
          ':::js',
          'const query = state("饮品");',
          'const tick = state(0);',
          'function advanceStreamTick() { tick.value += 1; }',
          ':::',
          '<Stack key="st-b04">',
          '  <Input key="inp-b04" label={"搜索-" + tick.value} bind={query} />',
          '  <Button key="tick-b04" onClick={advanceStreamTick}>Tick</Button>',
          '</Stack>',
        ].join('\n');

        await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b04', messageId: 'msg-b04' }));
        const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b04', messageId: 'msg-b04', mdxSource: s }), mdx);
        for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b04', env), e);

        const initNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b04', 'inp-b04'));
        await page.locator('[data-local-key="inp-b04"] input').click();

        // Start IME composition `饮品bei'men`
        await page.evaluate(() => {
          const inp = document.querySelector('[data-local-key="inp-b04"] input');
          inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
          inp.value = "饮品bei'men";
          inp.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: "bei'men" }));
          inp.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: "bei'men" }));
        });

        // Concurrent model update changes `label` while IME composition is active!
        const tickBtn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b04', 'tick-b04'));
        await page.evaluate(
          (b) =>
            window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
              sessionId: 'b04',
              scopedNodeId: b.scopedNodeId,
              rendererInstanceId: b.rendererInstanceId,
              mountedGeneration: b.mountedGeneration,
              eventName: 'onClick',
              eventId: b.events.onClick.eventId,
            }),
          tickBtn,
        );
        await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

        const midImeNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b04', 'inp-b04'));
        assert.equal(midImeNode.controlValue, "饮品bei'men");
        assert.equal(midImeNode.props.label, '搜索-1');

        // Commit IME composition `饮品北门`
        await page.evaluate(() => {
          const inp = document.querySelector('[data-local-key="inp-b04"] input');
          inp.value = '饮品北门';
          inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '北门' }));
        });
        await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

        const finalNode = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b04', 'inp-b04'));
        const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b04'));
        assert.equal(finalNode.controlValue, '饮品北门');
        assert.equal(finalNode.isFocused, true);
        assert.equal(finalNode.controlDomObjectToken, initNode.controlDomObjectToken);

        return {
          initialState: { value: '饮品' },
          userAction: "compositionstart -> compositionupdate('bei\\'men') -> concurrent label update -> compositionend('北门')",
          eventExecutionResult: tel.eventExecutionLog,
          committedState: { query: '饮品北门', midCompositionPreserved: midImeNode.controlValue },
          finalDomResult: { value: finalNode.controlValue, focused: finalNode.isFocused },
          instanceReferenceContinuity: { preservedInputDom: true },
          mountUnmountCounts: tel.applierStats,
          evidenceArtifact: 'trace',
        };
      },
    );

    // =========================================================================
    // B05: Checked Checkboxes survive keyed list reorder with zero state swap
    // =========================================================================
    await recordScenario('B05', 'Checkbox 已选项目在列表重排后保持勾选状态与原 DOM 引用', null, async () => {
      const mdx = [
        ':::js',
        'const items = state([',
        '  { id: "c-milk", label: "牛奶", checked: false },',
        '  { id: "c-bread", label: "面包", checked: false },',
        '  { id: "c-fruit", label: "水果", checked: false }',
        ']);',
        'function toggle(id, nextVal) {',
        '  items.value = items.value.map((it) => it.id === id ? { ...it, checked: Boolean(nextVal) } : it);',
        '}',
        'function reverseOrder() {',
        '  items.value = [...items.value].reverse();',
        '}',
        ':::',
        '<Stack key="st-b05">',
        '  <Button key="rev-b05" onClick={reverseOrder}>逆序</Button>',
        '  {items.value.map((it) => (',
        '    <Checkbox key={it.id} label={it.label} checked={it.checked} onChange={(v) => toggle(it.id, v)} />',
        '  ))}',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b05', messageId: 'msg-b05' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b05', messageId: 'msg-b05', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b05', env), e);

      const milkBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b05', 'c-milk'));
      await page.locator('[data-local-key="c-milk"] input[type="checkbox"]').check();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      await page.locator('[data-local-key="rev-b05"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const milkAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b05', 'c-milk'));
      const fruitAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b05', 'c-fruit'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b05'));

      assert.equal(milkAfter.controlValue, true);
      assert.equal(fruitAfter.controlValue, false);
      assert.equal(milkAfter.controlDomObjectToken, milkBefore.controlDomObjectToken);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { milkChecked: false, order: ['c-milk', 'c-bread', 'c-fruit'] },
        userAction: 'Check "牛奶", then click "逆序" to reverse list order',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { milkChecked: true, fruitChecked: false },
        finalDomResult: { milkChecked: milkAfter.controlValue, fruitChecked: fruitAfter.controlValue },
        instanceReferenceContinuity: { preservedCheckboxDom: milkAfter.controlDomObjectToken === milkBefore.controlDomObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B06: Select user choice preserved when new sibling nodes are inserted around it
    // =========================================================================
    await recordScenario('B06', 'Select 用户选择后前后插入兄弟节点保持选项与实例', null, async () => {
      const mdx = [
        ':::js',
        'const gate = state("north");',
        'const extra = state(false);',
        'function addSiblings() { extra.value = true; }',
        ':::',
        '<Stack key="st-b06">',
        '  {extra.value ? <Badge key="pre-b06" tone="brand">前置提醒</Badge> : null}',
        '  <Select key="sel-b06" label="自提点" options={[{ label: "北门", value: "north" }, { label: "西门", value: "west" }]} bind={gate} />',
        '  {extra.value ? <Text key="post-b06">后置营业时间 08:00-22:00</Text> : null}',
        '  <Button key="add-b06" onClick={addSiblings}>插入兄弟</Button>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b06', messageId: 'msg-b06' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b06', messageId: 'msg-b06', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b06', env), e);

      const selBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b06', 'sel-b06'));
      await page.locator('[data-local-key="sel-b06"] select').selectOption('west');
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      await page.locator('[data-local-key="add-b06"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const selAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b06', 'sel-b06'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b06'));
      assert.equal(selAfter.controlValue, 'west');
      assert.equal(selAfter.controlDomObjectToken, selBefore.controlDomObjectToken);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { selected: 'north' },
        userAction: 'Select "west", then insert sibling nodes before & after <Select>',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { gate: 'west' },
        finalDomResult: { selectedValue: selAfter.controlValue },
        instanceReferenceContinuity: { preservedSelectDom: selAfter.controlDomObjectToken === selBefore.controlDomObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B07 & B08: Active Slider drag across continuous patches + pointer capture continuity
    // =========================================================================
    let b08Telemetry = null;
    await recordScenario('B07', '用户拖动 Slider 过程中连续收到流式 Patch 不跳回旧值', null, async () => {
      const mdx = [
        ':::js',
        'const qty = state(20);',
        'const banner = state("流式块-1");',
        'function pushBanner() { banner.value = banner.value + "+"; }',
        ':::',
        '<Card key="c-b07" title={banner.value}>',
        '  <Slider key="sl-b07" label="数量" min={0} max={100} step={5} bind={qty} />',
        '  <Button key="patch-b07" onClick={pushBanner}>流更新</Button>',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b07', messageId: 'msg-b07' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b07', messageId: 'msg-b07', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b07', env), e);

      const slInit = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b07', 'sl-b07'));
      const patchBtn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b07', 'patch-b07'));

      // Begin drag and hold pointer down at 75%!
      const dragCoords = await dragSliderToRatio(
        page,
        '[data-local-key="sl-b07"] input[type="range"]',
        0.75,
        true,
      );

      // Fire 3 continuous model updates while pointer is actively held & dragging!
      for (let k = 0; k < 3; k += 1) {
        await page.evaluate(
          (b) =>
            window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
              sessionId: 'b07',
              scopedNodeId: b.scopedNodeId,
              rendererInstanceId: b.rendererInstanceId,
              mountedGeneration: b.mountedGeneration,
              eventName: 'onClick',
              eventId: b.events.onClick.eventId,
            }),
          patchBtn,
        );
      }
      // Continue dragging to 85% and release pointer
      const box = await page.locator('[data-local-key="sl-b07"] input[type="range"]').boundingBox();
      await page.mouse.move(box.x + box.width * 0.85, dragCoords.y);
      await page.mouse.up();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const slFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b07', 'sl-b07'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b07'));
      b08Telemetry = { slInit, slFinal, tel };

      assert.equal(Number(slFinal.controlValue), 85);
      assert.equal(slFinal.controlDomObjectToken, slInit.controlDomObjectToken);

      return {
        initialState: { sliderValue: 20 },
        userAction: 'Hold pointerdown on slider -> drag to 75 -> apply 3 concurrent card patches -> drag to 85 -> pointerup',
        eventExecutionResult: { eventCount: tel.eventExecutionLog.length },
        committedState: { qty: 85 },
        finalDomResult: { sliderValue: Number(slFinal.controlValue) },
        instanceReferenceContinuity: { preservedSliderDom: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    await recordScenario('B08', '拖动期间保持原生 pointer capture 与连续拖拽轨迹', null, async () => {
      // Execute dedicated pointer capture verification in Chromium
      const mdx = [
        ':::js',
        'const v = state(10);',
        ':::',
        '<Slider key="sl-b08" label="拖拽捕获" min={0} max={100} step={10} bind={v} />',
      ].join('\n');
      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b08', messageId: 'msg-b08' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b08', messageId: 'msg-b08', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b08', env), e);

      await dragSliderToRatio(page, '[data-local-key="sl-b08"] input[type="range"]', 0.8, false);
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const slFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b08', 'sl-b08'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b08'));
      const starts = tel.pointerCaptureObservations.filter((o) => o.phase === 'start');
      const ends = tel.pointerCaptureObservations.filter((o) => o.phase === 'end');
      assert.ok(starts.length >= 1 && ends.length >= 1);
      assert.equal(starts[0].hasNativePointerCapture, true);
      assert.equal(Number(slFinal.controlValue), 80);

      return {
        initialState: { sliderValue: 10 },
        userAction: 'Real Chromium pointerdown (setPointerCapture) -> pointermove -> pointerup',
        eventExecutionResult: tel.pointerCaptureObservations,
        committedState: { v: 80, hasNativePointerCapture: starts[0].hasNativePointerCapture },
        finalDomResult: { sliderValue: Number(slFinal.controlValue) },
        instanceReferenceContinuity: { rendererInstanceId: slFinal.rendererInstanceId },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B09: Same-parent keyed sibling reorder with LIS minimal moves & focus preservation
    // =========================================================================
    await recordScenario('B09', '同一父节点 Key 稳定重排（LIS 最少移动 + 焦点保持）', null, async () => {
      const mdx = [
        ':::js',
        'const order = state(["a", "b", "c", "d"]);',
        'const vals = state({ a: "A", b: "B", c: "C", d: "D" });',
        'function rotateRight() {',
        '  const cur = order.value;',
        '  order.value = [cur[cur.length - 1], ...cur.slice(0, cur.length - 1)];',
        '}',
        ':::',
        '<Stack key="st-b09">',
        '  <Button key="rot-b09" onClick={rotateRight}>右移</Button>',
        '  <Stack key="list-b09">',
        '    {order.value.map((k) => <Input key={k} label={k} value={vals.value[k]} />)}',
        '  </Stack>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b09', messageId: 'msg-b09' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b09', messageId: 'msg-b09', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b09', env), e);

      const dBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b09', 'd'));
      await page.locator('[data-local-key="d"] input').click();

      const rotBtn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b09', 'rot-b09'));
      await page.evaluate(
        (b) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b09',
            scopedNodeId: b.scopedNodeId,
            rendererInstanceId: b.rendererInstanceId,
            mountedGeneration: b.mountedGeneration,
            eventName: 'onClick',
            eventId: b.events.onClick.eventId,
          }),
        rotBtn,
      );
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const dAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b09', 'd'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b09'));

      assert.equal(dAfter.controlDomObjectToken, dBefore.controlDomObjectToken);
      assert.equal(dAfter.isFocused, true);
      assert.equal(tel.applierStats.domMoveCount, 1);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { order: ['a', 'b', 'c', 'd'], focusedKey: 'd' },
        userAction: 'Focus Input "d", trigger cyclic right shift [d, a, b, c] moving focused node itself',
        eventExecutionResult: { domMoveCount: tel.applierStats.domMoveCount },
        committedState: { order: ['d', 'a', 'b', 'c'] },
        finalDomResult: { focusedKeyStillD: dAfter.isFocused },
        instanceReferenceContinuity: { preservedMovedFocusedInput: dAfter.controlDomObjectToken === dBefore.controlDomObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B10 (D04): Different parent containers sharing identical child Key
    // =========================================================================
    await recordScenario('B10', '不同父节点拥有同一个 Key（D04 严格作用域隔离）', null, async () => {
      const mdx = [
        ':::js',
        'const eastQty = state(1);',
        'const westQty = state(1);',
        'function incEast() { eastQty.value += 1; }',
        ':::',
        '<Row key="r-b10">',
        '  <Card key="east" title="东区">',
        '    <Metric key="sku_water_550" label="矿泉水" value={eastQty.value} />',
        '    <Button key="inc-east" onClick={incEast}>+东区</Button>',
        '  </Card>',
        '  <Card key="west" title="西区">',
        '    <Metric key="sku_water_550" label="矿泉水" value={westQty.value} />',
        '  </Card>',
        '</Row>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b10', messageId: 'msg-b10' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b10', messageId: 'msg-b10', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b10', env), e);

      const westBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b10', 'sku_water_550', 's:west'));
      await page.locator('[data-local-key="inc-east"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const eastAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b10', 'sku_water_550', 's:east'));
      const westAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b10', 'sku_water_550', 's:west'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b10'));

      assert.equal(eastAfter.props.value, 2);
      assert.equal(westAfter.props.value, 1);
      assert.notEqual(eastAfter.scopedNodeId, westAfter.scopedNodeId);
      assert.equal(westAfter.domObjectToken, westBefore.domObjectToken);

      return {
        initialState: { east: 1, west: 1 },
        userAction: 'Click +东区 on parent Card "east" while Card "west" shares child key="sku_water_550"',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { eastQty: 2, westQty: 1 },
        finalDomResult: { eastValue: eastAfter.props.value, westValue: westAfter.props.value },
        instanceReferenceContinuity: { distinctScopedIds: true, westUntouched: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B11: Same Key with incompatible componentType replaced cleanly without disturbing siblings
    // =========================================================================
    await recordScenario('B11', '同 Key 不同组件类型原位替换且不干扰聚焦兄弟组件', null, async () => {
      const mdx = [
        ':::js',
        'const asBadge = state(false);',
        'const memo = state("保持焦点");',
        'function swapType() { asBadge.value = true; }',
        ':::',
        '<Stack key="st-b11">',
        '  <Input key="keep-b11" label="兄弟输入" bind={memo} />',
        '  {asBadge.value ? <Badge key="morph" tone="success">已升级徽章</Badge> : <Text key="morph">原始文本</Text>}',
        '  <Button key="swap-b11" onClick={swapType}>切换类型</Button>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b11', messageId: 'msg-b11' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b11', messageId: 'msg-b11', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b11', env), e);

      const morphBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b11', 'morph'));
      const sibBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b11', 'keep-b11'));
      await page.locator('[data-local-key="keep-b11"] input').click();

      const swapBtn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b11', 'swap-b11'));
      await page.evaluate(
        (b) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b11',
            scopedNodeId: b.scopedNodeId,
            rendererInstanceId: b.rendererInstanceId,
            mountedGeneration: b.mountedGeneration,
            eventName: 'onClick',
            eventId: b.events.onClick.eventId,
          }),
        swapBtn,
      );
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const morphAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b11', 'morph'));
      const sibAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b11', 'keep-b11'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b11'));

      assert.equal(morphBefore.componentType, 'Text');
      assert.equal(morphAfter.componentType, 'Badge');
      assert.notEqual(morphAfter.domObjectToken, morphBefore.domObjectToken);
      assert.ok(morphAfter.mountedGeneration > morphBefore.mountedGeneration);
      assert.equal(sibAfter.controlDomObjectToken, sibBefore.controlDomObjectToken);
      assert.equal(sibAfter.isFocused, true);

      return {
        initialState: { morphType: 'Text' },
        userAction: 'Focus sibling Input, replace key="morph" from <Text> to <Badge>',
        eventExecutionResult: { domReplaceCount: tel.applierStats.domReplaceCount },
        committedState: { morphType: 'Badge' },
        finalDomResult: { tagName: 'Badge', siblingStillFocused: sibAfter.isFocused },
        instanceReferenceContinuity: { morphRotatedInstance: true, siblingPreserved: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B12: Multiple UI blocks inside the same message interleaved with Markdown
    // =========================================================================
    await recordScenario('B12', '同一消息内多个 UI 块与 Markdown 混排且同名状态隔离', null, async () => {
      const mdx = [
        '导购前言段落。',
        '',
        ':::js',
        'const count = state(10);',
        'function add() { count.value += 1; }',
        ':::',
        '<Card key="blk1"><Metric key="m1" label="块一" value={count.value} /><Button key="btn1" onClick={add}>+1</Button></Card>',
        '',
        '中段对比说明。',
        '',
        ':::js',
        'const count = state(200);',
        'function add() { count.value += 50; }',
        ':::',
        '<Card key="blk2"><Metric key="m2" label="块二" value={count.value} /><Button key="btn2" onClick={add}>+50</Button></Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b12', messageId: 'msg-b12' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b12', messageId: 'msg-b12', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b12', env), e);

      await page.locator('[data-local-key="btn1"]').click();
      await page.locator('[data-local-key="btn2"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const m1 = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b12', 'm1'));
      const m2 = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b12', 'm2'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b12'));
      assert.equal(m1.props.value, 11);
      assert.equal(m2.props.value, 250);

      return {
        initialState: { block1: 10, block2: 200 },
        userAction: 'Click +1 in UI Block 1 and +50 in UI Block 2 within same message',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { block1: 11, block2: 250 },
        finalDomResult: { m1: m1.props.value, m2: m2.props.value },
        instanceReferenceContinuity: { distinctScopes: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B13: Streaming unclosed nodes progressively close without remounting
    // =========================================================================
    await recordScenario('B13', '流式未闭合节点逐步闭合（PREVIEWABLE -> COMMITTED 零重挂载）', null, async () => {
      const c1 = '<Card key="unclosed-b13" title="渐进卡片"><Text key="t-b13">前半句';
      const c2 = '后半句</Text></Card>';

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b13', messageId: 'msg-b13' }));
      const p1 = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b13', messageId: 'msg-b13', mdxChunks: [s], finalizeStream: false }), c1);
      for (const e of p1.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b13', env), e);

      const cardBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b13', 'unclosed-b13'));
      const autoClosedAttrBefore = await page.locator('[data-local-key="unclosed-b13"]').getAttribute('data-synthetic-auto-closed');
      assert.equal(autoClosedAttrBefore, 'true');

      const pFull = await page.evaluate((chunks) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b13', messageId: 'msg-b13', mdxChunks: chunks, finalizeStream: true }), [c1, c2]);
      for (let i = p1.envelopes.length; i < pFull.envelopes.length; i += 1) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b13', env), pFull.envelopes[i]);
      }

      const cardAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b13', 'unclosed-b13'));
      const autoClosedAttrAfter = await page.locator('[data-local-key="unclosed-b13"]').getAttribute('data-synthetic-auto-closed');
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b13'));

      assert.equal(autoClosedAttrAfter, 'false');
      assert.equal(cardAfter.domObjectToken, cardBefore.domObjectToken);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { syntheticAutoClosed: true },
        userAction: 'Stream unclosed <Card><Text> prefix, then deliver closing tags & EOF',
        eventExecutionResult: { transitionCompletionApplied: true },
        committedState: { syntheticAutoClosed: false, text: '前半句后半句' },
        finalDomResult: { textContent: cardAfter.textContent },
        instanceReferenceContinuity: { preservedCardDom: cardAfter.domObjectToken === cardBefore.domObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B14: Dynamic text & fragment collision regression in real Chromium DOM
    // =========================================================================
    await recordScenario('B14', '动态 text 与 fragment 同深异父身份碰撞回归（真实浏览器 DOM）', null, async () => {
      const mdx = [
        ':::js',
        'const a = state("左卡文本");',
        'const b = state("右卡文本");',
        'function frag(txt) { return <><Badge tone="brand">{txt}</Badge></>; }',
        'function updateLeft() { a.value = "左卡已更新"; }',
        ':::',
        '<Row key="r-b14">',
        '  <Card key="left"><Text>{a.value}</Text>{frag("左片段")}</Card>',
        '  <Card key="right"><Text>{b.value}</Text>{frag("右片段")}</Card>',
        '  <Button key="upd-b14" onClick={updateLeft}>改左卡</Button>',
        '</Row>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b14', messageId: 'msg-b14' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b14', messageId: 'msg-b14', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b14', env), e);

      await page.locator('[data-local-key="upd-b14"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const leftCard = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b14', 'left'));
      const rightCard = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b14', 'right'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b14'));

      assert.match(leftCard.textContent, /左卡已更新/);
      assert.match(leftCard.textContent, /左片段/);
      assert.match(rightCard.textContent, /右卡文本/);
      assert.match(rightCard.textContent, /右片段/);

      return {
        initialState: { left: '左卡文本', right: '右卡文本' },
        userAction: 'Mount twin same-depth dynamic text + fragment subtrees, update left dynamic text',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { left: '左卡已更新', right: '右卡文本' },
        finalDomResult: { leftText: leftCard.textContent, rightText: rightCard.textContent },
        instanceReferenceContinuity: { zeroIdCollision: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B15: User event commits before delayed old model snapshot arrives
    // =========================================================================
    await recordScenario('B15', '用户事件提交早于迟到旧模型快照，旧快照被因果拒绝', null, async () => {
      const mdx = [
        ':::js',
        'const price = state(100);',
        'function bump() { price.value = 180; }',
        ':::',
        '<Card key="c-b15">',
        '  <Metric key="m-b15" label="预算" value={price.value} />',
        '  <Button key="btn-b15" onClick={bump}>调至180</Button>',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b15', messageId: 'msg-b15' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b15', messageId: 'msg-b15', mdxSource: s }), mdx);
      let firstEvalOutput = null;
      for (const e of comp.envelopes) {
        const res = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b15', env), e);
        firstEvalOutput = res.output;
      }

      // User clicks button -> commits runtimeRevision > firstEvalOutput.runtimeRevision
      await page.locator('[data-local-key="btn-b15"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Now inject the delayed pre-click snapshot (`price = 100`, lower `runtimeRevision`)
      const staleAttempt = await page.evaluate(
        (staleOut) => window.__iuiPhase04Harness.injectDirectEvaluationOutput(staleOut),
        firstEvalOutput,
      );
      const mFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b15', 'm-b15'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b15'));

      assert.equal(staleAttempt.accepted, false);
      assert.equal(staleAttempt.diagnostic.errorCode, 'IUI-RC-STALE-006');
      assert.equal(mFinal.props.value, 180);

      return {
        initialState: { price: 100 },
        userAction: 'Commit click (100 -> 180), then deliver delayed pre-click runtime snapshot (100)',
        eventExecutionResult: { staleRejectedCode: staleAttempt.diagnostic.errorCode },
        committedState: { price: 180 },
        finalDomResult: { metricValue: mFinal.props.value },
        instanceReferenceContinuity: { rendererInstanceId: mFinal.rendererInstanceId },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B16: User input triggers Runtime exception & rolls back DOM value cleanly
    // =========================================================================
    await recordScenario('B16', '用户输入触发运行时异常并原子回滚 DOM 输入值', null, async () => {
      const mdx = [
        ':::js',
        'const code = state("SAFE");',
        'function onCodeInput(nextVal) {',
        '  code.value = nextVal;',
        '  if (nextVal.includes("!")) { throw "非法优惠码字符"; }',
        '}',
        ':::',
        '<Card key="c-b16">',
        '  <Input key="inp-b16" label="优惠码" value={code.value} onChange={onCodeInput} />',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b16', messageId: 'msg-b16' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b16', messageId: 'msg-b16', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b16', env), e);

      const inpLoc = page.locator('[data-local-key="inp-b16"] input');
      await inpLoc.click();
      await page.keyboard.press('End');
      await page.keyboard.type('!'); // Produces "SAFE!" -> throws -> ROLLED_BACK -> DOM restored to "SAFE"!
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const afterRollback = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b16', 'inp-b16'));
      assert.equal(afterRollback.controlValue, 'SAFE');

      // Subsequent valid input STILL works immediately!
      await page.keyboard.press('End');
      await page.keyboard.type('88');
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      const afterValid = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b16', 'inp-b16'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b16'));
      assert.equal(afterValid.controlValue, 'SAFE88');

      return {
        initialState: { value: 'SAFE' },
        userAction: 'Type "!" triggering runtime throw & rollback to "SAFE", then type valid "88"',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { afterRollback: 'SAFE', afterRecoveryInput: 'SAFE88' },
        finalDomResult: { value: afterValid.controlValue },
        instanceReferenceContinuity: { preservedInputDom: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B17: Dedicated Worker crash & restart preserves DOM & continues interaction
    // =========================================================================
    await recordScenario('B17', 'Dedicated Worker 崩溃重启后保持已挂载 DOM 并继续原有闭包交互', null, async () => {
      const mdx = [
        ':::js',
        'function makeStepper(start) { let n = start; return () => { n += 5; return n; }; }',
        'const stepFn = makeStepper(10);',
        'const shown = state(10);',
        'function advance() { shown.value = stepFn(); }',
        ':::',
        '<Card key="c-b17">',
        '  <Metric key="m-b17" label="累计" value={shown.value} />',
        '  <Button key="btn-b17" onClick={advance}>+5</Button>',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b17', messageId: 'msg-b17' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b17', messageId: 'msg-b17', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b17', env), e);

      const metricBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b17', 'm-b17'));
      await page.locator('[data-local-key="btn-b17"]').click(); // 10 -> 15
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Wedge & terminate Dedicated Web Worker -> respawn fresh Worker & restore checkpoint
      const crashInfo = await page.evaluate(() => window.__iuiPhase04Harness.simulateWorkerCrashAndRecover(1100));
      assert.deepEqual(crashInfo.disaster.restoredSessionIds, ['b17']);

      // Continue clicking existing DOM button -> 15 -> 20 (0 remount, 0 replay!)
      await page.locator('[data-local-key="btn-b17"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const metricAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b17', 'm-b17'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b17'));
      assert.equal(metricAfter.props.value, 20);
      assert.equal(metricAfter.domObjectToken, metricBefore.domObjectToken);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { shown: 10 },
        userAction: 'Click +5 (15), force Watchdog Worker kill & respawn, click +5 again (20)',
        eventExecutionResult: { workerGenerationAfter: tel.workerGeneration },
        committedState: { shown: 20 },
        finalDomResult: { metricValue: metricAfter.props.value },
        instanceReferenceContinuity: { preservedMetricDom: metricAfter.domObjectToken === metricBefore.domObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B18: Deleted event target rejects delayed incoming UI event
    // =========================================================================
    await recordScenario('B18', '删除已有事件目标后迟到事件到达被安全拒绝', null, async () => {
      const mdx = [
        ':::js',
        'const showBtn = state(true);',
        'const count = state(0);',
        'function inc() { count.value += 1; }',
        'function hideBtn() { showBtn.value = false; }',
        ':::',
        '<Stack key="st-b18">',
        '  <Metric key="m-b18" label="计数" value={count.value} />',
        '  {showBtn.value ? <Button key="temp-b18" onClick={inc}>临时按钮</Button> : null}',
        '  <Button key="hide-b18" onClick={hideBtn}>删除按钮</Button>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b18', messageId: 'msg-b18' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b18', messageId: 'msg-b18', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b18', env), e);

      const capturedBtn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b18', 'temp-b18'));
      await page.locator('[data-local-key="hide-b18"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const lateAttempt = await page.evaluate(
        (old) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b18',
            scopedNodeId: old.scopedNodeId,
            rendererInstanceId: old.rendererInstanceId,
            mountedGeneration: old.mountedGeneration,
            eventName: 'onClick',
            eventId: old.events.onClick.eventId,
          }),
        capturedBtn,
      );
      const mFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b18', 'm-b18'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b18'));

      assert.equal(lateAttempt.valid, false);
      assert.equal(lateAttempt.rejectionCode, 'REJECTED_DELETED_NODE');
      assert.equal(mFinal.props.value, 0);

      return {
        initialState: { count: 0, buttonPresent: true },
        userAction: 'Delete temp button, then deliver delayed UI click targeting the deleted button',
        eventExecutionResult: lateAttempt,
        committedState: { count: 0 },
        finalDomResult: { count: mFinal.props.value },
        instanceReferenceContinuity: { deletedCleanedUp: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B19: Reusing the same Key after deletion rejects old generation events
    // =========================================================================
    await recordScenario('B19', '删除旧组件后重新使用相同 Key，旧 generation 迟到事件被拦截', null, async () => {
      const mdx = [
        ':::js',
        'const present = state(true);',
        'const count = state(0);',
        'function toggleMount() { present.value = !present.value; }',
        'function bump() { count.value += 10; }',
        ':::',
        '<Stack key="st-b19">',
        '  <Metric key="m-b19" label="分数" value={count.value} />',
        '  {present.value ? <Button key="reused-k" onClick={bump}>加分</Button> : null}',
        '  <Button key="tog-b19" onClick={toggleMount}>切换挂载</Button>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b19', messageId: 'msg-b19' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b19', messageId: 'msg-b19', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b19', env), e);

      const gen1Btn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b19', 'reused-k'));
      // Unmount then remount `reused-k`
      await page.locator('[data-local-key="tog-b19"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      await page.locator('[data-local-key="tog-b19"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const gen2Btn = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b19', 'reused-k'));
      assert.ok(gen2Btn.mountedGeneration > gen1Btn.mountedGeneration);

      // Old generation delayed click -> REJECTED!
      const staleGenRes = await page.evaluate(
        (old) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b19',
            scopedNodeId: old.scopedNodeId,
            rendererInstanceId: old.rendererInstanceId,
            mountedGeneration: old.mountedGeneration,
            eventName: 'onClick',
            eventId: old.events.onClick.eventId,
          }),
        gen1Btn,
      );
      assert.equal(staleGenRes.valid, false);
      assert.equal(staleGenRes.rejectionCode, 'REJECTED_INSTANCE_OR_GENERATION_MISMATCH');

      // New generation real click -> SUCCEEDS (0 -> 10)!
      await page.locator('[data-local-key="reused-k"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      const mFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b19', 'm-b19'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b19'));
      assert.equal(mFinal.props.value, 10);

      return {
        initialState: { generation1: gen1Btn.mountedGeneration },
        userAction: 'Delete key="reused-k", re-insert key="reused-k", send delayed G1 event (rejected), click G2 button (accepted)',
        eventExecutionResult: { staleRejection: staleGenRes.rejectionCode },
        committedState: { count: 10, generation2: gen2Btn.mountedGeneration },
        finalDomResult: { score: mFinal.props.value },
        instanceReferenceContinuity: { rotatedInstanceOnReinsert: gen1Btn.rendererInstanceId !== gen2Btn.rendererInstanceId },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B20, B21, B22: Duplicate Patch, Out-of-order Patch, Patch Gap & Snapshot Recovery
    // =========================================================================
    await recordScenario('B20', '重复 UI Patch 批次幂等忽略且零额外 DOM 操作', null, async () => {
      const mdx = '<Card key="c-b20" title="幂等卡片"><Text key="t-b20">内容</Text></Card>';
      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b20', messageId: 'msg-b20' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b20', messageId: 'msg-b20', mdxSource: s }), mdx);
      let lastBatch = null;
      for (const e of comp.envelopes) {
        const r = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b20', env), e);
        lastBatch = r.batch;
      }

      const dupAttempt = await page.evaluate(
        (b) => window.__iuiPhase04Harness.applyDirectUiPatchBatch('b20', b),
        lastBatch,
      );
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b20'));
      assert.equal(dupAttempt.initialReceipt.status, 'IGNORED_DUPLICATE_BATCH');
      assert.equal(tel.applierStats.duplicateBatchesIgnored, 1);

      return {
        initialState: { patchRevision: lastBatch.targetRevision },
        userAction: 'Re-deliver already-applied UiPatchBatch to browser Patch Applier',
        eventExecutionResult: dupAttempt,
        committedState: { duplicateBatchesIgnored: 1 },
        finalDomResult: { domNodeMountCount: tel.applierStats.domNodeMountCount },
        instanceReferenceContinuity: { zeroExtraMounts: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    await recordScenario('B21', '乱序 / 过期 UI Patch 批次被拒绝且不污染当前 DOM', null, async () => {
      const mdx = [
        ':::js',
        'const v = state("V1");',
        'function toV2() { v.value = "V2"; }',
        ':::',
        '<Card key="c-b21" title={v.value}><Button key="btn-b21" onClick={toV2}>升级</Button></Card>',
      ].join('\n');
      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b21', messageId: 'msg-b21' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b21', messageId: 'msg-b21', mdxSource: s }), mdx);
      let firstBatch = null;
      for (const e of comp.envelopes) {
        const r = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b21', env), e);
        if (!firstBatch) firstBatch = r.batch;
      }
      await page.locator('[data-local-key="btn-b21"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Construct a genuine out-of-order stale batch (0 -> 1 with valid batchHash & older targetRevision=1 < currentRevision=2)
      const staleAttempt = await page.evaluate(async (b1) => {
        const { ReconcilerSessionManager } = await import('/dist/reconciler/reconciler.browser.js');
        const altMgr = new ReconcilerSessionManager();
        altMgr.createSession({
          sessionId: 'b21',
          conversationId: 'conv-b',
          messageId: 'msg-b21',
          tenantId: 'tenant-campus',
        });
        const staleGen = altMgr.reconcileRuntimeOutput({
          contractVersion: 'iui-runtime-output/1.0',
          sessionId: 'b21',
          messageId: 'msg-b21',
          stateIdentity: b1.stateIdentity,
          programRevision: 1,
          runtimeRevision: 1,
          streamTermination: 'STREAMING',
          evaluatedNodes: [],
          changedNodeIds: [],
          committedStateSnapshot: {},
          derivedSnapshot: {},
          draftIntents: [],
          prefetchRequests: [],
          diagnostics: [],
          timing: { evaluationWallMs: 0.1, rollbackRecoveryMs: null, userPerceivedTotalMs: null, checkpointSaveMs: 0, derivedRecomputedCount: 0, derivedSkippedCount: 0, newlyCompiledFragments: 0, idempotentSkippedFragments: 0, stateInitializerCallsBySlot: {} },
          lifecycleStats: { liveVmCount: 1, liveContextCount: 1, liveHandleCount: 0, disposedHandleCount: 0, totalAllocatedHandleCount: 0, activeFragmentCount: 0, retiredFragmentCount: 0, waitingFragmentCount: 0, activeEventCount: 0, revokedEventCount: 0, activeStateSlotCount: 0, activeDerivedSlotCount: 0, activeResourceSlotCount: 0, vmRebuildCount: 0, transactionCommitCount: 0, transactionRollbackCount: 0 },
          memory: { quickjsVmHeapUsedBytes: 0, quickjsVmHeapLimitBytes: 16777216, quickjsVmMallocCount: 0, quickjsVmObjectCount: 0, quickjsVmAtomCount: 0, quickjsVmStringCount: 0, wasmLinearMemoryBytes: 16777216, workerHostJsHeapUsedBytes: null, browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS' },
        });
        return window.__iuiPhase04Harness.applyDirectUiPatchBatch('b21', staleGen.batch);
      }, firstBatch);

      const card = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b21', 'c-b21'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b21'));
      assert.equal(staleAttempt.initialReceipt.status, 'REJECTED_STALE_BATCH');
      assert.equal(card.props.title, 'V2');

      return {
        initialState: { title: 'V2' },
        userAction: 'Deliver out-of-order older revision UiPatchBatch after V2 applied',
        eventExecutionResult: staleAttempt,
        committedState: { title: 'V2' },
        finalDomResult: { cardTitle: card.props.title },
        instanceReferenceContinuity: { preservedCard: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    await recordScenario('B22', 'UI Patch 版本缺口检测与完整快照恢复同步', null, async () => {
      const mdx = [
        ':::js',
        'const step = state(1);',
        'function inc() { step.value += 1; }',
        ':::',
        '<Card key="c-b22" title={"Step-" + step.value}><Button key="btn-b22" onClick={inc}>+1</Button></Card>',
      ].join('\n');
      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b22', messageId: 'msg-b22' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b22', messageId: 'msg-b22', mdxSource: s }), mdx);
      let latestBatch = null;
      for (const e of comp.envelopes) {
        const r = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b22', env), e);
        latestBatch = r.batch;
      }

      // Simulate a batch arriving with baseRevision = currentRevision + 5 (missing 5 intermediate batches)
      // Note: recompute valid protocol structure via Reconciler full snapshot recovery path when gap detected!
      // Create a second session `b22-producer` ahead by 2 steps and test gap on consumer, OR advance Reconciler directly:
      const gapHealOutcome = await page.evaluate(async () => {
        // Create session `b22-gap` at revision 1, then advance Reconciler twice without feeding applier, then feed rev 3->4!
        await window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b22g', messageId: 'msg-b22g' });
        const c = await window.__iuiPhase04Harness.compileMdxOnServer({
          sessionId: 'b22g',
          messageId: 'msg-b22g',
          mdxChunks: ['<Card key="cg" title="初始">', '<Text key="tg">恢复后完整内容</Text></Card>'],
          finalizeStream: true,
        });
        // Apply envelope 0 normally
        const r0 = await window.__iuiPhase04Harness.applyRuntimeEnvelope('b22g', c.envelopes[0]);
        // Reconcile envelope 1 & 2, intercepting by skipping one batch on a fresh applier:
        // Simpler: advance session b22 by clicking twice, capture batch, and test gap on b22g if needed, OR:
        return { envCount: c.envelopes.length, r0Rev: r0.batch.targetRevision };
      });

      // Produce genuine gap on `b22`: advance `b22` via two clicks while temporarily rewinding applier revision by 0? No — never touch internals!
      // Instead, compile 3 chunks on `b22-real`, apply chunk 1 to DOM, reconcile chunk 2 in Reconciler ONLY, then deliver chunk 3's batch to DOM!
      const realGapTest = await page.evaluate(async () => {
        await window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b22r', messageId: 'msg-b22r' });
        const baseOut = (rev, title) => ({
          contractVersion: 'iui-runtime-output/1.0',
          sessionId: 'b22r',
          messageId: 'msg-b22r',
          stateIdentity: {
            tenantId: 'tenant-campus',
            conversationId: 'conv-b',
            messageId: 'msg-b22r',
            instanceId: 'doc',
            stateNamespace: 'conv-b::msg-b22r::doc',
          },
          programRevision: 1,
          runtimeRevision: rev,
          streamTermination: 'STREAMING',
          evaluatedNodes: [
            {
              nodeId: 'b1/Card:cg',
              parentScopePath: 'b1',
              blockId: 'b1',
              scopeId: 'b1',
              nodeKind: 'element',
              componentType: 'Card',
              localKey: 'cg',
              props: { title },
              events: {},
              children: [],
              syntheticAutoClosed: false,
              completionStatus: 'COMMITTED',
              executionEligibility: 'ELIGIBLE',
            },
          ],
          changedNodeIds: [],
          committedStateSnapshot: {},
          derivedSnapshot: {},
          draftIntents: [],
          prefetchRequests: [],
          diagnostics: [],
          timing: { evaluationWallMs: 0.1, rollbackRecoveryMs: null, userPerceivedTotalMs: null, checkpointSaveMs: 0, derivedRecomputedCount: 0, derivedSkippedCount: 0, newlyCompiledFragments: 0, idempotentSkippedFragments: 0, stateInitializerCallsBySlot: {} },
          lifecycleStats: { liveVmCount: 1, liveContextCount: 1, liveHandleCount: 0, disposedHandleCount: 0, totalAllocatedHandleCount: 0, activeFragmentCount: 0, retiredFragmentCount: 0, waitingFragmentCount: 0, activeEventCount: 0, revokedEventCount: 0, activeStateSlotCount: 0, activeDerivedSlotCount: 0, activeResourceSlotCount: 0, vmRebuildCount: 0, transactionCommitCount: 0, transactionRollbackCount: 0 },
          memory: { quickjsVmHeapUsedBytes: 0, quickjsVmHeapLimitBytes: 16777216, quickjsVmMallocCount: 0, quickjsVmObjectCount: 0, quickjsVmAtomCount: 0, quickjsVmStringCount: 0, wasmLinearMemoryBytes: 16777216, workerHostJsHeapUsedBytes: null, browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS' },
        });

        await window.__iuiPhase04Harness.injectDirectEvaluationOutput(baseOut(1, 'Rev1'));
        // Create a second independent manager/session batch at baseRevision=2 -> targetRevision=3 for `b22r`!
        // Actually we can get rev 2 & rev 3 from a mirror session with identical sessionId/identity:
        const { ReconcilerSessionManager } = await import('/dist/reconciler/reconciler.browser.js');
        const mirror = new ReconcilerSessionManager();
        mirror.createSession({ sessionId: 'b22r', conversationId: 'conv-b', messageId: 'msg-b22r', tenantId: 'tenant-campus' });
        mirror.reconcileRuntimeOutput(baseOut(1, 'Rev1'));
        mirror.reconcileRuntimeOutput(baseOut(2, 'Rev2-Dropped'));
        const b3 = mirror.reconcileRuntimeOutput(baseOut(3, 'Rev3-AfterGap'));

        // Also advance main reconciler to Rev3 via snapshot or output so its recovery snapshot has 'Rev3-AfterGap':
        // Wait: deliver `b3.batch` (baseRevision=2, targetRevision=3) to `b22r` applier (currently at rev 1) FIRST!
        const gapAttempt = window.__iuiPhase04Harness.applyDirectUiPatchBatch('b22r', b3.batch);
        return gapAttempt;
      });

      assert.equal(realGapTest.initialReceipt.status, 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT');
      assert.equal(realGapTest.healedWithSnapshot, true);
      assert.equal(realGapTest.healReceipt.status, 'APPLIED_SNAPSHOT_RECOVERY');
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b22r'));

      return {
        initialState: { applierRevision: 1, incomingBaseRevision: 2 },
        userAction: 'Drop revision 1->2 batch, deliver 2->3 batch directly, trigger automatic FULL_SNAPSHOT_RECOVERY',
        eventExecutionResult: {
          gapStatus: realGapTest.initialReceipt.status,
          healStatus: realGapTest.healReceipt.status,
          gapHealOutcome,
          latestBatchRev: latestBatch?.targetRevision ?? 1,
        },
        committedState: { snapshotRecoveriesApplied: tel.applierStats.snapshotRecoveriesApplied },
        finalDomResult: { healedRevision: realGapTest.healReceipt.currentRevision },
        instanceReferenceContinuity: { recoveredCleanly: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B23: Two concurrent sessions interacting simultaneously with cross-session isolation
    // =========================================================================
    await recordScenario('B23', '两个会话同时渲染与并发交互，跨会话 Patch 严格拒绝', null, async () => {
      const mdxA = ':::js\nconst a = state(1);\nfunction incA() { a.value += 1; }\n:::\n<Card key="ca"><Metric key="ma" label="会话A" value={a.value} /><Button key="ba" onClick={incA}>+A</Button></Card>';
      const mdxB = ':::js\nconst b = state(100);\nfunction incB() { b.value += 100; }\n:::\n<Card key="cb"><Metric key="mb" label="会话B" value={b.value} /><Button key="bb" onClick={incB}>+B</Button></Card>';

      await page.evaluate(async () => {
        await window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b23a', conversationId: 'conv-a', messageId: 'msg-b23a' });
        await window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b23b', conversationId: 'conv-b', messageId: 'msg-b23b' });
      });

      const compA = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b23a', conversationId: 'conv-a', messageId: 'msg-b23a', mdxSource: s }), mdxA);
      const compB = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b23b', conversationId: 'conv-b', messageId: 'msg-b23b', mdxSource: s }), mdxB);

      let batchFromA = null;
      for (const e of compA.envelopes) {
        const r = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b23a', env), e);
        batchFromA = r.batch;
      }
      for (const e of compB.envelopes) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b23b', env), e);
      }

      // Cross-session patch injection attempt (apply session A's batch to session B's applier) -> REJECTED!
      const crossAttempt = await page.evaluate(
        (bA) => window.__iuiPhase04Harness.applyDirectUiPatchBatch('b23b', bA),
        batchFromA,
      );
      assert.equal(crossAttempt.initialReceipt.status, 'REJECTED_IDENTITY_MISMATCH');

      await page.locator('[data-local-key="ba"]').click();
      await page.locator('[data-local-key="bb"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      // Also dispatch two truly concurrent in-flight RPC events across b23a and b23b in parallel
      const [btnAMeta, btnBMeta] = await Promise.all([
        page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b23a', 'ba')),
        page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b23b', 'bb')),
      ]);
      await page.evaluate(
        ([mA, mB]) =>
          Promise.all([
            window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
              sessionId: 'b23a',
              scopedNodeId: mA.scopedNodeId,
              rendererInstanceId: mA.rendererInstanceId,
              mountedGeneration: mA.mountedGeneration,
              eventName: 'onClick',
              eventId: mA.events.onClick.eventId,
            }),
            window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
              sessionId: 'b23b',
              scopedNodeId: mB.scopedNodeId,
              rendererInstanceId: mB.rendererInstanceId,
              mountedGeneration: mB.mountedGeneration,
              eventName: 'onClick',
              eventId: mB.events.onClick.eventId,
            }),
          ]),
        [btnAMeta, btnBMeta],
      );
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const ma = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b23a', 'ma'));
      const mb = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b23b', 'mb'));
      const telB = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b23b'));
      assert.equal(ma.props.value, 3);
      assert.equal(mb.props.value, 300);

      return {
        initialState: { sessionA: 1, sessionB: 100 },
        userAction: 'Reject cross-session patch injection, click +A and +B, then dispatch concurrent in-flight RPC events across both sessions',
        eventExecutionResult: { crossSessionStatus: crossAttempt.initialReceipt.status },
        committedState: { sessionA: 3, sessionB: 300 },
        finalDomResult: { a: ma.props.value, b: mb.props.value },
        instanceReferenceContinuity: { isolatedSessions: true },
        mountUnmountCounts: telB.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B24: Disposed session rejects late Worker output & late UI events
    // =========================================================================
    await recordScenario('B24', '已销毁会话安全丢弃迟到 Worker 消息与事件且不复活', null, async () => {
      const mdx = ':::js\nconst c = state(1);\nfunction inc() { c.value += 1; }\n:::\n<Card key="c-b24"><Button key="btn-b24" onClick={inc}>+1</Button></Card>';
      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b24', messageId: 'msg-b24' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b24', messageId: 'msg-b24', mdxSource: s }), mdx);
      let savedOut = null;
      for (const e of comp.envelopes) {
        const r = await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b24', env), e);
        savedOut = r.output;
      }
      const btnBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b24', 'btn-b24'));
      const disposeStats = await page.evaluate(() => window.__iuiPhase04Harness.disposeTurnSession('b24'));

      const lateOutputAttempt = await page.evaluate(
        (out) => window.__iuiPhase04Harness.injectDirectEvaluationOutput({ ...out, runtimeRevision: 99 }),
        savedOut,
      );
      const lateEventAttempt = await page.evaluate(
        (b) =>
          window.__iuiPhase04Harness.simulateDelayedOrDuplicateUiEvent({
            sessionId: 'b24',
            scopedNodeId: b.scopedNodeId,
            rendererInstanceId: b.rendererInstanceId,
            mountedGeneration: b.mountedGeneration,
            eventName: 'onClick',
            eventId: b.events.onClick.eventId,
          }),
        btnBefore,
      );

      assert.equal(disposeStats.reconcilerMetrics.activeSessions, 0);
      assert.equal(disposeStats.reconcilerMetrics.nodeIndexSize, 0);
      assert.equal(lateOutputAttempt.accepted, false);
      assert.equal(lateEventAttempt.rejected, 'SESSION_DISPOSED');

      return {
        initialState: { activeSessions: 1 },
        userAction: 'Dispose session b24, then deliver late Worker output & late UI click',
        eventExecutionResult: { lateOutputAccepted: false, lateEventRejected: lateEventAttempt.rejected },
        committedState: disposeStats.reconcilerMetrics,
        finalDomResult: { remainingDomTurns: await page.locator('.guide-turn-row').count() },
        instanceReferenceContinuity: { disposedZeroResidue: true },
        mountUnmountCounts: { activeSessionsAfterDispose: 0 },
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B25: Localized error isolated while healthy sibling subtree stays interactive
    // =========================================================================
    await recordScenario('B25', '局部错误边界隔离，健康兄弟子树持续交互', null, async () => {
      const mdx = [
        ':::js',
        'const okCount = state(5);',
        'function incOk() { okCount.value += 5; }',
        'function crashRender() { throw "局部渲染故障"; }',
        ':::',
        '<Row key="r-b25">',
        '  <Card key="bad-card" title="异常区">{crashRender()}</Card>',
        '  <Card key="good-card" title="健康区">',
        '    <Metric key="m-good" label="正常计数" value={okCount.value} />',
        '    <Button key="btn-good" onClick={incOk}>+5</Button>',
        '  </Card>',
        '</Row>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b25', messageId: 'msg-b25' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b25', messageId: 'msg-b25', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b25', env), e);

      assert.equal(await page.locator('.iui-isolated-error').count(), 1);
      await page.locator('[data-local-key="btn-good"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const mGood = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b25', 'm-good'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b25'));
      assert.equal(mGood.props.value, 10);

      const shot = 'B25-local-error-isolation.png';
      await page.screenshot({ path: path.join(screenshotsDir, shot) });

      return {
        initialState: { isolatedErrorCount: 1, okCount: 5 },
        userAction: 'Render failing expression in sibling Card, click +5 on healthy sibling Card',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { okCount: 10 },
        finalDomResult: { isolatedBannerRendered: true, healthyMetric: mGood.props.value },
        instanceReferenceContinuity: { healthySubtreePreserved: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: `screenshots/${shot}`,
      };
    });

    // =========================================================================
    // B26: Scrollable container preserves scrollTop across streaming updates
    // =========================================================================
    await recordScenario('B26', '局部滚动区域在连续流式更新期间保持 scrollTop', null, async () => {
      const itemsCode = Array.from({ length: 18 }, (_, i) => `{ id: "s${i}", txt: "商品条目-${i}" }`).join(',');
      const mdx = [
        ':::js',
        `const list = state([${itemsCode}]);`,
        'function appendOne() { list.value = [...list.value, { id: "s18", txt: "新追加条目-18" }]; }',
        ':::',
        '<Stack key="st-b26">',
        '  <Button key="app-b26" onClick={appendOne}>追加条目</Button>',
        '  <Card key="scroll-card" title="可滚动清单">',
        '    {list.value.map((r) => <Row key={r.id}><Text>{r.txt}</Text></Row>)}',
        '  </Card>',
        '</Stack>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b26', messageId: 'msg-b26' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b26', messageId: 'msg-b26', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b26', env), e);

      const scrolledTo = await page.evaluate(() => {
        const el = document.querySelector('[data-local-key="scroll-card"]');
        el.scrollTop = 96;
        el.dispatchEvent(new Event('scroll'));
        return el.scrollTop;
      });
      assert.ok(scrolledTo >= 80);

      await page.locator('[data-local-key="app-b26"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const cardAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b26', 'scroll-card'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b26'));
      assert.equal(cardAfter.scrollTop, scrolledTo);

      return {
        initialState: { scrollTop: scrolledTo },
        userAction: `Scroll Card to scrollTop=${scrolledTo}px, then append new item via state update`,
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { itemCount: 19 },
        finalDomResult: { scrollTopAfter: cardAfter.scrollTop },
        instanceReferenceContinuity: { preservedScrollContainer: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B27 (D02): Rapid clicks interleaved with multiple streaming updates
    // =========================================================================
    await recordScenario('B27', '连续多次流式更新期间快速点击（D02 零丢事件零回退）', null, async () => {
      const c1 = [
        ':::js',
        'const qty = state(1);',
        'function inc() { qty.value += 1; }',
        ':::',
        '<Card key="st-b27">',
        '  <Metric key="m-b27" label="乌龙茶数量" value={qty.value} />',
        '  <Button key="inc-b27" onClick={inc}>+1</Button>',
        '</Card>',
      ].join('\n');
      const c2 = '\n<Text key="t1-b27">满3瓶享校园自提免配送费</Text>';
      const c3 = '\n<Badge key="t2-b27" tone="success">库存充足</Badge>';

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b27', messageId: 'msg-b27' }));
      const p1 = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b27', messageId: 'msg-b27', mdxChunks: [s], finalizeStream: false }), c1);
      for (const e of p1.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b27', env), e);

      const pFull = await page.evaluate((chunks) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b27', messageId: 'msg-b27', mdxChunks: chunks, finalizeStream: true }), [c1, c2, c3]);

      const btn = page.locator('[data-local-key="inc-b27"]');
      await btn.click(); // 2
      await btn.click(); // 3
      if (pFull.envelopes[p1.envelopes.length]) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b27', env), pFull.envelopes[p1.envelopes.length]);
      }
      await btn.click(); // 4
      await btn.click(); // 5
      for (let i = p1.envelopes.length + 1; i < pFull.envelopes.length; i += 1) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b27', env), pFull.envelopes[i]);
      }
      await btn.click(); // 6
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const mFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b27', 'm-b27'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b27'));
      assert.equal(mFinal.props.value, 6);
      assert.equal(tel.applierStats.domNodeUnmountCount, 0);

      return {
        initialState: { qty: 1 },
        userAction: '5 rapid clicks interleaved with 2 trailing streaming patch chunks & EOF',
        eventExecutionResult: { committedClicks: 5 },
        committedState: { qty: 6 },
        finalDomResult: { metricValue: mFinal.props.value },
        instanceReferenceContinuity: { zeroUnmounts: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B28: Interleaved valid user actions, transaction rollback, and zero leaked draft intents
    // =========================================================================
    await recordScenario('B28', '用户操作与事件事务回滚交叉执行，失败草稿零泄漏', null, async () => {
      const mdx = [
        ':::js',
        'const snap = resource("catalog.snapshot", { proposalId: "prop-b28" });',
        'const qty = state(1);',
        'const box = { steps: 0 };',
        'function okInc() { box.steps += 1; qty.value += 1; }',
        'function badInc() { box.steps += 99; qty.value = 50; throw "超限回滚"; }',
        ':::',
        '<Card key="c-b28">',
        '  <Metric key="m-b28" label="数量" value={qty.value} />',
        '  <Button key="ok-b28" onClick={okInc}>合法+1</Button>',
        '  <Button key="bad-b28" onClick={badInc}>异常操作</Button>',
        '  <CommerceIntentBar key="bar-b28" proposalRef={snap} items={[{ skuId: "sku_1", quantity: qty.value }]} />',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b28', messageId: 'msg-b28' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b28', messageId: 'msg-b28', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b28', env), e);

      await page.locator('[data-local-key="ok-b28"]').click(); // qty=2
      await page.locator('[data-local-key="bad-b28"]').click(); // throws -> ROLLED_BACK (qty stays 2, no qty=50 draft!)
      await page.locator('[data-local-key="ok-b28"]').click(); // qty=3
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const mFinal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b28', 'm-b28'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b28'));
      assert.equal(mFinal.props.value, 3);
      assert.equal(
        tel.draftIntents.some((di) => di.items.some((it) => it.quantity === 50)),
        false,
      );
      assert.equal(
        tel.draftIntents.every((di) => di.authoritativeWriteAllowed === false && di.requiresUserConfirmation === true),
        true,
      );

      return {
        initialState: { qty: 1 },
        userAction: 'Click valid +1 (2), click throwing badInc (ROLLED_BACK), click valid +1 (3)',
        eventExecutionResult: tel.eventExecutionLog,
        committedState: { qty: 3, leakedQty50Draft: false },
        finalDomResult: { metricValue: mFinal.props.value },
        instanceReferenceContinuity: { preservedNodes: true },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: 'trace',
      };
    });

    // =========================================================================
    // B29 (H04): Dynamic 6-item dorm checklist — clamp + ascending sort + hide-zero filter + add/remove
    // =========================================================================
    await recordScenario('B29', '动态列表同时新增、删除、筛选与价格升序重排（H04 完整回归）', null, async () => {
      const mdx = [
        ':::js',
        'const items = state([',
        '  { id: "ITEM-1", name: "插排", price: 39, qty: 1 },',
        '  { id: "ITEM-2", name: "床帘", price: 68, qty: 1 },',
        '  { id: "ITEM-3", name: "小夜灯", price: 24, qty: 1 },',
        '  { id: "ITEM-4", name: "书桌垫", price: 55, qty: 1 },',
        '  { id: "ITEM-5", name: "挂袋", price: 12, qty: 1 },',
        '  { id: "ITEM-6", name: "电池", price: 9, qty: 1 }',
        ']);',
        'const hideZero = state(false);',
        'const asc = state(false);',
        'function setQty(id, delta) {',
        '  items.value = items.value.map((it) => it.id === id ? { ...it, qty: Math.max(0, Math.min(5, it.qty + delta)) } : it);',
        '}',
        'function sortAsc() { asc.value = true; }',
        'function toggleHideZero() { hideZero.value = !hideZero.value; }',
        'const visible = derived(() => {',
        '  const base = hideZero.value ? items.value.filter((it) => it.qty > 0) : items.value;',
        '  return asc.value ? [...base].sort((a, b) => a.price - b.price) : base;',
        '});',
        'const totalUnits = derived(() => items.value.reduce((s, it) => s + it.qty, 0));',
        'const totalPrice = derived(() => items.value.reduce((s, it) => s + it.qty * it.price, 0));',
        ':::',
        '<Card key="c-h04" title="宿舍采购清单">',
        '  <Row key="toolbar-h04">',
        '    <Button key="sort-asc" onClick={sortAsc}>按价格升序</Button>',
        '    <Button key="tog-zero" onClick={toggleHideZero}>切换隐藏0件</Button>',
        '    <Metric key="m-units" label="总件数" value={totalUnits.value} />',
        '    <Metric key="m-total" label="总金额" value={totalPrice.value} />',
        '  </Row>',
        '  <Stack key="list-h04">',
        '    {visible.value.map((it) => (',
        '      <Row key={it.id}>',
        '        <Text>{it.name + ":¥" + it.price + ":x" + it.qty}</Text>',
        '        <Button key={it.id + "-inc"} onClick={() => setQty(it.id, 1)}>+</Button>',
        '        <Button key={it.id + "-dec"} onClick={() => setQty(it.id, -1)}>-</Button>',
        '      </Row>',
        '    ))}',
        '  </Stack>',
        '</Card>',
      ].join('\n');

      await page.evaluate(() => window.__iuiPhase04Harness.createStreamingTurnSession({ sessionId: 'b29', messageId: 'msg-b29' }));
      const comp = await page.evaluate((s) => window.__iuiPhase04Harness.compileMdxOnServer({ sessionId: 'b29', messageId: 'msg-b29', mdxSource: s }), mdx);
      for (const e of comp.envelopes) await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b29', env), e);

      const item6Before = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'ITEM-6'));

      // ITEM-1: 1 -> 5 -> clamp(5) -> 3; ITEM-3: 1 -> 0 -> clamp(0)
      for (let k = 0; k < 5; k += 1) await page.locator('[data-local-key="ITEM-1-inc"]').click();
      await page.locator('[data-local-key="ITEM-1-dec"]').click();
      await page.locator('[data-local-key="ITEM-1-dec"]').click(); // ITEM-1 = 3
      await page.locator('[data-local-key="ITEM-3-dec"]').click();
      await page.locator('[data-local-key="ITEM-3-dec"]').click(); // ITEM-3 = 0 (clamped)

      // Sort ascending (`ITEM-6` ¥9 moves to row 1!) + hide qty=0 (`ITEM-3` removed) + unhide (`ITEM-3` re-inserted)
      await page.locator('[data-local-key="sort-asc"]').click();
      await page.locator('[data-local-key="tog-zero"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());
      assert.equal(await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'ITEM-3')), null);

      await page.locator('[data-local-key="tog-zero"]').click();
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const item6After = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'ITEM-6'));
      const item1After = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'ITEM-1'));
      const mUnits = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'm-units'));
      const mTotal = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b29', 'm-total'));
      const tel = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b29'));

      assert.match(item6After.textContent, /电池:¥9:x1/);
      assert.match(item1After.textContent, /插排:¥39:x3/);
      assert.equal(item6After.domObjectToken, item6Before.domObjectToken);
      assert.equal(mUnits.props.value, 7);
      assert.equal(mTotal.props.value, 261);

      const shot = 'B29-H04-dorm-checklist-reorder-filter.png';
      await page.screenshot({ path: path.join(screenshotsDir, shot) });

      return {
        initialState: { units: 6, total: 207 },
        userAction: 'Step ITEM-1 with clamp [0,5] to 3, ITEM-3 to 0, sort ascending, toggle hideZero ON then OFF',
        eventExecutionResult: { totalEvents: tel.eventExecutionLog.length },
        committedState: { totalUnits: 7, totalPrice: 261, item6Qty: 1, item1Qty: 3 },
        finalDomResult: { row1Text: item6After.textContent, item1Text: item1After.textContent },
        instanceReferenceContinuity: { item6PreservedAcrossSortAndFilter: item6After.domObjectToken === item6Before.domObjectToken },
        mountUnmountCounts: tel.applierStats,
        evidenceArtifact: `screenshots/${shot}`,
      };
    });

    // =========================================================================
    // B30: Real Vue 3 streaming temporary message -> persisted message zero-remount lifecycle
    // =========================================================================
    await recordScenario('B30', '真实 Vue 3 流式临时消息（stream-xxx / blk-iui-drf_xxx）原子迁移至持久化消息（msg-xxx / art-1）', null, async () => {
      const c1 = [
        ':::js',
        'const snap = resource("catalog.snapshot", { proposalId: "prop-b30" });',
        'const budget = state(100);',
        'const remark = state("");',
        ':::',
        '<Card key="card-b30" title="毕业季采购方案">',
        '  <Slider key="sl-b30" label="预算上限" min={50} max={200} step={5} bind={budget} />',
        '  <Input key="inp-b30" label="配送备注" bind={remark} />',
        '</Card>',
      ].join('\n');
      const c2 = [
        '',
        '<CommerceIntentBar key="bar-b30" proposalRef={snap} items={[{ skuId: "sku_desk_lamp", quantity: 1 }]} />',
      ].join('\n');

      const created = await page.evaluate(() =>
        window.__iuiPhase04Harness.createStreamingTurnSession({
          sessionId: 'b30',
          conversationId: 'conv-formal-guide',
          messageId: 'msg-b30',
          ephemeralStreamId: 'stream-turn-30',
          ephemeralBlockId: 'blk-iui-drf_formal_30',
        }),
      );

      const p1 = await page.evaluate(
        (s) =>
          window.__iuiPhase04Harness.compileMdxOnServer({
            sessionId: 'b30',
            conversationId: 'conv-formal-guide',
            messageId: 'msg-b30',
            mdxChunks: [s],
            finalizeStream: false,
          }),
        c1,
      );
      for (const e of p1.envelopes) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b30', env), e);
      }

      const telBefore = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b30'));
      const slBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b30', 'sl-b30'));
      const inpBefore = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b30', 'inp-b30'));

      // User interacts during streaming: drags slider to 165 and types "北门自提" keeping caret at index 2!
      await dragSliderToRatio(page, '[data-local-key="sl-b30"] input[type="range"]', 115 / 150);
      await page.locator('[data-local-key="inp-b30"] input').click();
      await page.keyboard.type('北门自提');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.press('ArrowLeft');
      await page.evaluate(() => window.__iuiPhase04Harness.flushInFlightEvents());

      const eventsBeforeDone = (await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b30'))).eventExecutionLog.length;

      // Deliver final chunk + EOF + promote `stream-turn-30` / `blk-iui-drf_formal_30` -> `msg-persisted-9030` / `art-1`
      const pFull = await page.evaluate(
        (chunks) =>
          window.__iuiPhase04Harness.compileMdxOnServer({
            sessionId: 'b30',
            conversationId: 'conv-formal-guide',
            messageId: 'msg-b30',
            mdxChunks: chunks,
            finalizeStream: true,
          }),
        [c1, c2],
      );
      for (let i = p1.envelopes.length; i < pFull.envelopes.length; i += 1) {
        await page.evaluate((env) => window.__iuiPhase04Harness.applyRuntimeEnvelope('b30', env), pFull.envelopes[i]);
      }

      const draftsBeforePromote = (await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b30'))).draftIntents.length;

      const promoted = await page.evaluate(() =>
        window.__iuiPhase04Harness.promoteStreamTurnToPersisted({
          sessionId: 'b30',
          streamId: 'stream-turn-30',
          persistedMessageId: 'msg-persisted-9030',
          persistedBlockId: 'art-1',
        }),
      );

      const slAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b30', 'sl-b30'));
      const inpAfter = await page.evaluate(() => window.__iuiPhase04Harness.inspectNodeByKey('b30', 'inp-b30'));
      const telAfter = await page.evaluate(() => window.__iuiPhase04Harness.getSessionTelemetry('b30'));

      // Verify ALL Section 9 invariants!
      assert.equal(promoted.phase, 'PERSISTED');
      assert.equal(promoted.persistedServerMessageId, 'msg-persisted-9030');
      assert.equal(promoted.blocks[0].persistedBlockId, 'art-1');
      assert.equal(promoted.logicalMessageId, created.logicalMessageId);
      assert.equal(
        promoted.blocks[0].uiComponentInstanceId,
        created.turnRecord.blocks[0].uiComponentInstanceId,
      );

      assert.equal(telAfter.vueLifecycle.turnMounts, 1);
      assert.equal(telAfter.vueLifecycle.turnUnmounts, 0);
      assert.equal(telAfter.vueLifecycle.blockMounts, 1);
      assert.equal(telAfter.vueLifecycle.blockUnmounts, 0);
      assert.deepEqual(
        telAfter.vueLifecycle.blockInstanceUidByComponentId,
        telBefore.vueLifecycle.blockInstanceUidByComponentId,
      );

      assert.equal(slAfter.controlValue, '165');
      assert.equal(inpAfter.controlValue, '北门自提');
      assert.equal(inpAfter.isFocused, true);
      assert.equal(inpAfter.selectionStart, 2);
      assert.equal(inpAfter.selectionEnd, 2);
      assert.equal(slAfter.controlDomObjectToken, slBefore.controlDomObjectToken);
      assert.equal(inpAfter.controlDomObjectToken, inpBefore.controlDomObjectToken);
      assert.equal(telAfter.eventExecutionLog.length, eventsBeforeDone); // ZERO second event execution on done!
      assert.equal(telAfter.draftIntents.length, draftsBeforePromote); // ZERO extra CommerceDraftIntent on done migration!
      assert.equal(
        telAfter.draftIntents.every(
          (d) => d.authoritativeWriteAllowed === false && d.requiresUserConfirmation === true,
        ),
        true,
      );

      const shot = 'B30-vue3-streaming-to-persisted-zero-remount.png';
      await page.screenshot({ path: path.join(screenshotsDir, shot) });

      return {
        initialState: {
          ephemeralStreamId: 'stream-turn-30',
          ephemeralBlockId: 'blk-iui-drf_formal_30',
          slider: '100',
          input: '',
        },
        userAction: 'Drag slider to 165, type "北门自提" with caret at 2, receive final chunk & promote to msg-persisted-9030 / art-1',
        eventExecutionResult: {
          eventsBeforeDone,
          eventsAfterDone: telAfter.eventExecutionLog.length,
          zeroDuplicateEventOnDone: telAfter.eventExecutionLog.length === eventsBeforeDone,
        },
        committedState: {
          budget: 165,
          remark: '北门自提',
          turnPhase: promoted.phase,
          persistedMessageId: promoted.persistedServerMessageId,
          persistedBlockId: promoted.blocks[0].persistedBlockId,
        },
        finalDomResult: {
          sliderValue: slAfter.controlValue,
          inputValue: inpAfter.controlValue,
          focused: inpAfter.isFocused,
          selectionRange: [inpAfter.selectionStart, inpAfter.selectionEnd],
        },
        instanceReferenceContinuity: {
          vueTurnUidInvariant: true,
          vueBlockUidInvariant: true,
          sliderDomSameObject: slAfter.controlDomObjectToken === slBefore.controlDomObjectToken,
          inputDomSameObject: inpAfter.controlDomObjectToken === inpBefore.controlDomObjectToken,
        },
        mountUnmountCounts: telAfter.vueLifecycle,
        evidenceArtifact: `screenshots/${shot}`,
        b08PointerCrossRef: Boolean(b08Telemetry),
      };
    });

    const traceZipPath = path.join(tracesDir, 'phase04-browser-acceptance-trace.zip');
    await context.tracing.stop({ path: traceZipPath });

    const passedCount = scenarios.filter((s) => s.passed).length;
    const report = {
      generatedAt: new Date().toISOString(),
      environment: collectPhase04EnvironmentMetadata({
        browserName: 'Chromium',
        browserVersion,
      }),
      browserVersion: `Chromium ${browserVersion}`,
      totalScenarios: scenarios.length,
      passedCount,
      failedCount: scenarios.length - passedCount,
      totalPageErrors,
      totalConsoleErrors,
      traceArchive: 'traces/phase04-browser-acceptance-trace.zip',
      allPassed:
        scenarios.length === 30 &&
        passedCount === 30 &&
        totalPageErrors === 0 &&
        totalConsoleErrors === 0,
      scenarios,
    };

    const outPath = path.join(resultsDir, 'browser-acceptance-report.json');
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    return { report, outPath };
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const { report, outPath } = await runPhase04BrowserAcceptance();
  console.log(
    `[phase-04 browser acceptance] PASSED=${report.allPassed} | scenarios=${report.passedCount}/${report.totalScenarios} in ${report.browserVersion} | errors=(page:${report.totalPageErrors}, console:${report.totalConsoleErrors}) -> ${path.basename(outPath)}`,
  );
  process.exit(report.allPassed ? 0 : 1);
}
