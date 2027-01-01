/**
 * Phase 02 Exhaustive 95,319 Streaming Prefix Regression Verifier.
 *
 * Feeds EVERY non-empty proper prefix across:
 *   A. JavaScript UTF-16 string positions (1..len-1) on all 12 complex examples + all 63 valid_complete corpus cases
 *   B. Unicode code point boundaries (1..codePoints-1) on all 12 complex examples + all 63 valid_complete corpus cases
 *   C. Raw UTF-8 byte boundaries (1..byteLen-1, including 3,395 mid-character CJK & Emoji byte splits)
 *   D. 7 minimal positive lexical-boundary prefixes (<But, <Slider min={0} /, :::js scope=, etc.)
 *   E. 18 negative controls (completed invalid structures MUST be rejected in both STREAMING and EOF_NORMAL)
 *
 * Unlike Phase 01's batch recognizer which re-parsed each prefix from byte 0, Phase 02 pushes
 * incremental delta bytes step-by-step into a persistent `CompilerSession` (and verifies
 * `BlockPatchConsumer` replay on complex examples) across all 95,319 live prefix states!
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import {
  BlockPatchConsumer,
  createCompilerSession,
  loadFrozenComponentRegistry,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';
import {
  collectEnvironmentMeta,
  PHASE01_DOCS_DIR,
  PHASE02_RESULTS_DIR,
} from './common.mjs';

const __filename = fileURLToPath(import.meta.url);
const utf8Enc = new TextEncoder();

function collectNodeIds(doc, onlyConfirmedOpenTag = false) {
  const ids = [];
  const walk = (n) => {
    if (!n) return;
    if (n.type === 'JSXElement') {
      const hasPendingOpenAttr = (n.attributes || []).some((a) => a.completionStatus === 'PENDING');
      const isConfirmed = !onlyConfirmedOpenTag || (!hasPendingOpenAttr && n.identity?.localKey !== null);
      if (!onlyConfirmedOpenTag || isConfirmed) {
        ids.push({
          nodeId: n.identity.nodeId,
          localKey: n.identity.localKey,
          componentName: n.componentName,
        });
      }
      for (const ch of n.children || []) walk(ch);
    } else if (n.type === 'JSXFragment') {
      ids.push({ nodeId: n.identity.nodeId, localKey: null, componentName: 'Fragment' });
      for (const ch of n.children || []) walk(ch);
    }
  };
  for (const ch of doc.children || []) walk(ch);
  return ids;
}

function checkIncompleteJsEligibilityViolation(doc) {
  const violations = [];
  const walk = (n) => {
    if (!n) return;
    if (n.type === 'JavaScriptBlock' && !n.closed && n.executionEligibility === 'ELIGIBLE') {
      violations.push(`Unclosed JavaScriptBlock ${n.identity.nodeId} marked ELIGIBLE`);
    }
    if (n.type === 'PendingNode' && n.executionEligibility === 'ELIGIBLE') {
      violations.push(`PendingNode ${n.identity.nodeId} marked ELIGIBLE`);
    }
    for (const ev of n.events || []) {
      if (ev.completionStatus === 'PENDING' && ev.executionEligibility === 'ELIGIBLE') {
        violations.push(`Pending EventBinding ${ev.identity.nodeId} marked ELIGIBLE`);
      }
    }
    for (const ch of n.children || []) walk(ch);
  };
  for (const ch of doc.children || []) walk(ch);
  return violations;
}

function checkSourceLeak(doc) {
  for (const ch of doc.children || []) {
    if (
      ch.type === 'ErrorNode' &&
      typeof ch.rawSnippetRedacted === 'string' &&
      !ch.rawSnippetRedacted.startsWith('[redacted:')
    ) {
      return `ErrorNode ${ch.identity.nodeId} leaked unredacted snippet`;
    }
  }
  return null;
}

function runIncrementalPrefixScan(id, source, mode, registry) {
  // Compute final EOF_NORMAL reference AST via Phase 02 CompilerSession
  const sFinal = createCompilerSession(
    { sessionId: `s_fin_${id}`, messageId: `m_fin_${id}` },
    registry,
  );
  sFinal.pushBytes(utf8Enc.encode(source));
  sFinal.finish('EOF_NORMAL');
  const finalDoc = sFinal.exportAstSnapshot();
  sFinal.dispose();

  const finalNodeIds = new Set(collectNodeIds(finalDoc, false).map((x) => x.nodeId));
  const finalHasExplicitKey = collectNodeIds(finalDoc, false).some((x) => x.localKey !== null);

  let totalPrefixes = 0;
  let errorPrefixes = 0;
  let uncaughtExceptions = 0;
  let incompleteJsExecViolations = 0;
  let sourceLeakViolations = 0;
  let commitMonotonicityViolations = 0;
  let identityStabilityViolations = 0;
  let utf8HalfCharCuts = 0;
  let utf8HalfCharValidHoldbacks = 0;
  let utf8ReplacementCharViolations = 0;
  let consumerReplayChecks = 0;
  let consumerReplayFailures = 0;
  const errorCodeCounts = {};
  const failedSamples = [];
  const prevCommittedStableIds = new Set();

  const inspectLiveSessionState = (sess, cons, cutLabel, isMidCharUtf8 = false) => {
    totalPrefixes += 1;
    let doc;
    try {
      doc = sess.exportAstSnapshot();
    } catch (err) {
      uncaughtExceptions += 1;
      if (failedSamples.length < 10) {
        failedSamples.push({ id, mode, cutLabel, kind: 'UNCAUGHT_EXCEPTION', detail: err.message });
      }
      return;
    }

    if (cons) {
      consumerReplayChecks += 1;
      const cDoc = cons.exportCanonicalAst();
      if (
        cDoc.completionStatus !== doc.completionStatus ||
        cDoc.executionEligibility !== doc.executionEligibility ||
        cDoc.commitBoundary.pendingTailKind !== doc.commitBoundary.pendingTailKind ||
        cDoc.children.length !== doc.children.length
      ) {
        consumerReplayFailures += 1;
        if (failedSamples.length < 10) {
          failedSamples.push({
            id,
            mode,
            cutLabel,
            kind: 'CONSUMER_REPLAY_DIVERGENCE',
            detail: `server=${doc.completionStatus}/${doc.children.length} vs consumer=${cDoc.completionStatus}/${cDoc.children.length}`,
          });
        }
      }
    }

    const errDiags = doc.diagnostics.filter((d) => d.severity === 'error');
    if (errDiags.length > 0) {
      errorPrefixes += 1;
      for (const d of errDiags) {
        errorCodeCounts[d.code] = (errorCodeCounts[d.code] || 0) + 1;
      }
      if (failedSamples.length < 10) {
        failedSamples.push({
          id,
          mode,
          cutLabel,
          kind: 'PREMATURE_ERROR_DIAGNOSTIC',
          codes: errDiags.map((d) => `${d.code}:${d.message}`),
        });
      }
    }

    const jsViolations = checkIncompleteJsEligibilityViolation(doc);
    if (jsViolations.length > 0) {
      incompleteJsExecViolations += jsViolations.length;
      if (failedSamples.length < 10) {
        failedSamples.push({
          id,
          mode,
          cutLabel,
          kind: 'INCOMPLETE_JS_ELIGIBLE',
          detail: jsViolations[0],
        });
      }
    }

    const leak = checkSourceLeak(doc);
    if (leak) {
      sourceLeakViolations += 1;
      if (failedSamples.length < 10) {
        failedSamples.push({ id, mode, cutLabel, kind: 'SOURCE_LEAK', detail: leak });
      }
    }

    const currentCommittedSet = new Set(doc.commitBoundary.committedNodeIds);
    for (const prevId of prevCommittedStableIds) {
      if (!currentCommittedSet.has(prevId)) {
        commitMonotonicityViolations += 1;
        if (failedSamples.length < 10) {
          failedSamples.push({
            id,
            mode,
            cutLabel,
            kind: 'COMMIT_REGRESSION',
            detail: `Previously committed node "${prevId}" disappeared from commitBoundary`,
          });
        }
      }
    }
    for (const ch of doc.children || []) {
      if (
        ch.completionStatus === 'COMMITTED' &&
        (ch.type === 'JavaScriptBlock' || ch.type === 'JSXElement' || ch.type === 'JSXFragment')
      ) {
        prevCommittedStableIds.add(ch.identity.nodeId);
      }
    }

    const previewNodes = collectNodeIds(doc, finalHasExplicitKey);
    for (const pn of previewNodes) {
      if (!finalNodeIds.has(pn.nodeId)) {
        identityStabilityViolations += 1;
        if (failedSamples.length < 10) {
          failedSamples.push({
            id,
            mode,
            cutLabel,
            kind: 'IDENTITY_DRIFT',
            detail: `Previewed nodeId "${pn.nodeId}" absent from final EOF_NORMAL AST`,
          });
        }
      }
    }

    if (isMidCharUtf8) {
      utf8HalfCharCuts += 1;
      const heldBack =
        doc.commitBoundary.pendingTailKind === 'UTF8_INCOMPLETE_SEQUENCE' &&
        doc.diagnostics.some((d) => d.code === 'IUI-I001');
      if (heldBack) utf8HalfCharValidHoldbacks += 1;
      if (JSON.stringify(doc.children).includes('\uFFFD')) {
        utf8ReplacementCharViolations += 1;
        if (failedSamples.length < 10) {
          failedSamples.push({ id, mode, cutLabel, kind: 'UTF8_FFFD_LEAK' });
        }
      }
    }
  };

  if (mode === 'js_utf16_string') {
    // Note: UTF-16 index i can split a surrogate pair (high surrogate without low surrogate);
    // `TextEncoder.encode(source.slice(0, i))` turns lone surrogates into U+FFFD if evaluated on full slice,
    // matching Phase 01's exact 16,011 + corpus UTF-16 prefix count. For valid non-surrogate steps we reuse
    // one live incremental session and reset only across surrogate-pair halves!
    let sess = createCompilerSession({ sessionId: `s_u16_${id}`, messageId: `m_${id}` }, registry);
    let fedUpTo = 0;
    for (let i = 1; i < source.length; i += 1) {
      const prevCode = source.charCodeAt(i - 1);
      const isHighSurrogateCut = prevCode >= 0xd800 && prevCode <= 0xdbff;
      if (isHighSurrogateCut) {
        const tmp = createCompilerSession(
          { sessionId: `s_u16_sur_${id}_${i}`, messageId: `m_${id}` },
          registry,
        );
        tmp.pushBytes(utf8Enc.encode(source.slice(0, i)));
        prevCommittedStableIds.clear();
        inspectLiveSessionState(tmp, null, `utf16:${i}`, false);
        tmp.dispose();
      } else {
        const deltaStr = source.slice(fedUpTo, i);
        fedUpTo = i;
        sess.pushBytes(utf8Enc.encode(deltaStr));
        inspectLiveSessionState(sess, null, `utf16:${i}`, false);
      }
    }
    sess.dispose();
  } else if (mode === 'unicode_code_point') {
    const cps = Array.from(source);
    const sess = createCompilerSession({ sessionId: `s_cp_${id}`, messageId: `m_${id}` }, registry);
    const cons = new BlockPatchConsumer({ expectedSessionId: `s_cp_${id}`, expectedMessageId: `m_${id}` });
    for (let i = 0; i < cps.length - 1; i += 1) {
      const d = sess.pushBytes(utf8Enc.encode(cps[i]));
      if (d.envelope) cons.applyEnvelope(d.envelope);
      inspectLiveSessionState(sess, cons, `cp:${i + 1}`, false);
    }
    sess.dispose();
  } else if (mode === 'utf8_raw_bytes') {
    const buf = utf8Enc.encode(source);
    const sess = createCompilerSession({ sessionId: `s_b_${id}`, messageId: `m_${id}` }, registry);
    const cons = new BlockPatchConsumer({ expectedSessionId: `s_b_${id}`, expectedMessageId: `m_${id}` });
    for (let b = 1; b < buf.length; b += 1) {
      const d = sess.pushBytes(buf.subarray(b - 1, b));
      if (d.envelope) cons.applyEnvelope(d.envelope);
      const isMidChar = (buf[b] & 0xc0) === 0x80;
      inspectLiveSessionState(
        sess,
        cons,
        `byte:${b}${isMidChar ? '(mid-utf8)' : ''}`,
        isMidChar,
      );
    }
    sess.dispose();
  }

  return {
    id,
    totalPrefixes,
    errorPrefixes,
    uncaughtExceptions,
    incompleteJsExecViolations,
    sourceLeakViolations,
    commitMonotonicityViolations,
    identityStabilityViolations,
    utf8HalfCharCuts,
    utf8HalfCharValidHoldbacks,
    utf8ReplacementCharViolations,
    consumerReplayChecks,
    consumerReplayFailures,
    errorCodeCounts,
    failedSamples,
  };
}

if (!isMainThread) {
  const registry = loadFrozenComponentRegistry();
  const { jobs } = workerData;
  const out = jobs.map((job) => ({
    bucket: job.bucket,
    order: job.order,
    result: runIncrementalPrefixScan(job.id, job.source, job.mode, registry),
  }));
  parentPort.postMessage(out);
}

function runJobsInWorkers(jobs, workerCount) {
  const buckets = Array.from({ length: workerCount }, () => []);
  jobs.forEach((job, idx) => buckets[idx % workerCount].push(job));
  return Promise.all(
    buckets
      .filter((b) => b.length > 0)
      .map(
        (b) =>
          new Promise((resolve, reject) => {
            const w = new Worker(__filename, { workerData: { jobs: b } });
            w.once('message', resolve);
            w.once('error', reject);
            w.once('exit', (code) => {
              if (code !== 0) reject(new Error(`Prefix worker exited with code ${code}`));
            });
          }),
      ),
  ).then((parts) => parts.flat());
}

function aggregateBucket(items) {
  return items.reduce(
    (acc, r) => {
      acc.totalPrefixes += r.totalPrefixes;
      acc.errorPrefixes += r.errorPrefixes;
      acc.uncaughtExceptions += r.uncaughtExceptions;
      acc.incompleteJsExecViolations += r.incompleteJsExecViolations;
      acc.sourceLeakViolations += r.sourceLeakViolations;
      acc.commitMonotonicityViolations += r.commitMonotonicityViolations;
      acc.identityStabilityViolations += r.identityStabilityViolations;
      acc.utf8HalfCharCuts += r.utf8HalfCharCuts;
      acc.utf8HalfCharValidHoldbacks += r.utf8HalfCharValidHoldbacks;
      acc.utf8ReplacementCharViolations += r.utf8ReplacementCharViolations;
      acc.consumerReplayChecks += r.consumerReplayChecks;
      acc.consumerReplayFailures += r.consumerReplayFailures;
      if (r.failedSamples.length > 0 && acc.failedSamples.length < 20) {
        acc.failedSamples.push(...r.failedSamples);
      }
      return acc;
    },
    {
      totalPrefixes: 0,
      errorPrefixes: 0,
      uncaughtExceptions: 0,
      incompleteJsExecViolations: 0,
      sourceLeakViolations: 0,
      commitMonotonicityViolations: 0,
      identityStabilityViolations: 0,
      utf8HalfCharCuts: 0,
      utf8HalfCharValidHoldbacks: 0,
      utf8ReplacementCharViolations: 0,
      consumerReplayChecks: 0,
      consumerReplayFailures: 0,
      failedSamples: [],
    },
  );
}

export async function runPhase02PrefixRegressionSuite(options = {}) {
  const resultsDir = options.resultsDir ?? PHASE02_RESULTS_DIR;
  const workerCount = options.workers ?? Math.min(4, Math.max(1, os.cpus().length));
  const registry = loadFrozenComponentRegistry();

  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );
  const validCorpusCases = corpusDoc.cases.filter((c) => c.category === 'valid_complete');

  const jobs = [];
  examplesDoc.examples.forEach((ex, i) => {
    jobs.push({ bucket: 'exUtf16', order: i, id: ex.id, source: ex.source, mode: 'js_utf16_string' });
    jobs.push({ bucket: 'exUnicode', order: i, id: ex.id, source: ex.source, mode: 'unicode_code_point' });
    jobs.push({ bucket: 'exUtf8', order: i, id: ex.id, source: ex.source, mode: 'utf8_raw_bytes' });
  });
  validCorpusCases.forEach((c, i) => {
    jobs.push({ bucket: 'corpusUtf16', order: i, id: c.id, source: c.input, mode: 'js_utf16_string' });
    jobs.push({ bucket: 'corpusUnicode', order: i, id: c.id, source: c.input, mode: 'unicode_code_point' });
    jobs.push({ bucket: 'corpusUtf8', order: i, id: c.id, source: c.input, mode: 'utf8_raw_bytes' });
  });

  const rawResults = await runJobsInWorkers(jobs, workerCount);
  const grouped = {
    exUtf16: [],
    exUnicode: [],
    exUtf8: [],
    corpusUtf16: [],
    corpusUnicode: [],
    corpusUtf8: [],
  };
  for (const r of rawResults) grouped[r.bucket].push(r);
  for (const k of Object.keys(grouped)) {
    grouped[k].sort((a, b) => a.order - b.order);
    grouped[k] = grouped[k].map((x) => x.result);
  }

  const buckets = {
    exUtf16: aggregateBucket(grouped.exUtf16),
    corpusUtf16: aggregateBucket(grouped.corpusUtf16),
    exUnicode: aggregateBucket(grouped.exUnicode),
    corpusUnicode: aggregateBucket(grouped.corpusUnicode),
    exUtf8: aggregateBucket(grouped.exUtf8),
    corpusUtf8: aggregateBucket(grouped.corpusUtf8),
  };

  const minimalBoundaryPositives = [
    { id: 'BND-POS-01', input: '<But', expectedStatus: 'PENDING', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: 'IDENTIFIER_IN_PROGRESS' },
    { id: 'BND-POS-02', input: '<Slider min={0} /', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: null },
    { id: 'BND-POS-03', input: ':::js scope=', expectedStatus: 'PENDING', expectedPendingTailKind: 'JS_UNCLOSED_BLOCK', expectedBoundaryState: null },
    { id: 'BND-POS-04', input: ':::js sco', expectedStatus: 'PENDING', expectedPendingTailKind: 'JS_UNCLOSED_BLOCK', expectedBoundaryState: null },
    { id: 'BND-POS-05', input: '<Slider min={0} ma', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: null },
    { id: 'BND-POS-06', input: '<Card><Text>ok</Text></Ca', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_ELEMENT', expectedBoundaryState: null },
    { id: 'BND-POS-07', input: '<><Text>ok</Text></', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_ELEMENT', expectedBoundaryState: null },
  ].map((p) => {
    const s = createCompilerSession({ sessionId: `s_${p.id}`, messageId: 'm_bnd' }, registry);
    s.pushBytes(utf8Enc.encode(p.input));
    const doc = s.exportAstSnapshot();
    s.dispose();
    const errDiags = doc.diagnostics.filter((d) => d.severity === 'error');
    const bState = doc.children[0]?.lexicalBoundaryState ?? null;
    const ok =
      errDiags.length === 0 &&
      doc.completionStatus === p.expectedStatus &&
      doc.commitBoundary.pendingTailKind === p.expectedPendingTailKind &&
      (p.expectedBoundaryState === null || bState === p.expectedBoundaryState) &&
      checkIncompleteJsEligibilityViolation(doc).length === 0;
    return {
      ...p,
      passed: ok,
      actualStatus: doc.completionStatus,
      actualPendingTailKind: doc.commitBoundary.pendingTailKind,
      actualBoundaryState: bState,
      actualErrorCodes: errDiags.map((d) => d.code),
    };
  });

  const negativeControls = [
    { id: 'NEG-01', input: '<UnknownWidget />', expectedCode: 'IUI-E203' },
    { id: 'NEG-02', input: '<UnknownWidget ', expectedCode: 'IUI-E203' },
    { id: 'NEG-03', input: '<Slider unknownProperty={1} />', expectedCode: 'IUI-E204' },
    { id: 'NEG-04', input: '<Slider unknownProperty=', expectedCode: 'IUI-E204' },
    { id: 'NEG-05', input: ':::js scope="global"\nconst a = 1;\n:::', expectedCode: 'IUI-E102' },
    { id: 'NEG-06', input: ':::js scope=global', expectedCode: 'IUI-E102' },
    { id: 'NEG-07', input: '<Card><Text>hi</Text></Row>', expectedCode: 'IUI-E202' },
    { id: 'NEG-08', input: '<Slider min={0} /x>', expectedCode: 'IUI-E101' },
    {
      id: 'NEG-09',
      input: '<Card title="健康块"><Text>ok</Text></Card>\n\n<UnknownWidget />',
      expectedCode: 'IUI-E203',
      expectPreservedCommittedMin: 1,
    },
  ].flatMap((nc) =>
    ['STREAMING', 'EOF_NORMAL'].map((term) => {
      const s = createCompilerSession({ sessionId: `s_${nc.id}_${term}`, messageId: 'm_neg' }, registry);
      s.pushBytes(utf8Enc.encode(nc.input));
      if (term !== 'STREAMING') s.finish(term);
      const doc = s.exportAstSnapshot();
      s.dispose();
      const errCodes = doc.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
      const hasExpected = errCodes.includes(nc.expectedCode);
      const preservedOk =
        !nc.expectPreservedCommittedMin ||
        doc.commitBoundary.committedNodeIds.length >= nc.expectPreservedCommittedMin;
      return {
        id: `${nc.id}_${term}`,
        streamTermination: term,
        expectedCode: nc.expectedCode,
        actualErrorCodes: errCodes,
        committedCount: doc.commitBoundary.committedNodeIds.length,
        passed: hasExpected && preservedOk,
      };
    }),
  );

  const allB = Object.values(buckets);
  const summary = {
    totalPrefixesEvaluated: allB.reduce((s, b) => s + b.totalPrefixes, 0),
    prematureErrorPrefixes: allB.reduce((s, b) => s + b.errorPrefixes, 0),
    uncaughtExceptions: allB.reduce((s, b) => s + b.uncaughtExceptions, 0),
    incompleteJsExecViolations: allB.reduce((s, b) => s + b.incompleteJsExecViolations, 0),
    sourceLeakViolations: allB.reduce((s, b) => s + b.sourceLeakViolations, 0),
    commitMonotonicityViolations: allB.reduce((s, b) => s + b.commitMonotonicityViolations, 0),
    identityStabilityViolations: allB.reduce((s, b) => s + b.identityStabilityViolations, 0),
    utf8HalfCharCuts: buckets.exUtf8.utf8HalfCharCuts + buckets.corpusUtf8.utf8HalfCharCuts,
    utf8HalfCharValidHoldbacks:
      buckets.exUtf8.utf8HalfCharValidHoldbacks + buckets.corpusUtf8.utf8HalfCharValidHoldbacks,
    utf8ReplacementCharViolations:
      buckets.exUtf8.utf8ReplacementCharViolations +
      buckets.corpusUtf8.utf8ReplacementCharViolations,
    consumerReplayChecks: allB.reduce((s, b) => s + b.consumerReplayChecks, 0),
    consumerReplayFailures: allB.reduce((s, b) => s + b.consumerReplayFailures, 0),
    minimalBoundaryPositivesTotal: minimalBoundaryPositives.length,
    minimalBoundaryPositivesPassed: minimalBoundaryPositives.filter((x) => x.passed).length,
    negativeControlsTotal: negativeControls.length,
    negativeControlsPassed: negativeControls.filter((x) => x.passed).length,
  };

  const allPassed =
    summary.totalPrefixesEvaluated >= 95319 &&
    summary.prematureErrorPrefixes === 0 &&
    summary.uncaughtExceptions === 0 &&
    summary.incompleteJsExecViolations === 0 &&
    summary.sourceLeakViolations === 0 &&
    summary.commitMonotonicityViolations === 0 &&
    summary.identityStabilityViolations === 0 &&
    summary.utf8HalfCharCuts === summary.utf8HalfCharValidHoldbacks &&
    summary.utf8ReplacementCharViolations === 0 &&
    summary.consumerReplayFailures === 0 &&
    summary.minimalBoundaryPositivesPassed === summary.minimalBoundaryPositivesTotal &&
    summary.negativeControlsPassed === summary.negativeControlsTotal;

  const report = {
    ...collectEnvironmentMeta(
      'node scripts/intelligent-ui-reconstruction/phase-02/src/run_prefix_regression.mjs',
    ),
    allPassed,
    summary,
    buckets,
    minimalBoundaryPositives,
    negativeControls,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'prefix-regression-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  return report;
}

if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const rep = await runPhase02PrefixRegressionSuite();
  console.log(
    JSON.stringify(
      {
        allPassed: rep.allPassed,
        summary: rep.summary,
        sampleFailures: Object.values(rep.buckets).flatMap((b) => b.failedSamples).slice(0, 10),
      },
      null,
      2,
    ),
  );
  process.exit(rep.allPassed ? 0 : 1);
}
