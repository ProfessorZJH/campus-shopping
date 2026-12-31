/**
 * Exhaustive Valid Streaming Prefix Verification Suite for Phase 01 R1 (P01-01 + Section 7).
 *
 * Tests EVERY non-empty proper prefix across:
 *   A. JavaScript UTF-16 string positions (1..len-1):
 *      - All 12 complex examples (exact 16,011 prefixes matching independent review baseline)
 *      - All 63 valid_complete conformance corpus cases
 *   B. Unicode code point boundaries (1..codePoints-1):
 *      - All 12 complex examples + all 63 valid_complete corpus cases
 *   C. Raw UTF-8 byte boundaries (1..byteLen-1, including mid-character Chinese & Emoji splits):
 *      - All 12 complex examples + all 63 valid_complete corpus cases
 *   D. Minimal positive streaming boundary state assertions
 *   E. Negative controls (completed invalid inputs MUST still be rejected in STREAMING and EOF_NORMAL)
 *
 * Uses Node worker_threads (default 4 workers) purely to parallelize independent source items
 * with 100% identical deterministic prefix evaluation (zero sampling, zero skipped prefixes).
 * Strictly offline, non-executing (zero eval / Function / VM).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import { analyzeDocument } from './static_analyzer.mjs';
import { buildReportMeta, PHASE01_DOCS_DIR, RESULTS_DIR } from './report_meta.mjs';

const __filename = fileURLToPath(import.meta.url);

// Historical pre-fix baseline counts recorded on review baseline commit bddba1a3
const BASELINE_EX_PREMATURE_ERRORS = {
  totalPrefixes: 16011,
  errorPrefixes: 425,
  byCode: { 'IUI-E203': 382, 'IUI-E101': 42, 'IUI-E102': 1 },
  byCodeDiagInstances: { 'IUI-E203': 402, 'IUI-E101': 42, 'IUI-E102': 1 },
  byExample: {
    EX01: 0,
    EX02: 38,
    EX03: 23,
    EX04: 55,
    EX05: 38,
    EX06: 26,
    EX07: 30,
    EX08: 74,
    EX09: 49,
    EX10: 19,
    EX11: 0,
    EX12: 73,
  },
};

function collectNodeIds(doc, onlyConfirmedOpenTag = false) {
  const ids = [];
  const walk = (n) => {
    if (!n) return;
    if (n.type === 'JSXElement') {
      const hasPendingOpenAttr = (n.attributes || []).some((a) => a.completionStatus === 'PENDING');
      const isConfirmed = !onlyConfirmedOpenTag || (!hasPendingOpenAttr && n.identity?.localKey !== null);
      if (!onlyConfirmedOpenTag || isConfirmed) {
        ids.push({ nodeId: n.identity.nodeId, localKey: n.identity.localKey, componentName: n.componentName });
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

function collectFinalNodeIdSet(finalDoc) {
  return new Set(collectNodeIds(finalDoc, false).map((x) => x.nodeId));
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
    if (ch.type === 'ErrorNode' && typeof ch.rawSnippetRedacted === 'string' && !ch.rawSnippetRedacted.startsWith('[redacted:')) {
      return `ErrorNode ${ch.identity.nodeId} leaked unredacted snippet`;
    }
  }
  return null;
}

function runPrefixScanForSource(id, source, mode) {
  const finalDoc = analyzeDocument(source, { streamTermination: 'EOF_NORMAL' });
  const finalNodeIds = collectFinalNodeIdSet(finalDoc);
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
  const errorCodeCounts = {};
  const failedSamples = [];
  const prevCommittedStableIds = new Set();

  const evaluatePrefix = (inputChunk, cutLabel) => {
    totalPrefixes += 1;
    let doc;
    try {
      doc = analyzeDocument(inputChunk, { streamTermination: 'STREAMING' });
    } catch (err) {
      uncaughtExceptions += 1;
      if (failedSamples.length < 10) {
        failedSamples.push({ id, mode, cutLabel, kind: 'UNCAUGHT_EXCEPTION', detail: err.message });
      }
      return null;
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
        failedSamples.push({ id, mode, cutLabel, kind: 'INCOMPLETE_JS_ELIGIBLE', detail: jsViolations[0] });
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
      if (ch.completionStatus === 'COMMITTED' && (ch.type === 'JavaScriptBlock' || ch.type === 'JSXElement' || ch.type === 'JSXFragment')) {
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

    return doc;
  };

  if (mode === 'js_utf16_string') {
    for (let i = 1; i < source.length; i += 1) {
      evaluatePrefix(source.slice(0, i), `utf16:${i}`);
    }
  } else if (mode === 'unicode_code_point') {
    const cps = Array.from(source);
    let prefix = '';
    for (let i = 0; i < cps.length - 1; i += 1) {
      prefix += cps[i];
      evaluatePrefix(prefix, `cp:${i + 1}`);
    }
  } else if (mode === 'utf8_raw_bytes') {
    const buf = Buffer.from(source, 'utf8');
    for (let b = 1; b < buf.length; b += 1) {
      const slice = new Uint8Array(buf.buffer, buf.byteOffset, b);
      const isMidChar = (buf[b] & 0xc0) === 0x80;
      const doc = evaluatePrefix([slice], `byte:${b}${isMidChar ? '(mid-utf8)' : ''}`);
      if (isMidChar && doc) {
        utf8HalfCharCuts += 1;
        const heldBack =
          doc.commitBoundary.pendingTailKind === 'UTF8_INCOMPLETE_SEQUENCE' &&
          doc.diagnostics.some((d) => d.code === 'IUI-I001');
        if (heldBack) utf8HalfCharValidHoldbacks += 1;
        const serialized = JSON.stringify(doc.children);
        if (serialized.includes('\uFFFD')) {
          utf8ReplacementCharViolations += 1;
          if (failedSamples.length < 10) {
            failedSamples.push({ id, mode, cutLabel: `byte:${b}`, kind: 'UTF8_FFFD_LEAK' });
          }
        }
      }
    }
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
    errorCodeCounts,
    failedSamples,
  };
}

// Worker entrypoint for parallel scanning of independent tasks
if (!isMainThread) {
  const { jobs } = workerData;
  const out = jobs.map((j) => ({
    bucket: j.bucket,
    order: j.order,
    result: runPrefixScanForSource(j.id, j.source, j.mode),
  }));
  parentPort.postMessage(out);
}

function aggregateScanResults(perItem) {
  const agg = {
    sourceCount: perItem.length,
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
    errorCodeCounts: {},
    failedSamples: [],
  };
  for (const r of perItem) {
    agg.totalPrefixes += r.totalPrefixes;
    agg.errorPrefixes += r.errorPrefixes;
    agg.uncaughtExceptions += r.uncaughtExceptions;
    agg.incompleteJsExecViolations += r.incompleteJsExecViolations;
    agg.sourceLeakViolations += r.sourceLeakViolations;
    agg.commitMonotonicityViolations += r.commitMonotonicityViolations;
    agg.identityStabilityViolations += r.identityStabilityViolations;
    agg.utf8HalfCharCuts += r.utf8HalfCharCuts;
    agg.utf8HalfCharValidHoldbacks += r.utf8HalfCharValidHoldbacks;
    agg.utf8ReplacementCharViolations += r.utf8ReplacementCharViolations;
    for (const [k, v] of Object.entries(r.errorCodeCounts)) {
      agg.errorCodeCounts[k] = (agg.errorCodeCounts[k] || 0) + v;
    }
    if (agg.failedSamples.length < 30) {
      agg.failedSamples.push(...r.failedSamples.slice(0, 30 - agg.failedSamples.length));
    }
  }
  return agg;
}

async function runJobsInWorkers(jobs, workerCount) {
  if (workerCount <= 1 || jobs.length <= 4) {
    return jobs.map((j) => ({ bucket: j.bucket, order: j.order, result: runPrefixScanForSource(j.id, j.source, j.mode) }));
  }
  // Balance workloads by source length (longest-processing-time-first bin packing)
  const buckets = Array.from({ length: workerCount }, () => ({ load: 0, jobs: [] }));
  const sorted = [...jobs].sort((a, b) => b.source.length - a.source.length);
  for (const job of sorted) {
    buckets.sort((a, b) => a.load - b.load);
    buckets[0].jobs.push(job);
    buckets[0].load += job.source.length;
  }

  const promises = buckets
    .filter((b) => b.jobs.length > 0)
    .map(
      (b) =>
        new Promise((resolve, reject) => {
          const w = new Worker(__filename, { workerData: { jobs: b.jobs } });
          w.on('message', (msg) => resolve(msg));
          w.on('error', reject);
          w.on('exit', (code) => {
            if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
          });
        }),
    );

  const chunks = await Promise.all(promises);
  return chunks.flat();
}

export async function runExhaustivePrefixSuite(options = {}) {
  const corpusPath =
    options.corpusPath || path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json');
  const resultsDir = options.resultsDir || RESULTS_DIR;
  const workerCount = options.workers || Math.min(4, Math.max(1, os.cpus().length));

  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const corpusDoc = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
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
  for (const key of Object.keys(grouped)) {
    grouped[key].sort((a, b) => a.order - b.order);
    grouped[key] = grouped[key].map((x) => x.result);
  }

  const aggExUtf16 = aggregateScanResults(grouped.exUtf16);
  const aggCorpusUtf16 = aggregateScanResults(grouped.corpusUtf16);
  const aggExUnicode = aggregateScanResults(grouped.exUnicode);
  const aggCorpusUnicode = aggregateScanResults(grouped.corpusUnicode);
  const aggExUtf8 = aggregateScanResults(grouped.exUtf8);
  const aggCorpusUtf8 = aggregateScanResults(grouped.corpusUtf8);

  const minimalBoundaryPositives = [
    { id: 'BND-POS-01', input: '<But', expectedStatus: 'PENDING', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: 'IDENTIFIER_IN_PROGRESS' },
    { id: 'BND-POS-02', input: '<Slider min={0} /', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: null },
    { id: 'BND-POS-03', input: ':::js scope=', expectedStatus: 'PENDING', expectedPendingTailKind: 'JS_UNCLOSED_BLOCK', expectedBoundaryState: null },
    { id: 'BND-POS-04', input: ':::js sco', expectedStatus: 'PENDING', expectedPendingTailKind: 'JS_UNCLOSED_BLOCK', expectedBoundaryState: null },
    { id: 'BND-POS-05', input: '<Slider min={0} ma', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_OPEN_TAG', expectedBoundaryState: null },
    { id: 'BND-POS-06', input: '<Card><Text>ok</Text></Ca', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_ELEMENT', expectedBoundaryState: null },
    { id: 'BND-POS-07', input: '<><Text>ok</Text></', expectedStatus: 'PREVIEWABLE', expectedPendingTailKind: 'JSX_UNCLOSED_ELEMENT', expectedBoundaryState: null },
  ].map((p) => {
    const doc = analyzeDocument(p.input, { streamTermination: 'STREAMING' });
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
    { id: 'NEG-01', description: 'Completed unknown component self-closing', input: '<UnknownWidget />', expectedCode: 'IUI-E203' },
    { id: 'NEG-02', description: 'Completed unknown component delimited by whitespace while streaming', input: '<UnknownWidget ', expectedCode: 'IUI-E203' },
    { id: 'NEG-03', description: 'Completed unknown property on valid component', input: '<Slider unknownProperty={1} />', expectedCode: 'IUI-E204' },
    { id: 'NEG-04', description: 'Completed unknown property delimited by "=" while streaming', input: '<Slider unknownProperty=', expectedCode: 'IUI-E204' },
    { id: 'NEG-05', description: 'Completed invalid :::js scope attribute value', input: ':::js scope="global"\nconst a = 1;\n:::', expectedCode: 'IUI-E102' },
    { id: 'NEG-06', description: 'Invalid unquoted :::js scope attribute', input: ':::js scope=global', expectedCode: 'IUI-E102' },
    { id: 'NEG-07', description: 'Completed mismatched closing tag', input: '<Card><Text>hi</Text></Row>', expectedCode: 'IUI-E202' },
    { id: 'NEG-08', description: 'Invalid character after "/" in JSX open tag (not EOF)', input: '<Slider min={0} /x>', expectedCode: 'IUI-E101' },
    {
      id: 'NEG-09',
      description: 'Valid Block 1 committed + invalid Block 2 rejected (preserves healthy Block 1)',
      input: '<Card title="健康块"><Text>ok</Text></Card>\n\n<UnknownWidget />',
      expectedCode: 'IUI-E203',
      expectPreservedCommittedMin: 1,
    },
  ].flatMap((nc) =>
    ['STREAMING', 'EOF_NORMAL'].map((term) => {
      const doc = analyzeDocument(nc.input, { streamTermination: term });
      const errCodes = doc.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
      const hasExpected = errCodes.includes(nc.expectedCode);
      const preservedOk =
        !nc.expectPreservedCommittedMin ||
        doc.commitBoundary.committedNodeIds.length >= nc.expectPreservedCommittedMin;
      return {
        id: `${nc.id}_${term}`,
        description: `${nc.description} [${term}]`,
        input: nc.input,
        streamTermination: term,
        expectedCode: nc.expectedCode,
        actualErrorCodes: errCodes,
        actualStatus: doc.completionStatus,
        committedCount: doc.commitBoundary.committedNodeIds.length,
        passed: hasExpected && preservedOk,
      };
    }),
  );

  const allBuckets = [aggExUtf16, aggCorpusUtf16, aggExUnicode, aggCorpusUnicode, aggExUtf8, aggCorpusUtf8];
  const totalAllPrefixes = allBuckets.reduce((s, b) => s + b.totalPrefixes, 0);
  const totalErrorPrefixes = allBuckets.reduce((s, b) => s + b.errorPrefixes, 0);
  const totalExceptions = allBuckets.reduce((s, b) => s + b.uncaughtExceptions, 0);
  const totalJsExecViolations = allBuckets.reduce((s, b) => s + b.incompleteJsExecViolations, 0);
  const totalLeakViolations = allBuckets.reduce((s, b) => s + b.sourceLeakViolations, 0);
  const totalCommitRegressions = allBuckets.reduce((s, b) => s + b.commitMonotonicityViolations, 0);
  const totalIdentityDrifts = allBuckets.reduce((s, b) => s + b.identityStabilityViolations, 0);
  const totalUtf8HalfCharCuts = aggExUtf8.utf8HalfCharCuts + aggCorpusUtf8.utf8HalfCharCuts;
  const totalUtf8ValidHoldbacks = aggExUtf8.utf8HalfCharValidHoldbacks + aggCorpusUtf8.utf8HalfCharValidHoldbacks;
  const totalUtf8FffdLeaks = aggExUtf8.utf8ReplacementCharViolations + aggCorpusUtf8.utf8ReplacementCharViolations;
  const negFailed = negativeControls.filter((x) => !x.passed);
  const posFailed = minimalBoundaryPositives.filter((x) => !x.passed);

  const allPassed =
    totalErrorPrefixes === 0 &&
    totalExceptions === 0 &&
    totalJsExecViolations === 0 &&
    totalLeakViolations === 0 &&
    totalCommitRegressions === 0 &&
    totalIdentityDrifts === 0 &&
    totalUtf8FffdLeaks === 0 &&
    totalUtf8HalfCharCuts === totalUtf8ValidHoldbacks &&
    negFailed.length === 0 &&
    posFailed.length === 0;

  const perExampleAfter = {};
  for (const r of grouped.exUtf16) {
    perExampleAfter[r.id] = {
      totalPrefixes: r.totalPrefixes,
      beforeErrors: BASELINE_EX_PREMATURE_ERRORS.byExample[r.id] ?? 0,
      afterErrors: r.errorPrefixes,
    };
  }

  const report = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_exhaustive_prefix_tests.mjs'),
    reportKind: 'exhaustive-valid-prefix-tests',
    allPassed,
    scopeNotice:
      'Proves intermediate streaming prefix correctness, lexical boundary confirmation, UTF-8 byte holdback, and negative rejection on the Phase 01 offline reference recognizer ONLY. Does NOT claim Phase 02 O(delta-n) incremental compiler performance or Phase 04 browser DOM state preservation.',
    sampleCounts: {
      totalPrefixesEvaluatedAcrossABC: totalAllPrefixes,
      A_jsUtf16_examples12: aggExUtf16.totalPrefixes,
      A_jsUtf16_validCorpus63: aggCorpusUtf16.totalPrefixes,
      B_unicodeCodePoint_examples12: aggExUnicode.totalPrefixes,
      B_unicodeCodePoint_validCorpus63: aggCorpusUnicode.totalPrefixes,
      C_utf8RawBytes_examples12: aggExUtf8.totalPrefixes,
      C_utf8RawBytes_validCorpus63: aggCorpusUtf8.totalPrefixes,
      D_minimalBoundaryPositives: minimalBoundaryPositives.length,
      E_negativeControlChecks: negativeControls.length,
      skipped: 0,
    },
    beforeAfterComparison: {
      examples12JsUtf16: {
        totalPrefixes: aggExUtf16.totalPrefixes,
        beforePrematureErrorPrefixes: BASELINE_EX_PREMATURE_ERRORS.errorPrefixes,
        afterPrematureErrorPrefixes: aggExUtf16.errorPrefixes,
        beforeByCode: BASELINE_EX_PREMATURE_ERRORS.byCode,
        beforeByCodeDiagInstances: BASELINE_EX_PREMATURE_ERRORS.byCodeDiagInstances,
        afterByCode: aggExUtf16.errorCodeCounts,
        perExample: perExampleAfter,
      },
    },
    streamingCredibilityDimensions: {
      A_finalInputEquivalence:
        'Verified separately in node_validation_report.json (12 examples x 5 chunkings = 60 runs + 126 corpus x 5 chunkings = 630 runs); proves byte-decoding & final canonical AST invariance ONLY.',
      B_intermediatePrefixSemanticCorrectness: {
        totalPrefixes: totalAllPrefixes,
        prematureErrorPrefixes: totalErrorPrefixes,
        uncaughtExceptions: totalExceptions,
        internalSourceLeaks: totalLeakViolations,
        passed: totalErrorPrefixes === 0 && totalExceptions === 0 && totalLeakViolations === 0,
      },
      C_commitBoundaryMonotonicity: {
        totalPrefixesChecked: totalAllPrefixes,
        commitRegressions: totalCommitRegressions,
        passed: totalCommitRegressions === 0,
      },
      D_confirmedIdentityStability: {
        totalPrefixesChecked: totalAllPrefixes,
        identityDrifts: totalIdentityDrifts,
        passed: totalIdentityDrifts === 0,
      },
      E_incompleteJsExecutionEligibility: {
        totalPrefixesChecked: totalAllPrefixes,
        illegalEligibleViolations: totalJsExecViolations,
        passed: totalJsExecViolations === 0,
      },
      F_utf8HalfCharHandling: {
        totalRawUtf8BytePrefixes: aggExUtf8.totalPrefixes + aggCorpusUtf8.totalPrefixes,
        midMultibyteCharCutsObserved: totalUtf8HalfCharCuts,
        validHoldbacksWithI001: totalUtf8ValidHoldbacks,
        replacementCharUfffdLeaks: totalUtf8FffdLeaks,
        passed: totalUtf8HalfCharCuts === totalUtf8ValidHoldbacks && totalUtf8FffdLeaks === 0,
      },
      G_completedInvalidRejection: {
        totalNegativeControlRuns: negativeControls.length,
        passedRuns: negativeControls.length - negFailed.length,
        failedRuns: negFailed.length,
        passed: negFailed.length === 0,
      },
    },
    breakdown: {
      A_jsUtf16_examples12: aggExUtf16,
      A_jsUtf16_validCorpus63: aggCorpusUtf16,
      B_unicodeCodePoint_examples12: aggExUnicode,
      B_unicodeCodePoint_validCorpus63: aggCorpusUnicode,
      C_utf8RawBytes_examples12: aggExUtf8,
      C_utf8RawBytes_validCorpus63: aggCorpusUtf8,
    },
    minimalBoundaryPositives,
    negativeControls,
    failedSamples: [
      ...allBuckets.flatMap((b) => b.failedSamples),
      ...posFailed,
      ...negFailed,
    ],
    skippedSamples: [],
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'exhaustive-prefix-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  return report;
}

if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--corpus-path' && args[i + 1]) opts.corpusPath = path.resolve(args[++i]);
    else if (args[i] === '--results-dir' && args[i + 1]) opts.resultsDir = path.resolve(args[++i]);
    else if (args[i] === '--workers' && args[i + 1]) opts.workers = Number(args[++i]);
  }
  const report = await runExhaustivePrefixSuite(opts);
  console.log(
    JSON.stringify(
      {
        allPassed: report.allPassed,
        sampleCounts: report.sampleCounts,
        beforeAfterExamples12: {
          beforeErrors: report.beforeAfterComparison.examples12JsUtf16.beforePrematureErrorPrefixes,
          afterErrors: report.beforeAfterComparison.examples12JsUtf16.afterPrematureErrorPrefixes,
        },
        streamingCredibilityDimensions: report.streamingCredibilityDimensions,
        failedSamplesCount: report.failedSamples.length,
        failedSamplesPreview: report.failedSamples.slice(0, 10),
      },
      null,
      2,
    ),
  );
  process.exit(report.allPassed ? 0 : 1);
}
