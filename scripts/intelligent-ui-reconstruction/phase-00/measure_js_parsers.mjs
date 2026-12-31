/**
 * Real JS/TS Compiler, Parser, Reconciler & QuickJS-NG WASM Benchmark Driver for Phase 00 (P00-01..P00-06).
 *
 * Dynamically imports the ACTUAL modules from fixed Baseline A (genui-engine) and
 * Baselines B/C (@openuidev/lang-core + @openuidev/intelligent-ui-library) without modifying them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
function getArg(flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : '';
}

const baselineADir = getArg('--baseline-a');
const baselineCDir = getArg('--baseline-c');
const outFile = getArg('--out');

if (!baselineADir || !baselineCDir || !outFile) {
  console.error('Usage: node --import tsx measure_js_parsers.mjs --baseline-a <dir> --baseline-c <dir> --out <json>');
  process.exit(1);
}

const importFrom = (filePath) => import(pathToFileURL(filePath).href);

const genuiCompiler = await importFrom(path.join(baselineADir, 'genui-engine/compiler/index.ts'));
const genuiProtocol = await importFrom(path.join(baselineADir, 'genui-engine/protocol/index.ts'));
const genuiRuntime = await importFrom(path.join(baselineADir, 'genui-engine/runtime/quickjsSandbox.ts'));

const langCore = await importFrom(
  path.join(baselineCDir, 'frontend/node_modules/@openuidev/lang-core/dist/index.mjs'),
);
const iuiLibMod = await importFrom(
  path.join(baselineCDir, 'frontend/node_modules/@openuidev/intelligent-ui-library/dist/index.mjs'),
);

const openuiSchema = iuiLibMod.library.toJSONSchema();

function makeIdentity(instanceId = 'iui-bench-1') {
  return genuiProtocol.createStateIdentity({
    conversationId: 'conv-phase00',
    messageId: 'msg-phase00',
    instanceId,
  });
}

function chunkString(str, size) {
  const out = [];
  for (let i = 0; i < str.length; i += size) {
    out.push(str.slice(i, i + size));
  }
  return out;
}

// 1. P00-01 JS Layer: Direct multi-block behavior in Baseline A Compiler vs OpenUI StreamParser
function testP00_01_JsLayer() {
  const mdxMultiBlock = [
    '开头文字',
    '',
    '<Stack><Text value="A" /></Stack>',
    '',
    '中间文字',
    '',
    '<Stack><Text value="B" /></Stack>',
    '',
    '结尾文字',
  ].join('\n');

  const sessionA = new genuiCompiler.IncrementalCompilerSession(makeIdentity('p00-01-a'));
  let lastResA = null;
  for (const ch of chunkString(mdxMultiBlock, 7)) {
    lastResA = sessionA.pushChunk(ch, false);
  }
  lastResA = sessionA.pushChunk('', true);
  const blockCountA = sessionA.committedBlockCount;
  sessionA.dispose();

  const openuiMultiFence = [
    '开头文字',
    '```openui',
    'root = Col([Text("A")])',
    '```',
    '中间文字',
    '```openui',
    'root = Col([Text("B")])',
    '```',
    '结尾文字',
  ].join('\n');
  const sp = langCore.createStreamingParser(openuiSchema);
  let buf = '';
  for (const ch of chunkString(openuiMultiFence, 7)) {
    buf += ch;
    sp.set(buf, false);
  }
  const finalOpenUi = sp.set(buf, true);

  return {
    baselineACompilerDirectMdx: {
      supportsMultiBlockWithoutPythonFenceSplitter: blockCountA >= 5,
      committedBlocks: blockCountA,
      programBytes: Buffer.byteLength(lastResA.program.code, 'utf8'),
      note: 'CompilerSession supports interleaved blocks when fed raw MDX, but Mall Python SingleStreamInterleavedSplitter enforces a 1-block :::iui...:::end gate and IntelligentUiBlock hardcodes instanceId="iui-1".',
    },
    openuiLangCoreMultiFence: {
      rootType: finalOpenUi?.root?.type ?? null,
      statementCount: finalOpenUi?.meta?.statementCount ?? null,
      serializedRootJson: JSON.stringify(finalOpenUi?.root ?? null),
      firstBlockOverwrittenBySecondRoot:
        JSON.stringify(finalOpenUi?.root ?? null).includes('"B"') &&
        !JSON.stringify(finalOpenUi?.root ?? null).includes('"A"'),
      proseDroppedOutsideRoot:
        !JSON.stringify(finalOpenUi?.root ?? null).includes('开头文字') &&
        !JSON.stringify(finalOpenUi?.root ?? null).includes('中间文字'),
    },
  };
}

// 2. P00-02 JS Layer: Sub-line streaming without trailing newline
function testP00_02_JsLayer() {
  const sp = langCore.createStreamingParser(openuiSchema);
  const partialNoNl = 'root = Col([Text("NoNewlineYet")])';
  const resNoNl = sp.set(partialNoNl, false);

  const spTwoSameLine = langCore.createStreamingParser(openuiSchema);
  const resSameLine = spTwoSameLine.set('t1 = Text("One") root = Col([t1])', true);

  const sessionA = new genuiCompiler.IncrementalCompilerSession(makeIdentity('p00-02-a'));
  const resANoNl = sessionA.pushChunk('<Stack><Text>NoNewlineYet</Text>', false);
  sessionA.dispose();

  return {
    openuiLangCoreWithoutNewline: {
      input: partialNoNl,
      hasRootBeforeNewline: Boolean(resNoNl?.root),
      rootType: resNoNl?.root?.typeName ?? resNoNl?.root?.type ?? null,
      incompleteFlag: Boolean(resNoNl?.meta?.incomplete),
    },
    openuiTwoStatementsSameLineNoNewline: {
      input: 't1 = Text("One") root = Col([t1])',
      hasRoot: Boolean(resSameLine?.root),
      errors: (resSameLine?.meta?.errors ?? []).map((e) => e.message || String(e)),
    },
    baselineACompilerJsxWithoutNewline: {
      input: '<Stack><Text>NoNewlineYet</Text>',
      programEmittedBeforeNewline: Boolean(resANoNl?.program?.code?.includes('NoNewlineYet')),
      diagnostics: resANoNl.diagnostics.map((d) => d.code),
    },
  };
}

// 3. P00-03 JS Layer: First-frame candidates in OpenUI Lang-Core
async function testP00_03_JsLayer() {
  const probes = [
    { name: 'openui007_col_open', code: 'root = Col(' },
    { name: 'openui007_col_empty', code: 'root = Col([])' },
    { name: 'openui007_row_text_x', code: 'root = Row([Text("x")])' },
    { name: 'campus_col_open', code: 'root = Col(' },
    { name: 'campus_col_empty', code: 'root = Col([])' },
    { name: 'campus_row_text', code: 'root = Row([Text("x")])' },
  ];
  // Build a minimal campus-compatible library with Col, Row, Card, Stack, Text, Slider, Button
  const z = (await importFrom(path.join(baselineCDir, 'frontend/node_modules/zod/v4/index.js'))).z;
  const TextComp = langCore.defineComponent({
    name: 'Text',
    props: z.object({ text: z.string() }),
    description: 'Text',
    component: () => null,
  });
  const ColComp = langCore.defineComponent({
    name: 'Col',
    props: z.object({ children: z.array(z.any()) }),
    description: 'Col',
    component: () => null,
  });
  const RowComp = langCore.defineComponent({
    name: 'Row',
    props: z.object({ children: z.array(z.any()) }),
    description: 'Row',
    component: () => null,
  });
  const miniCampusLib = langCore.createLibrary({
    root: 'Col',
    components: [ColComp, RowComp, TextComp],
  });
  const campusSchema = miniCampusLib.toJSONSchema();

  const out = [];
  for (const p of probes) {
    const schema = p.name.startsWith('campus_') ? campusSchema : openuiSchema;
    const spStream = langCore.createStreamingParser(schema);
    const streamRes = spStream.set(p.code, false);
    const spFinal = langCore.createStreamingParser(schema);
    const finalRes = spFinal.set(p.code, true);
    out.push({
      probe: p.name,
      code: p.code,
      streamingRootNonNull: Boolean(streamRes?.root),
      streamingRootType: streamRes?.root?.type ?? null,
      streamingChildrenCount: Array.isArray(streamRes?.root?.props?.children)
        ? streamRes.root.props.children.length
        : null,
      finalRootNonNull: Boolean(finalRes?.root),
      finalErrorsCount: (finalRes?.meta?.errors ?? []).length,
    });
  }
  return out;
}

// 4. P00-04 Multi-Scale Benchmark: 1KB, 4KB, 16KB, 64KB, 256KB
function buildBaselineAPayload(targetBytes, openRoot = true) {
  const unit = '  <Row><Text value="商品条目测试数据行 Campus Item Price ¥19.90 Stock 32" /><Badge label="有货" /></Row>\n';
  if (openRoot) {
    let body = '<Stack>\n';
    while (Buffer.byteLength(body + '</Stack>\n', 'utf8') < targetBytes) {
      body += unit;
    }
    return body + '</Stack>\n';
  }
  let body = '';
  let idx = 0;
  while (Buffer.byteLength(body, 'utf8') < targetBytes) {
    idx += 1;
    body += `<Row key="r-${idx}"><Text value="独立关闭块条目 ${idx} Campus Item Price ¥19.90" /></Row>\n\n`;
  }
  return body;
}

function buildOpenUiPayload(targetBytes) {
  let refs = [];
  let lines = [];
  let idx = 0;
  while (Buffer.byteLength(lines.join('\n') + '\nroot = Col([' + refs.join(', ') + '])\n', 'utf8') < targetBytes) {
    idx += 1;
    const id = `item_${idx}`;
    refs.push(id);
    lines.push(`${id} = Row([Text("商品条目测试数据行 ${idx} Campus Item Price 19.90 Stock 32")])`);
  }
  return `root = Col([${refs.join(', ')}])\n` + lines.join('\n') + '\n';
}

async function testP00_04_Scaling() {
  const sizes = [
    { label: '1KB', bytes: 1024 },
    { label: '4KB', bytes: 4 * 1024 },
    { label: '16KB', bytes: 16 * 1024 },
    { label: '64KB', bytes: 64 * 1024 },
    { label: '256KB', bytes: 256 * 1024 },
  ];
  const chunkBytes = 256; // uniform 256-char network chunking across all 5 scales
  const baselineAOpenRootResults = [];
  const baselineAMultiBlockResults = [];
  const openUiResults = [];

  const qjsHost = await genuiRuntime.QuickJsSandboxHost.create({
    memoryLimitBytes: 64 * 1024 * 1024,
    cpuBudgetMs: 5000,
  });

  for (const s of sizes) {
    // 4A-1: Baseline A Open-Root JSX Streaming (<Stack>...\n</Stack>)
    const srcAOpen = buildBaselineAPayload(s.bytes, true);
    const chunksAOpen = chunkString(srcAOpen, chunkBytes);
    const sessionOpen = new genuiCompiler.IncrementalCompilerSession(
      makeIdentity(`scale-open-${s.label}`),
      { maxSourceBytes: 1024 * 1024, maxBlocks: 8192, compileTimeoutMs: 60000 },
    );
    if (global.gc) global.gc();
    const memBeforeA = process.memoryUsage().heapUsed;
    const t0A = performance.now();
    let maxChunkMsA = 0;
    let firstExceed500MsChunk = null;
    let timedOutAbort = false;
    let processedChunksA = 0;
    let lastCompileA = null;
    for (let i = 0; i < chunksAOpen.length; i++) {
      const c0 = performance.now();
      lastCompileA = sessionOpen.pushChunk(chunksAOpen[i], i === chunksAOpen.length - 1);
      const cMs = performance.now() - c0;
      if (cMs > maxChunkMsA) maxChunkMsA = cMs;
      if (cMs > 500 && firstExceed500MsChunk === null) firstExceed500MsChunk = i + 1;
      processedChunksA += 1;
      if (performance.now() - t0A > 12000 && i < chunksAOpen.length - 1) {
        timedOutAbort = true;
        break;
      }
    }
    const totalMsA = performance.now() - t0A;
    const memDeltaA = Math.max(0, process.memoryUsage().heapUsed - memBeforeA);
    const metricsA = sessionOpen.metrics;

    // Measure QuickJS + HostReconciler on final compiled program if completed
    let qjsExecMs = null;
    let reconcilerMs = null;
    if (!timedOutAbort && lastCompileA?.program?.code) {
      const idQ = makeIdentity(`qjs-${s.label}`);
      const tQ0 = performance.now();
      const qjsRes = qjsHost.loadProgram({
        ...lastCompileA.program,
        identity: idQ,
        completed: true,
      });
      qjsExecMs = Number((performance.now() - tQ0).toFixed(3));
      if (qjsRes?.ok && qjsRes.value?.tree) {
        const rec = new genuiProtocol.HostReconciler(idQ);
        const tR0 = performance.now();
        rec.applyInstruction(qjsRes.value);
        reconcilerMs = Number((performance.now() - tR0).toFixed(3));
      }
    }
    sessionOpen.dispose();

    baselineAOpenRootResults.push({
      scale: s.label,
      actualBytes: Buffer.byteLength(srcAOpen, 'utf8'),
      totalChunks: chunksAOpen.length,
      processedChunks: processedChunksA,
      abortedAt12sCap: timedOutAbort,
      totalCompileMs: Number(totalMsA.toFixed(2)),
      avgChunkMs: Number((totalMsA / processedChunksA).toFixed(3)),
      maxChunkMs: Number(maxChunkMsA.toFixed(3)),
      wouldFailDefault500msTimeoutAtChunk: firstExceed500MsChunk,
      exceedsDefault64KBProtocolMaxSourceBytes: Buffer.byteLength(srcAOpen, 'utf8') > 65536,
      totalReparsedChars: metricsA.totalReparsedChars,
      reparseAmplificationRatio: Number((metricsA.totalReparsedChars / Math.max(1, srcAOpen.length)).toFixed(2)),
      cumulativeFullProgramWireBytes: metricsA.totalFullWireBytes,
      cumulativeDeltaWireBytes: metricsA.totalDeltaWireBytes,
      heapDeltaBytes: memDeltaA,
      quickJsFinalExecMs: qjsExecMs,
      reconcilerApplyMs: reconcilerMs,
    });

    // 4A-2: Baseline A Closed Multi-Block JSX Streaming
    const srcAMulti = buildBaselineAPayload(s.bytes, false);
    const chunksAMulti = chunkString(srcAMulti, chunkBytes);
    const sessionMulti = new genuiCompiler.IncrementalCompilerSession(
      makeIdentity(`scale-multi-${s.label}`),
      { maxSourceBytes: 1024 * 1024, maxBlocks: 8192, compileTimeoutMs: 60000 },
    );
    const t0M = performance.now();
    let maxChunkMsM = 0;
    for (let i = 0; i < chunksAMulti.length; i++) {
      const c0 = performance.now();
      sessionMulti.pushChunk(chunksAMulti[i], i === chunksAMulti.length - 1);
      const cMs = performance.now() - c0;
      if (cMs > maxChunkMsM) maxChunkMsM = cMs;
    }
    const totalMsM = performance.now() - t0M;
    const metricsM = sessionMulti.metrics;
    sessionMulti.dispose();
    baselineAMultiBlockResults.push({
      scale: s.label,
      actualBytes: Buffer.byteLength(srcAMulti, 'utf8'),
      totalChunks: chunksAMulti.length,
      totalCompileMs: Number(totalMsM.toFixed(2)),
      avgChunkMs: Number((totalMsM / chunksAMulti.length).toFixed(3)),
      maxChunkMs: Number(maxChunkMsM.toFixed(3)),
      totalReparsedChars: metricsM.totalReparsedChars,
      cumulativeFullProgramWireBytes: metricsM.totalFullWireBytes,
      cumulativeDeltaWireBytes: metricsM.totalDeltaWireBytes,
    });

    // 4B: OpenUI Lang-Core Streaming Parser (Baselines B & C)
    const srcOpenUi = buildOpenUiPayload(s.bytes);
    const chunksOpenUi = chunkString(srcOpenUi, chunkBytes);
    const sp = langCore.createStreamingParser(openuiSchema);
    const memBeforeO = process.memoryUsage().heapUsed;
    const t0O = performance.now();
    let acc = '';
    let cumulativeInputCharsExamined = 0;
    let maxChunkMsO = 0;
    let finalResO = null;
    for (let i = 0; i < chunksOpenUi.length; i++) {
      acc += chunksOpenUi[i];
      cumulativeInputCharsExamined += acc.length; // sp.set() runs startsWith + preprocess(fullText) + buildResult
      const c0 = performance.now();
      finalResO = sp.set(acc, i === chunksOpenUi.length - 1);
      const cMs = performance.now() - c0;
      if (cMs > maxChunkMsO) maxChunkMsO = cMs;
    }
    const totalMsO = performance.now() - t0O;
    const memDeltaO = Math.max(0, process.memoryUsage().heapUsed - memBeforeO);
    openUiResults.push({
      scale: s.label,
      actualBytes: Buffer.byteLength(srcOpenUi, 'utf8'),
      totalChunks: chunksOpenUi.length,
      totalParseMs: Number(totalMsO.toFixed(2)),
      avgChunkMs: Number((totalMsO / chunksOpenUi.length).toFixed(3)),
      maxChunkMs: Number(maxChunkMsO.toFixed(3)),
      cumulativeBufferCharsScanned: cumulativeInputCharsExamined,
      scanAmplificationRatio: Number((cumulativeInputCharsExamined / Math.max(1, srcOpenUi.length)).toFixed(2)),
      statementCount: finalResO?.meta?.statementCount ?? null,
      heapDeltaBytes: memDeltaO,
    });
  }

  return {
    chunkSizeChars: chunkBytes,
    baselineA_openRootContainer: baselineAOpenRootResults,
    baselineA_closedMultiBlocks: baselineAMultiBlockResults,
    openUi_streamingParser: openUiResults,
  };
}

// 5. P00-06 Dynamic Logic Upper Bound: Positive & Negative Proofs
async function testP00_06_DynamicLogic() {
  const qjsHost = await genuiRuntime.QuickJsSandboxHost.create();

  // Proof 1: C01 Proportional 3-Slider Redistribution with Lock (Total = 200)
  const c01Mdx = `
:::js
const [s1, setS1] = useState(80);
const [s2, setS2] = useState(70);
const [s3, setS3] = useState(50);
const [lock2, setLock2] = useState(false);

function updateS1(nextVal) {
  const v1 = Math.max(0, Math.min(200, Number(nextVal)));
  if (lock2) {
    const rem = Math.max(0, 200 - v1 - s2);
    setS1(v1);
    setS3(rem);
  } else {
    const rem = Math.max(0, 200 - v1);
    const oldOther = s2 + s3;
    const next2 = oldOther > 0 ? Math.round((rem * s2) / oldOther) : Math.round(rem / 2);
    setS1(v1);
    setS2(next2);
    setS3(rem - next2);
  }
}
:::

<Stack>
  <Metric label="Total" value={String(s1 + s2 + s3)} />
  <Metric label="Summary" value={"S1=" + s1 + ",S2=" + s2 + ",S3=" + s3} />
  <Slider label="S1" min={0} max={200} step={1} value={s1} onChange={(v) => updateS1(v)} />
  <Switch label="LockS2" checked={lock2} onChange={(v) => setLock2(v)} />
</Stack>
`;
  const idC01 = makeIdentity('p00-06-c01');
  const sessC01 = new genuiCompiler.IncrementalCompilerSession(idC01);
  const compC01 = sessC01.pushChunk(c01Mdx, true);
  const inst0Res = qjsHost.loadProgram({ ...compC01.program, identity: idC01, completed: true });
  const inst0 = inst0Res.value;
  // Find Slider onChange eventId and dispatch two distinct inputs (110, then lock S2 and set 100)
  const findByType = (node, t, propLabel) => {
    if (!node) return null;
    const compName = String(node.component || node.type || '');
    if (
      compName.toLowerCase() === t.toLowerCase() &&
      (!propLabel || node.props?.label === propLabel)
    ) {
      return node;
    }
    for (const ch of node.children || []) {
      const f = findByType(ch, t, propLabel);
      if (f) return f;
    }
    return null;
  };
  const sliderNode = findByType(inst0?.tree, 'Slider');
  const inst1 = sliderNode
    ? qjsHost.dispatchEvent({
        protocolVersion: 'genui-proto/1.0.0',
        identity: idC01,
        programVersion: compC01.program.programVersion,
        eventId: sliderNode.events.onChange,
        eventSequence: 1,
        dispatchedAt: Date.now(),
        payload: 110,
      }).value
    : null;
  const switchNode = findByType(inst1?.tree, 'Switch');
  const inst2 = switchNode
    ? qjsHost.dispatchEvent({
        protocolVersion: 'genui-proto/1.0.0',
        identity: idC01,
        programVersion: compC01.program.programVersion,
        eventId: switchNode.events.onChange,
        eventSequence: 2,
        dispatchedAt: Date.now(),
        payload: true,
      }).value
    : null;
  const sliderNode2 = findByType(inst2?.tree, 'Slider');
  const inst3 = sliderNode2
    ? qjsHost.dispatchEvent({
        protocolVersion: 'genui-proto/1.0.0',
        identity: idC01,
        programVersion: compC01.program.programVersion,
        eventId: sliderNode2.events.onChange,
        eventSequence: 3,
        dispatchedAt: Date.now(),
        payload: 100,
      }).value
    : null;
  const textAfter = findByType(inst3?.tree, 'Metric', 'Summary')?.props?.value ?? null;
  sessC01.dispose();

  // Counterexample in Baseline A: Unkeyed .map() ID/state collision
  const unkeyedMapMdx = `
:::js
const items = [{ name: "A" }, { name: "B" }];
:::
<Stack>
  {items.map((it) => <Button label={it.name} />)}
</Stack>
`;
  const idMap = makeIdentity('p00-06-map');
  const sessMap = new genuiCompiler.IncrementalCompilerSession(idMap);
  const compMap = sessMap.pushChunk(unkeyedMapMdx, true);
  const instMap = qjsHost.loadProgram({ ...compMap.program, identity: idMap, completed: true }).value;
  const childIds = (instMap?.tree?.children || []).map((c) => c.id);
  sessMap.dispose();

  // Counterexamples in OpenUI Lang:
  // 1) Attempting function/loop definition or Slider onChange callback
  const openUiSliderSchema = openuiSchema.$defs?.Slider;
  const spFnAttempt = langCore.createParser(openuiSchema);
  const fnParseRes = spFnAttempt.parse(
    'updateS1 = (v) => v + 1\nroot = Col([Slider($s1, 0, 200, 10, "Budget")])',
  );
  // 2) Attempting dynamic @Set target inside @Each
  const dynSetRes = spFnAttempt.parse(
    '$q1 = 1\nrows = [{ label: "Water", target: $q1 }]\nroot = Col([@Each(rows, "r", Button(r.label, Action([@Set(r.target, 2)])))])',
  );
  // 3) Positive OpenUI Pratt expression + @Filter + @Count
  const posOpenUiRes = spFnAttempt.parse(
    '$minRating = 4.8\nrows = [{ name: "Oolong", price: 5.5, rating: 4.8 }, { name: "Tea", price: 4.5, rating: 4.6 }]\nfiltered = @Filter(rows, "rating", ">=", $minRating)\nroot = Col([Text("Matched: " + @Count(filtered))])',
  );

  return {
    baselineA_QuickJs_C01_ProportionalLockSliders: {
      supported: textAfter === 'S1=100,S2=53,S3=47',
      initialSummary: 'S1=80,S2=70,S3=50',
      afterSet110ThenLockS2ThenSet100: textAfter,
      invariantSumEquals200: textAfter === 'S1=100,S2=53,S3=47',
    },
    baselineA_UnkeyedMapIdCollisionDefect: {
      childNodeIds: childIds,
      hasDuplicateOrShiftedIdRisk: new Set(childIds).size !== childIds.length || childIds.some((id) => id.includes('#')),
    },
    openUi_SliderSchemaProps: {
      allowedProps: Object.keys(openUiSliderSchema?.properties ?? {}),
      hasOnChangeActionCallbackProp: Boolean(openUiSliderSchema?.properties?.onChange || openUiSliderSchema?.properties?.action),
    },
    openUi_CustomFunctionParseAttempt: {
      rootNullOrErrors: !fnParseRes.root || (fnParseRes.meta?.errors?.length ?? 0) > 0,
      errors: (fnParseRes.meta?.errors ?? []).map((e) => e.message),
    },
    openUi_DynamicSetInsideEachAttempt: {
      errors: (dynSetRes.meta?.errors ?? []).map((e) => e.message),
      rootJson: JSON.stringify(dynSetRes.root),
    },
    openUi_PositiveDeclarativeFilterCount: {
      parsedCleanly: Boolean(posOpenUiRes.root) && (posOpenUiRes.meta?.errors?.length ?? 0) === 0,
      statementCount: posOpenUiRes.meta?.statementCount ?? 0,
    },
  };
}

const payload = {
  executedAtUtc: new Date().toISOString(),
  p00_01_js: testP00_01_JsLayer(),
  p00_02_js: testP00_02_JsLayer(),
  p00_03_js: await testP00_03_JsLayer(),
  p00_04_scaling_js: await testP00_04_Scaling(),
  p00_06_dynamic_logic: await testP00_06_DynamicLogic(),
};

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
console.log('[OK] JS parser/compiler/QuickJS benchmarks written to', outFile);
