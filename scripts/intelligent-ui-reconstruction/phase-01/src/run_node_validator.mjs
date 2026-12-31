/**
 * Node.js Offline Reference Validator for IUI Language Specification v1.0 (Phase 01).
 *
 * Performs genuine, non-executing offline verification:
 * 1. Validates JSON Schemas (Draft 2020-12) and component-registry.json via Ajv 2020.
 * 2. Validates all 12 complex examples across all 5 UTF-8 byte chunking strategies.
 * 3. Validates all step-by-step streaming golden prefix progressions (including raw UTF-8 mid-byte splits).
 * 4. Validates all 126 conformance corpus cases against corpus-case.schema.json,
 *    verifies EVERY declared normative assertion field (zero unconsumed fields),
 *    explicitly checks prefix + continuation === input (string & UTF-8 bytes) and parses
 *    [prefix, continuation] to verify final AST equivalence,
 *    independently derives actual recovery mode from AST + diagnostics (never trusting expectedRecovery.mode),
 *    verifies actual preserved healthy committed blocks on recovery cases,
 *    runs every case across all 5 chunking strategies (asserting byte-identical canonical AST),
 *    and validates every emitted AST against ast.schema.json.
 * 5. Emits results/node_validation_report.json AND results/assertion-field-coverage-report.json.
 * 6. Never mutates golden fixtures; exits non-zero on ANY failed assertion or unconsumed normative field.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

import { generateAllFiveChunkings } from './chunkers.mjs';
import { analyzeDocument, SPEC_DIR } from './static_analyzer.mjs';
import { buildReportMeta, PHASE01_DOCS_DIR, REPO_ROOT_DIR, RESULTS_DIR } from './report_meta.mjs';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_INTERMEDIATE_DIR = path.join(REPO_ROOT_DIR, 'var', 'verify', 'phase-01');

// Explicit classification of non-assertion corpus schema fields (verified separately or informational)
const NON_NORMATIVE_FIELD_CLASSIFICATION = Object.freeze({
  id: { classification: 'identifier', consumer: 'verifyCorpusMetadata (unique ID check)' },
  category: { classification: 'input_definition', consumer: 'runFullNodeValidation (routing & category counts)' },
  coverageTags: { classification: 'coverage_metadata', consumer: 'verify_cross_language.py (34-tag coverage gate)' },
  description: { classification: 'informational', consumer: 'informational_only' },
  input: { classification: 'input_definition', consumer: 'runFullNodeValidation (parser input across 5 chunkings)' },
  streamTermination: { classification: 'input_definition', consumer: 'analyzeDocument(options.streamTermination)' },
  resourceLimitsOverride: { classification: 'input_definition', consumer: 'analyzeDocument(options.resourceLimits)' },
  'resourceLimitsOverride.maxDocumentBytes': { classification: 'input_definition', consumer: 'analyzeDocument(options.resourceLimits)' },
  'resourceLimitsOverride.maxJsxDepth': { classification: 'input_definition', consumer: 'analyzeDocument(options.resourceLimits)' },
  'resourceLimitsOverride.maxAstNodes': { classification: 'input_definition', consumer: 'analyzeDocument(options.resourceLimits)' },
  'resourceLimitsOverride.maxTopLevelBlocks': { classification: 'input_definition', consumer: 'analyzeDocument(options.resourceLimits)' },
  specVersion: { classification: 'schema_metadata', consumer: 'Ajv + Python Draft202012Validator (const 1.0.0)' },
});

const FIELD_MUTATION_EVIDENCE = Object.freeze({
  expectedStatus: ['MUT-14', 'MUT-20'],
  expectedDiagnostics: ['MUT-14', 'MUT-16'],
  'expectedDiagnostics[].code': ['MUT-16'],
  'expectedDiagnostics[].severity': ['MUT-16'],
  'expectedDiagnostics[].minCount': ['MUT-16'],
  'expectedDiagnostics[].recoverable': ['MUT-14'],
  'expectedAstAssertions.topLevelTypes': ['MUT-06'],
  'expectedAstAssertions.uiBlockCount': ['MUT-05', 'MUT-06', 'MUT-11'],
  'expectedAstAssertions.jsBlockCount': ['MUT-27'],
  'expectedAstAssertions.markdownCount': ['MUT-06'],
  'expectedAstAssertions.stateNames': ['MUT-08'],
  'expectedAstAssertions.derivedNames': ['MUT-34'],
  'expectedAstAssertions.resourceKinds': ['MUT-14'],
  'expectedAstAssertions.componentNames': ['MUT-02'],
  'expectedAstAssertions.allJsExecutionEligibility': ['MUT-10'],
  'expectedAstAssertions.hasSyntheticAutoClose': ['MUT-15'],
  'expectedAstAssertions.distinctBlockScopeCount': ['MUT-09'],
  'expectedAstAssertions.documentScopeSymbols': ['MUT-09'],
  'expectedSourceSpans.totalBytes': ['MUT-12'],
  'expectedSourceSpans.firstNodeStartByte': ['MUT-07'],
  'expectedSourceSpans.lastNodeEndByte': ['MUT-07'],
  'expectedSourceSpans.hasBom': ['MUT-12'],
  'expectedSourceSpans.lineEndingStyle': ['MUT-12'],
  'expectedCommitBoundary.minCommittedNodes': ['MUT-20', 'MUT-30'],
  'expectedCommitBoundary.maxCommittedNodes': ['MUT-30'],
  'expectedCommitBoundary.pendingTailKind': ['MUT-30'],
  'expectedRecovery.mode': ['MUT-25', 'E2E-MUT-RECOVERY'],
  'expectedRecovery.preservedCommittedBlocksMin': ['MUT-20', 'MUT-29'],
  prefix: ['MUT-23', 'MUT-24'],
  continuation: ['MUT-23', 'MUT-24', 'E2E-MUT-CONTINUATION'],
  'intermediateExpectation.status': ['MUT-15'],
  'intermediateExpectation.pendingTailKind': ['MUT-30'],
  'intermediateExpectation.jsExecutionForbidden': ['MUT-10', 'MUT-39', 'MUT-40'],
  'intermediateExpectation.hasSyntheticAutoClose': ['MUT-15'],
  'intermediateExpectation.minCommittedNodes': ['MUT-30'],
  'intermediateExpectation.diagnosticCodes': ['MUT-16'],
  'finalExpectation.status': ['MUT-23'],
  'finalExpectation.pendingTailKind': ['MUT-30'],
  'finalExpectation.hasSyntheticAutoClose': ['MUT-15'],
  'finalExpectation.identityPreservedForPreviewedNodes': ['MUT-28', 'MUT-41'],
  'finalExpectation.uiBlockCount': ['MUT-26'],
  'finalExpectation.jsBlockCount': ['MUT-27'],
});

export class AssertionFieldTracker {
  constructor() {
    this.declaredCounts = new Map();
    this.checkedCounts = new Map();
    this.consumers = new Map();
  }

  recordDeclarations(caseDef) {
    const visit = (obj, prefix) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (Array.isArray(v)) {
          this.declaredCounts.set(p, (this.declaredCounts.get(p) || 0) + 1);
          if (p === 'expectedDiagnostics') {
            for (const item of v) {
              if (item && typeof item === 'object') {
                for (const dk of Object.keys(item)) {
                  const dp = `expectedDiagnostics[].${dk}`;
                  this.declaredCounts.set(dp, (this.declaredCounts.get(dp) || 0) + 1);
                }
              }
            }
          }
        } else if (v !== null && typeof v === 'object') {
          visit(v, p);
        } else {
          this.declaredCounts.set(p, (this.declaredCounts.get(p) || 0) + 1);
        }
      }
    };
    visit(caseDef, '');
  }

  consume(fieldPath, consumerName) {
    this.checkedCounts.set(fieldPath, (this.checkedCounts.get(fieldPath) || 0) + 1);
    if (!this.consumers.has(fieldPath)) {
      this.consumers.set(fieldPath, new Set());
    }
    this.consumers.get(fieldPath).add(consumerName);
  }

  buildReport() {
    const entries = [];
    let unconsumedNormativeCount = 0;
    const allPaths = Array.from(new Set([...this.declaredCounts.keys(), ...this.checkedCounts.keys()])).sort();

    for (const fp of allPaths) {
      const declared = this.declaredCounts.get(fp) || 0;
      const checked = this.checkedCounts.get(fp) || 0;
      const nonNorm = NON_NORMATIVE_FIELD_CLASSIFICATION[fp];
      const classification = nonNorm ? nonNorm.classification : 'normative_assertion';
      const consumerList = nonNorm
        ? [nonNorm.consumer]
        : Array.from(this.consumers.get(fp) || []);
      const unconsumed = classification === 'normative_assertion' && declared > 0 && checked === 0;
      if (unconsumed) unconsumedNormativeCount += 1;
      entries.push({
        fieldPath: fp,
        classification,
        declaredInCases: declared,
        actualCheckCount: checked,
        consumers: consumerList,
        unconsumed,
        mutationCoverage: FIELD_MUTATION_EVIDENCE[fp] || [],
      });
    }

    return {
      totalFieldPathsObserved: entries.length,
      normativeFieldPaths: entries.filter((e) => e.classification === 'normative_assertion').length,
      nonNormativeFieldPaths: entries.filter((e) => e.classification !== 'normative_assertion').length,
      unconsumedNormativeCount,
      unconsumedNormativeFields: entries.filter((e) => e.unconsumed).map((e) => e.fieldPath),
      fields: entries,
    };
  }
}

export function createValidators() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const diagSchema = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'diagnostic.schema.json'), 'utf8'));
  const astSchema = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'ast.schema.json'), 'utf8'));
  const compSchema = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'component.schema.json'), 'utf8'));
  const corpusSchema = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'corpus-case.schema.json'), 'utf8'));

  ajv.addSchema(diagSchema);
  return {
    validateAst: ajv.compile(astSchema),
    validateComponentRegistry: ajv.compile(compSchema),
    validateCorpusCase: ajv.compile(corpusSchema),
    validateDiagnostic: ajv.compile(diagSchema),
  };
}

/**
 * Independently derives the actual recovery mode purely from actual AST nodes & diagnostics.
 * NEVER reads caseDef.expectedRecovery.mode!
 */
export function deriveActualRecoveryMode(finalDoc, prefixDoc = null) {
  const diags = finalDoc.diagnostics || [];
  // 1. Unrecoverable whole-document rejection (e.g., maxDocumentBytes IUI-E504)
  if (diags.some((d) => d.recoveryAction === 'reject_document' || d.recoverable === false)) {
    return 'whole_document_reject';
  }
  // 2. Local error / block / node isolation (any error diagnostic or ErrorNode)
  if (
    diags.some((d) => d.severity === 'error') ||
    (finalDoc.children || []).some((c) => c.type === 'ErrorNode')
  ) {
    return 'local_block_isolation';
  }
  // 3. Benign raw HTML escaped in Markdown (IUI-W101 / escapedRawHtmlCount > 0)
  if (
    diags.some((d) => d.code === 'IUI-W101') ||
    (finalDoc.children || []).some((c) => c.type === 'Markdown' && (c.escapedRawHtmlCount || 0) > 0)
  ) {
    return 'escape_raw_html';
  }
  // 4. Streaming preview progression resolved cleanly without errors
  if (prefixDoc !== null) {
    const hadStreamingState =
      prefixDoc.sourceMeta?.streamTermination === 'STREAMING' &&
      (prefixDoc.completionStatus === 'PENDING' ||
        prefixDoc.completionStatus === 'PREVIEWABLE' ||
        prefixDoc.commitBoundary?.pendingTailKind !== 'NONE' ||
        (prefixDoc.diagnostics || []).some((d) => d.severity === 'info') ||
        (prefixDoc.sourceMeta?.totalBytes ?? 0) < (finalDoc.sourceMeta?.totalBytes ?? 0));
    if (hadStreamingState) {
      return 'streaming_preview';
    }
  }
  // 5. Clean complete document with no recovery needed
  return 'none';
}

export function inspectPrefixExecutionRegions(prefixDoc) {
  let unclosedJsEligibleCount = 0;
  let deferredNodeCount = 0;
  let eligibleTopLevelExecutableCount = 0;
  let blockedTopLevelExecutableCount = 0;

  const walk = (n) => {
    if (!n) return;
    if (n.type === 'JavaScriptBlock' && !n.closed && n.executionEligibility === 'ELIGIBLE') {
      unclosedJsEligibleCount += 1;
    }
    if (n.type === 'PendingNode' && n.executionEligibility === 'ELIGIBLE') {
      unclosedJsEligibleCount += 1;
    }
    if (n.executionEligibility === 'DEFERRED_INCOMPLETE') {
      deferredNodeCount += 1;
    }
    for (const a of n.attributes || []) {
      if (a.executionEligibility === 'DEFERRED_INCOMPLETE') deferredNodeCount += 1;
    }
    for (const ev of n.events || []) {
      if (ev.completionStatus === 'PENDING' && ev.executionEligibility === 'ELIGIBLE') {
        unclosedJsEligibleCount += 1;
      }
      if (ev.executionEligibility === 'DEFERRED_INCOMPLETE') deferredNodeCount += 1;
    }
    for (const ch of n.children || []) walk(ch);
  };

  for (const ch of prefixDoc.children || []) {
    if (ch.type === 'JavaScriptBlock' || ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
      if (ch.executionEligibility === 'ELIGIBLE') eligibleTopLevelExecutableCount += 1;
      if (ch.executionEligibility === 'BLOCKED_INVALID') blockedTopLevelExecutableCount += 1;
    }
    walk(ch);
  }

  return {
    unclosedJsEligibleCount,
    deferredNodeCount,
    eligibleTopLevelExecutableCount,
    blockedTopLevelExecutableCount,
    hasIncompleteOrNonExecutableTail:
      deferredNodeCount > 0 || eligibleTopLevelExecutableCount === 0,
  };
}

export function getHealthyCommittedTopLevelNodes(doc) {
  const committedSet = new Set(doc.commitBoundary?.committedNodeIds || []);
  return (doc.children || []).filter(
    (c) =>
      c.completionStatus === 'COMMITTED' &&
      c.type !== 'ErrorNode' &&
      c.type !== 'PendingNode' &&
      c.executionEligibility !== 'BLOCKED_INVALID' &&
      committedSet.has(c.identity?.nodeId),
  );
}

export function collectAstSummary(doc) {
  const topLevelTypes = doc.children.map((c) => c.type);
  let uiBlockCount = 0;
  let jsBlockCount = 0;
  let markdownCount = 0;
  const stateNames = new Set();
  const derivedNames = new Set();
  const resourceKinds = new Set();
  const componentNames = new Set();
  const jsExecEligs = [];
  let hasSyntheticAutoClose = false;
  const distinctBlockScopes = new Set();

  const walkJsx = (node) => {
    if (!node) return;
    if (node.syntheticAutoClosed) hasSyntheticAutoClose = true;
    if (node.type === 'JSXElement') {
      componentNames.add(node.componentName);
      if (node.identity?.blockId) distinctBlockScopes.add(node.identity.blockId);
      for (const a of node.attributes || []) {
        if (a.expression?.nestedJsxElements) {
          for (const sub of a.expression.nestedJsxElements) walkJsx(sub);
        }
      }
      for (const ch of node.children || []) walkJsx(ch);
    } else if (node.type === 'JSXFragment') {
      if (node.identity?.blockId) distinctBlockScopes.add(node.identity.blockId);
      for (const ch of node.children || []) walkJsx(ch);
    } else if (node.type === 'Expression' && node.nestedJsxElements) {
      for (const sub of node.nestedJsxElements) walkJsx(sub);
    }
  };

  for (const ch of doc.children) {
    if (ch.syntheticAutoClosed) hasSyntheticAutoClose = true;
    if (ch.type === 'Markdown') {
      markdownCount += 1;
    } else if (ch.type === 'JavaScriptBlock') {
      jsBlockCount += 1;
      jsExecEligs.push(ch.executionEligibility);
      if (ch.blockScopeMode === 'block' && ch.identity?.blockId) {
        distinctBlockScopes.add(ch.identity.blockId);
      }
      for (const s of ch.stateDeclarations || []) stateNames.add(s.name);
      for (const d of ch.derivedDeclarations || []) derivedNames.add(d.name);
      for (const r of ch.resourceReferences || []) resourceKinds.add(r.resourceKind);
    } else if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
      uiBlockCount += 1;
      walkJsx(ch);
    }
  }

  return {
    topLevelTypes,
    uiBlockCount,
    jsBlockCount,
    markdownCount,
    stateNames: Array.from(stateNames),
    derivedNames: Array.from(derivedNames),
    resourceKinds: Array.from(resourceKinds),
    componentNames: Array.from(componentNames),
    allJsExecutionEligibility: jsExecEligs,
    hasSyntheticAutoClose,
    distinctBlockScopeCount: distinctBlockScopes.size,
    documentScopeSymbols: doc.scope?.declaredSymbols || [],
  };
}

export function checkSpanInvariants(doc, rawInputStr = null) {
  const errs = [];
  const totalBytes = doc.sourceMeta.totalBytes;
  const rawBuf = rawInputStr !== null ? Buffer.from(rawInputStr, 'utf8') : null;

  const checkSpan = (span, label, parentSpan = null, isSynthetic = false) => {
    if (!span) {
      errs.push(`${label}: missing sourceSpan`);
      return;
    }
    if (span.startByte < 0 || span.endByte < span.startByte || span.endByte > totalBytes) {
      errs.push(`${label}: out-of-range byte span [${span.startByte}, ${span.endByte}) for totalBytes=${totalBytes}`);
    }
    if (span.startLine < 1 || span.startColumn < 1 || span.endLine < span.startLine) {
      errs.push(`${label}: invalid line/column (${span.startLine}:${span.startColumn} -> ${span.endLine}:${span.endColumn})`);
    }
    if (parentSpan && !isSynthetic) {
      if (span.startByte < parentSpan.startByte || span.endByte > parentSpan.endByte) {
        errs.push(
          `${label}: child span [${span.startByte},${span.endByte}) escapes parent [${parentSpan.startByte},${parentSpan.endByte})`,
        );
      }
    }
  };

  checkSpan(doc.sourceSpan, 'Document');

  const walk = (node, parentSpan) => {
    checkSpan(node.sourceSpan, node.identity?.nodeId || node.type, parentSpan, Boolean(node.synthetic));
    if (rawBuf && node.sourceSpan && !node.synthetic) {
      const slice = rawBuf.subarray(node.sourceSpan.startByte, node.sourceSpan.endByte).toString('utf8');
      if (node.type === 'Markdown' && slice !== node.raw) {
        errs.push(`${node.identity.nodeId}: Markdown byte slice mismatch against raw UTF-8 source`);
      }
      if (node.type === 'JSXElement') {
        if (!slice.startsWith(`<${node.componentName}`)) {
          errs.push(`${node.identity.nodeId}: JSXElement byte slice does not start with <${node.componentName}`);
        }
        if (!node.syntheticAutoClosed && node.completionStatus === 'COMMITTED') {
          const expectedEnd = node.selfClosing ? '/>' : `</${node.componentName}>`;
          if (!slice.endsWith(expectedEnd)) {
            errs.push(`${node.identity.nodeId}: committed JSXElement byte slice does not end with "${expectedEnd}"`);
          }
        }
      }
      if (node.type === 'JavaScriptBlock' && !slice.startsWith(':::js')) {
        errs.push(`${node.identity.nodeId}: JavaScriptBlock byte slice does not start with ":::js"`);
      }
    }
    // Hard invariant: incomplete JS MUST NEVER have ELIGIBLE execution
    if (node.type === 'JavaScriptBlock' && !node.closed && node.executionEligibility === 'ELIGIBLE') {
      errs.push(`${node.identity.nodeId}: INVARIANT VIOLATION — unclosed JavaScriptBlock marked ELIGIBLE`);
    }
    if (node.type === 'PendingNode' && node.executionEligibility !== 'DEFERRED_INCOMPLETE') {
      errs.push(`${node.identity.nodeId}: PendingNode must be DEFERRED_INCOMPLETE`);
    }
    if (node.type === 'ErrorNode' && node.executionEligibility !== 'BLOCKED_INVALID') {
      errs.push(`${node.identity.nodeId}: ErrorNode must be BLOCKED_INVALID`);
    }
    for (const s of node.stateDeclarations || []) checkSpan(s.sourceSpan, s.identity.nodeId, node.sourceSpan);
    for (const d of node.derivedDeclarations || []) checkSpan(d.sourceSpan, d.identity.nodeId, node.sourceSpan);
    for (const r of node.resourceReferences || []) checkSpan(r.sourceSpan, r.identity.nodeId, node.sourceSpan);
    for (const a of node.attributes || []) checkSpan(a.sourceSpan, a.identity.nodeId, node.sourceSpan);
    for (const e of node.events || []) checkSpan(e.sourceSpan, e.identity.nodeId, node.sourceSpan);
    for (const ch of node.children || []) walk(ch, node.sourceSpan);
  };

  for (const ch of doc.children) walk(ch, doc.sourceSpan);
  for (let i = 0; i < doc.diagnostics.length; i += 1) {
    checkSpan(doc.diagnostics[i].sourceSpan, `diagnostic[${i}](${doc.diagnostics[i].code})`);
  }
  return errs;
}

export function verifyCaseAgainstExpectations(caseDef, doc, prefixDoc = null, tracker = null, stitchedDoc = null) {
  const failures = [];
  const summary = collectAstSummary(doc);
  const mark = (fieldPath, consumer = 'verifyCaseAgainstExpectations') => {
    if (tracker) tracker.consume(fieldPath, consumer);
  };

  // 1. Expected Document status
  mark('expectedStatus');
  if (doc.completionStatus !== caseDef.expectedStatus) {
    failures.push(`status mismatch: expected=${caseDef.expectedStatus} actual=${doc.completionStatus}`);
  }

  // 2. Expected Diagnostics (code, severity, minCount, recoverable, valid span & affectedBlock)
  mark('expectedDiagnostics');
  const expectedDiags = caseDef.expectedDiagnostics || [];
  if (expectedDiags.length === 0) {
    const unexpectedErrors = doc.diagnostics.filter((d) => d.severity === 'error');
    if (unexpectedErrors.length > 0) {
      failures.push(`unexpected error diagnostics: ${unexpectedErrors.map((d) => `${d.code}:${d.message}`).join('; ')}`);
    }
  } else {
    for (const exp of expectedDiags) {
      mark('expectedDiagnostics[].code');
      mark('expectedDiagnostics[].severity');
      const matched = doc.diagnostics.filter((d) => d.code === exp.code && d.severity === exp.severity);
      const minCount = exp.minCount || 1;
      if (typeof exp.minCount === 'number') mark('expectedDiagnostics[].minCount');
      if (matched.length < minCount) {
        failures.push(
          `missing diagnostic ${exp.code} (${exp.severity}, minCount=${minCount}); actual=${JSON.stringify(doc.diagnostics.map((d) => d.code))}`,
        );
      }
      if (typeof exp.recoverable === 'boolean') {
        mark('expectedDiagnostics[].recoverable');
        if (matched.some((d) => d.recoverable !== exp.recoverable)) {
          failures.push(`diagnostic ${exp.code} recoverable flag mismatch (expected ${exp.recoverable})`);
        }
      }
      // Verify every matched diagnostic carries valid byte span and well-formed affectedBlock
      for (const m of matched) {
        if (!m.sourceSpan || m.sourceSpan.startByte < 0 || m.sourceSpan.endByte < m.sourceSpan.startByte || m.sourceSpan.endByte > doc.sourceMeta.totalBytes) {
          failures.push(`diagnostic ${m.code} has invalid sourceSpan`);
        }
        if (['component', 'state', 'scope'].includes(m.category) && !m.affectedBlock) {
          failures.push(`diagnostic ${m.code} (${m.category}) missing affectedBlock`);
        }
      }
    }
  }

  // 3. Expected AST Assertions
  const a = caseDef.expectedAstAssertions || {};
  if (a.topLevelTypes !== undefined) {
    mark('expectedAstAssertions.topLevelTypes');
    if (JSON.stringify(summary.topLevelTypes) !== JSON.stringify(a.topLevelTypes)) {
      failures.push(`topLevelTypes mismatch: expected=${JSON.stringify(a.topLevelTypes)} actual=${JSON.stringify(summary.topLevelTypes)}`);
    }
  }
  if (typeof a.uiBlockCount === 'number') {
    mark('expectedAstAssertions.uiBlockCount');
    if (summary.uiBlockCount !== a.uiBlockCount) {
      failures.push(`uiBlockCount mismatch: expected=${a.uiBlockCount} actual=${summary.uiBlockCount}`);
    }
  }
  if (typeof a.jsBlockCount === 'number') {
    mark('expectedAstAssertions.jsBlockCount');
    if (summary.jsBlockCount !== a.jsBlockCount) {
      failures.push(`jsBlockCount mismatch: expected=${a.jsBlockCount} actual=${summary.jsBlockCount}`);
    }
  }
  if (typeof a.markdownCount === 'number') {
    mark('expectedAstAssertions.markdownCount');
    if (summary.markdownCount !== a.markdownCount) {
      failures.push(`markdownCount mismatch: expected=${a.markdownCount} actual=${summary.markdownCount}`);
    }
  }
  if (a.stateNames !== undefined) {
    mark('expectedAstAssertions.stateNames');
    for (const s of a.stateNames) {
      if (!summary.stateNames.includes(s)) failures.push(`missing state declaration "${s}" (actual=${JSON.stringify(summary.stateNames)})`);
    }
  }
  if (a.derivedNames !== undefined) {
    mark('expectedAstAssertions.derivedNames');
    for (const d of a.derivedNames) {
      if (!summary.derivedNames.includes(d)) failures.push(`missing derived declaration "${d}" (actual=${JSON.stringify(summary.derivedNames)})`);
    }
  }
  if (a.resourceKinds !== undefined) {
    mark('expectedAstAssertions.resourceKinds');
    for (const r of a.resourceKinds) {
      if (!summary.resourceKinds.includes(r)) failures.push(`missing resource kind "${r}" (actual=${JSON.stringify(summary.resourceKinds)})`);
    }
  }
  if (a.componentNames !== undefined) {
    mark('expectedAstAssertions.componentNames');
    for (const c of a.componentNames) {
      if (!summary.componentNames.includes(c)) failures.push(`missing component "${c}" (actual=${JSON.stringify(summary.componentNames)})`);
    }
  }
  if (a.allJsExecutionEligibility !== undefined) {
    mark('expectedAstAssertions.allJsExecutionEligibility');
    if (JSON.stringify(summary.allJsExecutionEligibility) !== JSON.stringify(a.allJsExecutionEligibility)) {
      failures.push(`allJsExecutionEligibility mismatch: expected=${JSON.stringify(a.allJsExecutionEligibility)} actual=${JSON.stringify(summary.allJsExecutionEligibility)}`);
    }
  }
  if (typeof a.hasSyntheticAutoClose === 'boolean') {
    mark('expectedAstAssertions.hasSyntheticAutoClose');
    if (summary.hasSyntheticAutoClose !== a.hasSyntheticAutoClose) {
      failures.push(`hasSyntheticAutoClose mismatch: expected=${a.hasSyntheticAutoClose} actual=${summary.hasSyntheticAutoClose}`);
    }
  }
  if (typeof a.distinctBlockScopeCount === 'number') {
    mark('expectedAstAssertions.distinctBlockScopeCount');
    if (summary.distinctBlockScopeCount !== a.distinctBlockScopeCount) {
      failures.push(`distinctBlockScopeCount mismatch: expected=${a.distinctBlockScopeCount} actual=${summary.distinctBlockScopeCount}`);
    }
  }
  if (a.documentScopeSymbols !== undefined) {
    mark('expectedAstAssertions.documentScopeSymbols');
    for (const sym of a.documentScopeSymbols) {
      if (!summary.documentScopeSymbols.includes(sym)) {
        failures.push(`missing document-scope symbol "${sym}" (actual=${JSON.stringify(summary.documentScopeSymbols)})`);
      }
    }
  }

  // 4. Source Spans
  const sp = caseDef.expectedSourceSpans;
  if (sp) {
    mark('expectedSourceSpans.totalBytes');
    if (doc.sourceMeta.totalBytes !== sp.totalBytes) {
      failures.push(`totalBytes mismatch: expected=${sp.totalBytes} actual=${doc.sourceMeta.totalBytes}`);
    }
    if (typeof sp.hasBom === 'boolean') {
      mark('expectedSourceSpans.hasBom');
      if (doc.sourceMeta.hasBom !== sp.hasBom) {
        failures.push(`hasBom mismatch: expected=${sp.hasBom} actual=${doc.sourceMeta.hasBom}`);
      }
    }
    if (sp.lineEndingStyle !== undefined) {
      mark('expectedSourceSpans.lineEndingStyle');
      if (doc.sourceMeta.lineEndingStyle !== sp.lineEndingStyle) {
        failures.push(`lineEndingStyle mismatch: expected=${sp.lineEndingStyle} actual=${doc.sourceMeta.lineEndingStyle}`);
      }
    }
    if (typeof sp.firstNodeStartByte === 'number') {
      mark('expectedSourceSpans.firstNodeStartByte');
      if (doc.children[0]?.sourceSpan.startByte !== sp.firstNodeStartByte) {
        failures.push(`firstNodeStartByte mismatch: expected=${sp.firstNodeStartByte} actual=${doc.children[0]?.sourceSpan.startByte}`);
      }
    }
    if (typeof sp.lastNodeEndByte === 'number') {
      mark('expectedSourceSpans.lastNodeEndByte');
      const lastChild = doc.children[doc.children.length - 1];
      if (lastChild?.sourceSpan.endByte !== sp.lastNodeEndByte) {
        failures.push(`lastNodeEndByte mismatch: expected=${sp.lastNodeEndByte} actual=${lastChild?.sourceSpan.endByte}`);
      }
    }
  }

  // 5. Commit Boundary & Independent Recovery Mode Verification (P01-03)
  const cb = caseDef.expectedCommitBoundary;
  if (cb) {
    mark('expectedCommitBoundary.minCommittedNodes');
    if (doc.commitBoundary.committedNodeIds.length < cb.minCommittedNodes) {
      failures.push(`committedNodeIds count ${doc.commitBoundary.committedNodeIds.length} < minCommittedNodes ${cb.minCommittedNodes}`);
    }
    if (typeof cb.maxCommittedNodes === 'number') {
      mark('expectedCommitBoundary.maxCommittedNodes');
      if (doc.commitBoundary.committedNodeIds.length > cb.maxCommittedNodes) {
        failures.push(`committedNodeIds count ${doc.commitBoundary.committedNodeIds.length} > maxCommittedNodes ${cb.maxCommittedNodes}`);
      }
    }
    mark('expectedCommitBoundary.pendingTailKind');
    if (doc.commitBoundary.pendingTailKind !== cb.pendingTailKind) {
      failures.push(`pendingTailKind mismatch: expected=${cb.pendingTailKind} actual=${doc.commitBoundary.pendingTailKind}`);
    }
  }

  if (caseDef.expectedRecovery) {
    mark('expectedRecovery.mode', 'deriveActualRecoveryMode');
    const actualRecoveryMode = deriveActualRecoveryMode(doc, prefixDoc);
    if (actualRecoveryMode !== caseDef.expectedRecovery.mode) {
      failures.push(
        `expectedRecovery.mode mismatch: expected=${caseDef.expectedRecovery.mode} actual=${actualRecoveryMode}`,
      );
    }
    if (typeof caseDef.expectedRecovery.preservedCommittedBlocksMin === 'number') {
      mark('expectedRecovery.preservedCommittedBlocksMin', 'getHealthyCommittedTopLevelNodes');
      const healthyNodes = getHealthyCommittedTopLevelNodes(doc);
      if (healthyNodes.length < caseDef.expectedRecovery.preservedCommittedBlocksMin) {
        failures.push(
          `recovery preserved healthy committed nodes ${healthyNodes.length} < ${caseDef.expectedRecovery.preservedCommittedBlocksMin}`,
        );
      }
    }
  }

  // 6. Streaming prefix + continuation verification (P01-03)
  if (caseDef.category === 'streaming_prefix') {
    mark('prefix', 'verifyStreamingPrefixAndContinuation');
    mark('continuation', 'verifyStreamingPrefixAndContinuation');
    if (typeof caseDef.prefix !== 'string' || typeof caseDef.continuation !== 'string') {
      failures.push('[streaming] missing string prefix or continuation field');
    } else {
      const combinedStr = caseDef.prefix + caseDef.continuation;
      if (combinedStr !== caseDef.input) {
        failures.push(
          `[continuation] prefix + continuation !== input (combinedLen=${combinedStr.length}, inputLen=${caseDef.input.length})`,
        );
      }
      const combinedBytes = Buffer.concat([
        Buffer.from(caseDef.prefix, 'utf8'),
        Buffer.from(caseDef.continuation, 'utf8'),
      ]);
      const inputBytes = Buffer.from(caseDef.input, 'utf8');
      if (!combinedBytes.equals(inputBytes)) {
        failures.push(
          `[continuation] UTF-8 bytes of prefix + continuation !== input (${combinedBytes.length}B vs ${inputBytes.length}B)`,
        );
      }
      if (stitchedDoc && JSON.stringify(stitchedDoc) !== JSON.stringify(doc)) {
        failures.push('[continuation] AST parsed from [prefix, continuation] diverged from canonical input AST');
      }
    }
  }

  if (prefixDoc && caseDef.intermediateExpectation && caseDef.finalExpectation) {
    const ie = caseDef.intermediateExpectation;
    const fe = caseDef.finalExpectation;
    const pSummary = collectAstSummary(prefixDoc);
    const finalTargetDoc = stitchedDoc || doc;
    const finalSummary = collectAstSummary(finalTargetDoc);

    mark('intermediateExpectation.status');
    if (prefixDoc.completionStatus !== ie.status) {
      failures.push(`[prefix] status mismatch: expected=${ie.status} actual=${prefixDoc.completionStatus}`);
    }
    mark('intermediateExpectation.pendingTailKind');
    if (prefixDoc.commitBoundary.pendingTailKind !== ie.pendingTailKind) {
      failures.push(`[prefix] pendingTailKind mismatch: expected=${ie.pendingTailKind} actual=${prefixDoc.commitBoundary.pendingTailKind}`);
    }
    // R2 Section 8: Strict bidirectional & node-region-aware boolean assertion for jsExecutionForbidden
    // - Always enforces hard invariant: unclosed JS / PendingNode / pending Event MUST NEVER be ELIGIBLE
    // - true  => prefix MUST have an incomplete/deferred node region OR zero executable JS/UI blocks
    //            (while allowing earlier completed healthy sibling blocks to stay node-level ELIGIBLE!)
    // - false => prefix MUST have >= 1 ELIGIBLE top-level JS/UI node AND 0 DEFERRED_INCOMPLETE nodes
    mark('intermediateExpectation.jsExecutionForbidden', 'inspectPrefixExecutionRegions');
    const execInfo = inspectPrefixExecutionRegions(prefixDoc);
    if (execInfo.unclosedJsEligibleCount > 0) {
      failures.push(`[prefix] SECURITY VIOLATION: ${execInfo.unclosedJsEligibleCount} unclosed/pending JS node(s) marked ELIGIBLE`);
    }
    if (ie.jsExecutionForbidden === true) {
      if (!execInfo.hasIncompleteOrNonExecutableTail || prefixDoc.executionEligibility === 'ELIGIBLE') {
        failures.push(
          `[prefix] jsExecutionForbidden=true violated: found ${execInfo.deferredNodeCount} DEFERRED_INCOMPLETE node(s), ${execInfo.eligibleTopLevelExecutableCount} ELIGIBLE top-level block(s), docExec=${prefixDoc.executionEligibility}`,
        );
      }
    } else if (ie.jsExecutionForbidden === false) {
      if (execInfo.deferredNodeCount > 0 || execInfo.eligibleTopLevelExecutableCount === 0) {
        failures.push(
          `[prefix] jsExecutionForbidden=false violated: expected executable prefix with 0 DEFERRED_INCOMPLETE nodes, found deferred=${execInfo.deferredNodeCount}, eligibleBlocks=${execInfo.eligibleTopLevelExecutableCount}, docExec=${prefixDoc.executionEligibility}`,
        );
      }
    }
    if (typeof ie.hasSyntheticAutoClose === 'boolean') {
      mark('intermediateExpectation.hasSyntheticAutoClose');
      if (pSummary.hasSyntheticAutoClose !== ie.hasSyntheticAutoClose) {
        failures.push(`[prefix] hasSyntheticAutoClose mismatch: expected=${ie.hasSyntheticAutoClose} actual=${pSummary.hasSyntheticAutoClose}`);
      }
    }
    if (typeof ie.minCommittedNodes === 'number') {
      mark('intermediateExpectation.minCommittedNodes');
      if (prefixDoc.commitBoundary.committedNodeIds.length < ie.minCommittedNodes) {
        failures.push(`[prefix] committedNodes ${prefixDoc.commitBoundary.committedNodeIds.length} < ${ie.minCommittedNodes}`);
      }
    }
    if (ie.diagnosticCodes !== undefined) {
      mark('intermediateExpectation.diagnosticCodes');
      for (const code of ie.diagnosticCodes || []) {
        if (!prefixDoc.diagnostics.some((d) => d.code === code)) {
          failures.push(`[prefix] missing expected diagnostic ${code} (actual=${JSON.stringify(prefixDoc.diagnostics.map((d) => d.code))})`);
        }
      }
    }

    // Final expectation checks (evaluated against stitched [prefix, continuation] AST!)
    mark('finalExpectation.status');
    if (finalTargetDoc.completionStatus !== fe.status) {
      failures.push(`[final] status mismatch: expected=${fe.status} actual=${finalTargetDoc.completionStatus}`);
    }
    mark('finalExpectation.pendingTailKind');
    if (finalTargetDoc.commitBoundary.pendingTailKind !== fe.pendingTailKind) {
      failures.push(`[final] pendingTailKind mismatch: expected=${fe.pendingTailKind} actual=${finalTargetDoc.commitBoundary.pendingTailKind}`);
    }
    if (typeof fe.hasSyntheticAutoClose === 'boolean') {
      mark('finalExpectation.hasSyntheticAutoClose');
      if (finalSummary.hasSyntheticAutoClose !== fe.hasSyntheticAutoClose) {
        failures.push(`[final] hasSyntheticAutoClose mismatch: expected=${fe.hasSyntheticAutoClose} actual=${finalSummary.hasSyntheticAutoClose}`);
      }
    }
    if (typeof fe.uiBlockCount === 'number') {
      mark('finalExpectation.uiBlockCount');
      if (finalSummary.uiBlockCount !== fe.uiBlockCount) {
        failures.push(`[final] uiBlockCount mismatch: expected=${fe.uiBlockCount} actual=${finalSummary.uiBlockCount}`);
      }
    }
    if (typeof fe.jsBlockCount === 'number') {
      mark('finalExpectation.jsBlockCount');
      if (finalSummary.jsBlockCount !== fe.jsBlockCount) {
        failures.push(`[final] jsBlockCount mismatch: expected=${fe.jsBlockCount} actual=${finalSummary.jsBlockCount}`);
      }
    }
    if (typeof fe.identityPreservedForPreviewedNodes === 'boolean') {
      mark('finalExpectation.identityPreservedForPreviewedNodes');
      const collectJsxIds = (nodes) => {
        const ids = [];
        const walk = (n) => {
          if (n.type === 'JSXElement' || n.type === 'JSXFragment') {
            ids.push(n.identity.nodeId);
            for (const ch of n.children || []) walk(ch);
          }
        };
        for (const n of nodes) walk(n);
        return ids;
      };
      const preIds = collectJsxIds(prefixDoc.children);
      const finIds = new Set(collectJsxIds(finalTargetDoc.children));
      const missingIds = preIds.filter((pid) => !finIds.has(pid));
      if (fe.identityPreservedForPreviewedNodes === true) {
        if (preIds.length === 0) {
          failures.push('[identity] identityPreservedForPreviewedNodes=true violated: prefix has 0 previewed JSX nodes');
        }
        for (const pid of missingIds) {
          failures.push(`[identity] previewed JSX nodeId "${pid}" changed or disappeared upon stream completion!`);
        }
      } else {
        // Strict reverse check when explicitly asserted false
        if (preIds.length > 0 && missingIds.length === 0) {
          failures.push(
            `[identity] identityPreservedForPreviewedNodes=false violated: all ${preIds.length} previewed JSX nodeIds were preserved identically`,
          );
        }
      }
    }
  }

  return failures;
}

export function runFullNodeValidation(options = {}) {
  const corpusPath =
    options.corpusPath || path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json');
  const resultsDir = options.resultsDir || RESULTS_DIR;
  const intermediateDir = options.intermediateDir || DEFAULT_INTERMEDIATE_DIR;

  const validators = createValidators();
  const tracker = new AssertionFieldTracker();
  const report = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_node_validator.mjs'),
    validatorRuntime: `node ${process.version}`,
    corpusPathUsed: path.relative(REPO_ROOT_DIR, corpusPath).replace(/\\/g, '/'),
    schemaValidation: {},
    examplesValidation: { total: 0, passed: 0, failed: 0, chunkVariantsChecked: 0, details: [] },
    goldenPrefixesValidation: { totalSteps: 0, passedSteps: 0, failedSteps: 0, details: [] },
    corpusValidation: {
      totalBaseCases: 0,
      validComplete: 0,
      invalidComplete: 0,
      streamingPrefix: 0,
      passedBaseCases: 0,
      failedBaseCases: 0,
      chunkVariantsChecked: 0,
      continuationStitchedRunsChecked: 0,
      chunkInvarianceFailures: 0,
      astSchemaFailures: 0,
      spanInvariantFailures: 0,
      failures: [],
    },
    assertionFieldCoverageSummary: null,
    allPassed: false,
  };

  // 1. Validate component-registry.json
  const compRegistry = JSON.parse(fs.readFileSync(path.join(SPEC_DIR, 'component-registry.json'), 'utf8'));
  const compValid = validators.validateComponentRegistry(compRegistry);
  report.schemaValidation.componentRegistry = {
    valid: compValid,
    componentCount: compRegistry.components.length,
    errors: compValid ? [] : validators.validateComponentRegistry.errors,
  };

  // 2. Validate 12 complex examples across all 5 chunkings
  const examplesDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'examples', 'complex-examples.json'), 'utf8'),
  );
  const exampleAsts = {};
  for (const ex of examplesDoc.examples) {
    report.examplesValidation.total += 1;
    const term = ex.streamTermination || 'EOF_NORMAL';
    const chunkings = generateAllFiveChunkings(ex.source);
    let baseCanonical = null;
    let baseAst = null;
    const exErrors = [];

    for (const [mode, chunks] of Object.entries(chunkings)) {
      report.examplesValidation.chunkVariantsChecked += 1;
      const ast = analyzeDocument(chunks, { streamTermination: term });
      const canonical = JSON.stringify(ast);
      if (baseCanonical === null) {
        baseCanonical = canonical;
        baseAst = ast;
      } else if (canonical !== baseCanonical) {
        exErrors.push(`chunking "${mode}" diverged from "whole"`);
      }
    }

    if (!validators.validateAst(baseAst)) {
      exErrors.push(`ast.schema.json validation failed: ${JSON.stringify(validators.validateAst.errors)}`);
    }
    exErrors.push(...checkSpanInvariants(baseAst, ex.source));

    const summary = collectAstSummary(baseAst);
    const ea = ex.expectedAssertions || {};
    if (ea.status && baseAst.completionStatus !== ea.status) {
      exErrors.push(`status expected=${ea.status} actual=${baseAst.completionStatus}`);
    }
    if (typeof ea.uiBlockCount === 'number' && summary.uiBlockCount !== ea.uiBlockCount) {
      exErrors.push(`uiBlockCount expected=${ea.uiBlockCount} actual=${summary.uiBlockCount}`);
    }
    if (typeof ea.jsBlockCount === 'number' && summary.jsBlockCount !== ea.jsBlockCount) {
      exErrors.push(`jsBlockCount expected=${ea.jsBlockCount} actual=${summary.jsBlockCount}`);
    }
    if (typeof ea.markdownCount === 'number' && summary.markdownCount !== ea.markdownCount) {
      exErrors.push(`markdownCount expected=${ea.markdownCount} actual=${summary.markdownCount}`);
    }
    if (typeof ea.distinctBlockScopeCount === 'number' && summary.distinctBlockScopeCount !== ea.distinctBlockScopeCount) {
      exErrors.push(`distinctBlockScopeCount expected=${ea.distinctBlockScopeCount} actual=${summary.distinctBlockScopeCount}`);
    }
    for (const s of ea.stateNames || []) {
      if (!summary.stateNames.includes(s)) exErrors.push(`missing state "${s}"`);
    }
    for (const d of ea.derivedNames || []) {
      if (!summary.derivedNames.includes(d)) exErrors.push(`missing derived "${d}"`);
    }
    for (const r of ea.resourceKinds || []) {
      if (!summary.resourceKinds.includes(r)) exErrors.push(`missing resource kind "${r}"`);
    }
    const errDiags = baseAst.diagnostics.filter((d) => d.severity === 'error');
    if (errDiags.length > 0) {
      exErrors.push(`unexpected error diagnostics: ${errDiags.map((d) => `${d.code}:${d.message}`).join('; ')}`);
    }

    exampleAsts[ex.id] = baseAst;
    if (exErrors.length === 0) {
      report.examplesValidation.passed += 1;
    } else {
      report.examplesValidation.failed += 1;
    }
    report.examplesValidation.details.push({
      id: ex.id,
      title: ex.title,
      passed: exErrors.length === 0,
      status: baseAst.completionStatus,
      executionEligibility: baseAst.executionEligibility,
      summary,
      commitBoundary: baseAst.commitBoundary,
      resourcePrefetchCount: (baseAst.resourcePrefetchPlan || []).length,
      errors: exErrors,
    });
  }

  // 3. Validate streaming-golden-prefixes.json
  const goldenDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'streaming-golden-prefixes.json'), 'utf8'),
  );
  for (const prog of goldenDoc.progressions) {
    for (const st of prog.steps || []) {
      report.goldenPrefixesValidation.totalSteps += 1;
      const ast = analyzeDocument(st.prefix, { streamTermination: st.streamTermination });
      const errs = [];
      if (!validators.validateAst(ast)) errs.push('ast schema failed');
      errs.push(...checkSpanInvariants(ast, st.prefix));
      if (ast.completionStatus !== st.expectedDocumentStatus) {
        errs.push(`status expected=${st.expectedDocumentStatus} actual=${ast.completionStatus}`);
      }
      if (ast.executionEligibility !== st.expectedExecutionEligibility) {
        errs.push(`exec expected=${st.expectedExecutionEligibility} actual=${ast.executionEligibility}`);
      }
      if (ast.commitBoundary.pendingTailKind !== st.expectedPendingTailKind) {
        errs.push(`pendingTail expected=${st.expectedPendingTailKind} actual=${ast.commitBoundary.pendingTailKind}`);
      }
      if (ast.commitBoundary.committedNodeIds.length !== st.expectedCommittedNodeCount) {
        errs.push(`committedNodes expected=${st.expectedCommittedNodeCount} actual=${ast.commitBoundary.committedNodeIds.length}`);
      }
      if (JSON.stringify(ast.children.map((c) => c.type)) !== JSON.stringify(st.expectedTopLevelTypes)) {
        errs.push(`topTypes expected=${JSON.stringify(st.expectedTopLevelTypes)} actual=${JSON.stringify(ast.children.map((c) => c.type))}`);
      }
      if (st.assertJsBlockExecutionEligibility) {
        const js = ast.children.find((c) => c.type === 'JavaScriptBlock');
        if (!js || js.executionEligibility !== st.assertJsBlockExecutionEligibility) {
          errs.push(`jsBlock exec expected=${st.assertJsBlockExecutionEligibility} actual=${js?.executionEligibility}`);
        }
      }
      if (st.assertNodeIdAtTopIndex) {
        const target = ast.children[st.assertNodeIdAtTopIndex.index];
        if (!target || target.identity.nodeId !== st.assertNodeIdAtTopIndex.nodeId) {
          errs.push(`nodeId expected=${st.assertNodeIdAtTopIndex.nodeId} actual=${target?.identity?.nodeId}`);
        }
        if (target && Boolean(target.syntheticAutoClosed) !== st.assertNodeIdAtTopIndex.syntheticAutoClosed) {
          errs.push(`syntheticAutoClosed expected=${st.assertNodeIdAtTopIndex.syntheticAutoClosed} actual=${target.syntheticAutoClosed}`);
        }
      }
      if (errs.length === 0) report.goldenPrefixesValidation.passedSteps += 1;
      else report.goldenPrefixesValidation.failedSteps += 1;
      report.goldenPrefixesValidation.details.push({
        progressionId: prog.id,
        step: st.step,
        label: st.label,
        passed: errs.length === 0,
        status: ast.completionStatus,
        executionEligibility: ast.executionEligibility,
        commitBoundary: ast.commitBoundary,
        errors: errs,
      });
    }

    for (const bs of prog.byteSplitSteps || []) {
      report.goldenPrefixesValidation.totalSteps += 1;
      const rawBytes = Uint8Array.from(Buffer.from(bs.hexBytes, 'hex'));
      const singleByteChunks = Array.from(rawBytes, (b) => new Uint8Array([b]));
      const ast = analyzeDocument(singleByteChunks, { streamTermination: bs.streamTermination });
      const errs = [];
      if (!validators.validateAst(ast)) errs.push('ast schema failed');
      errs.push(...checkSpanInvariants(ast));
      if (ast.completionStatus !== bs.expectedDocumentStatus) {
        errs.push(`status expected=${bs.expectedDocumentStatus} actual=${ast.completionStatus}`);
      }
      if (ast.commitBoundary.pendingTailKind !== bs.expectedPendingTailKind) {
        errs.push(`pendingTail expected=${bs.expectedPendingTailKind} actual=${ast.commitBoundary.pendingTailKind}`);
      }
      for (const code of bs.expectedDiagnosticCodes || []) {
        if (!ast.diagnostics.some((d) => d.code === code)) errs.push(`missing diag ${code}`);
      }
      if (typeof bs.expectedTotalBytes === 'number' && ast.sourceMeta.totalBytes !== bs.expectedTotalBytes) {
        errs.push(`totalBytes expected=${bs.expectedTotalBytes} actual=${ast.sourceMeta.totalBytes}`);
      }
      if (errs.length === 0) report.goldenPrefixesValidation.passedSteps += 1;
      else report.goldenPrefixesValidation.failedSteps += 1;
      report.goldenPrefixesValidation.details.push({
        progressionId: prog.id,
        step: bs.step,
        label: bs.label,
        passed: errs.length === 0,
        status: ast.completionStatus,
        commitBoundary: ast.commitBoundary,
        errors: errs,
      });
    }
  }

  // 4. Validate 126-case conformance corpus across all 5 chunkings + full assertion consumption
  const corpusDoc = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  const canonicalAstBundle = {
    specVersion: '1.0.0',
    examples: exampleAsts,
    corpus: {},
    streamingPrefixes: {},
  };

  for (const c of corpusDoc.cases) {
    tracker.recordDeclarations(c);
    report.corpusValidation.totalBaseCases += 1;
    if (c.category === 'valid_complete') report.corpusValidation.validComplete += 1;
    else if (c.category === 'invalid_complete') report.corpusValidation.invalidComplete += 1;
    else if (c.category === 'streaming_prefix') report.corpusValidation.streamingPrefix += 1;

    const caseErrs = [];
    if (!validators.validateCorpusCase(c)) {
      caseErrs.push(`corpus-case.schema.json failed: ${JSON.stringify(validators.validateCorpusCase.errors)}`);
    }

    const term = c.streamTermination || 'EOF_NORMAL';
    const opts = {
      streamTermination: term,
      ...(c.resourceLimitsOverride ? { resourceLimits: c.resourceLimitsOverride } : {}),
    };

    const chunkings = generateAllFiveChunkings(c.input);
    let baseCanonical = null;
    let baseAst = null;

    for (const [mode, chunks] of Object.entries(chunkings)) {
      report.corpusValidation.chunkVariantsChecked += 1;
      const ast = analyzeDocument(chunks, opts);
      const canonical = JSON.stringify(ast);
      if (baseCanonical === null) {
        baseCanonical = canonical;
        baseAst = ast;
      } else if (canonical !== baseCanonical) {
        report.corpusValidation.chunkInvarianceFailures += 1;
        caseErrs.push(`chunking "${mode}" diverged from "whole"`);
      }
    }

    if (!validators.validateAst(baseAst)) {
      report.corpusValidation.astSchemaFailures += 1;
      caseErrs.push(`ast.schema.json failed: ${JSON.stringify(validators.validateAst.errors)}`);
    }
    const spanErrs = checkSpanInvariants(baseAst, c.input);
    if (spanErrs.length > 0) {
      report.corpusValidation.spanInvariantFailures += spanErrs.length;
      caseErrs.push(...spanErrs);
    }

    // Intermediate prefix check + REAL stitched [prefix, continuation] parse for streaming_prefix cases!
    let prefixAst = null;
    let stitchedAst = null;
    if (c.category === 'streaming_prefix') {
      const pChunkings = generateAllFiveChunkings(c.prefix);
      let pCanonical = null;
      for (const [mode, chunks] of Object.entries(pChunkings)) {
        const pAst = analyzeDocument(chunks, {
          streamTermination: 'STREAMING',
          ...(c.resourceLimitsOverride ? { resourceLimits: c.resourceLimitsOverride } : {}),
        });
        const str = JSON.stringify(pAst);
        if (pCanonical === null) {
          pCanonical = str;
          prefixAst = pAst;
        } else if (str !== pCanonical) {
          report.corpusValidation.chunkInvarianceFailures += 1;
          caseErrs.push(`[prefix] chunking "${mode}" diverged from "whole"`);
        }
      }
      if (!validators.validateAst(prefixAst)) {
        report.corpusValidation.astSchemaFailures += 1;
        caseErrs.push(`[prefix] ast.schema.json failed: ${JSON.stringify(validators.validateAst.errors)}`);
      }
      const pSpanErrs = checkSpanInvariants(prefixAst, c.prefix);
      if (pSpanErrs.length > 0) {
        report.corpusValidation.spanInvariantFailures += pSpanErrs.length;
        caseErrs.push(...pSpanErrs.map((e) => `[prefix] ${e}`));
      }
      // Explicitly construct full stream from prefix + continuation as two real byte chunks!
      if (typeof c.prefix === 'string' && typeof c.continuation === 'string') {
        const prefixBuf = new Uint8Array(Buffer.from(c.prefix, 'utf8'));
        const contBuf = new Uint8Array(Buffer.from(c.continuation, 'utf8'));
        stitchedAst = analyzeDocument([prefixBuf, contBuf], opts);
        report.corpusValidation.continuationStitchedRunsChecked += 1;
      }
      canonicalAstBundle.streamingPrefixes[c.id] = prefixAst;
    }

    caseErrs.push(...verifyCaseAgainstExpectations(c, baseAst, prefixAst, tracker, stitchedAst));
    canonicalAstBundle.corpus[c.id] = baseAst;

    if (caseErrs.length === 0) {
      report.corpusValidation.passedBaseCases += 1;
    } else {
      report.corpusValidation.failedBaseCases += 1;
      report.corpusValidation.failures.push({ id: c.id, category: c.category, errors: caseErrs });
    }
  }

  const coverageBody = tracker.buildReport();
  const assertionCoverageReport = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_node_validator.mjs'),
    reportKind: 'assertion-field-coverage-audit',
    allPassed: coverageBody.unconsumedNormativeCount === 0,
    sampleCounts: {
      corpusCasesAudited: report.corpusValidation.totalBaseCases,
      totalFieldPathsObserved: coverageBody.totalFieldPathsObserved,
      normativeFieldPaths: coverageBody.normativeFieldPaths,
      nonNormativeFieldPaths: coverageBody.nonNormativeFieldPaths,
      unconsumedNormativeCount: coverageBody.unconsumedNormativeCount,
      skipped: 0,
    },
    beforeAfterComparison: {
      reviewBaselineCommit: 'bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb',
      beforeUnconsumedNormativeFields: [
        'continuation',
        'expectedRecovery.mode',
        'finalExpectation.uiBlockCount',
        'finalExpectation.jsBlockCount',
      ],
      afterUnconsumedNormativeFields: coverageBody.unconsumedNormativeFields,
    },
    failedSamples: coverageBody.unconsumedNormativeFields,
    skippedSamples: [],
    ...coverageBody,
  };

  report.assertionFieldCoverageSummary = {
    normativeFieldPaths: coverageBody.normativeFieldPaths,
    unconsumedNormativeCount: coverageBody.unconsumedNormativeCount,
    unconsumedNormativeFields: coverageBody.unconsumedNormativeFields,
  };

  report.allPassed =
    report.schemaValidation.componentRegistry.valid &&
    report.examplesValidation.failed === 0 &&
    report.goldenPrefixesValidation.failedSteps === 0 &&
    report.corpusValidation.failedBaseCases === 0 &&
    report.corpusValidation.chunkInvarianceFailures === 0 &&
    report.corpusValidation.astSchemaFailures === 0 &&
    report.corpusValidation.spanInvariantFailures === 0 &&
    coverageBody.unconsumedNormativeCount === 0;

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.mkdirSync(intermediateDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'node_validation_report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(resultsDir, 'assertion-field-coverage-report.json'),
    JSON.stringify(assertionCoverageReport, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(intermediateDir, 'canonical_ast_bundle.json'),
    JSON.stringify(canonicalAstBundle, null, 2) + '\n',
    'utf8',
  );

  return { report, assertionCoverageReport };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--corpus-path' && args[i + 1]) opts.corpusPath = path.resolve(args[++i]);
    else if (args[i] === '--results-dir' && args[i + 1]) opts.resultsDir = path.resolve(args[++i]);
    else if (args[i] === '--intermediate-dir' && args[i + 1]) opts.intermediateDir = path.resolve(args[++i]);
  }
  const { report, assertionCoverageReport } = runFullNodeValidation(opts);
  console.log(
    JSON.stringify(
      {
        allPassed: report.allPassed,
        componentRegistryValid: report.schemaValidation.componentRegistry.valid,
        examples: `${report.examplesValidation.passed}/${report.examplesValidation.total} (${report.examplesValidation.chunkVariantsChecked} chunked runs)`,
        goldenPrefixes: `${report.goldenPrefixesValidation.passedSteps}/${report.goldenPrefixesValidation.totalSteps}`,
        corpus: `${report.corpusValidation.passedBaseCases}/${report.corpusValidation.totalBaseCases} (valid=${report.corpusValidation.validComplete}, invalid=${report.corpusValidation.invalidComplete}, streaming=${report.corpusValidation.streamingPrefix}, chunkVariants=${report.corpusValidation.chunkVariantsChecked}, continuationStitched=${report.corpusValidation.continuationStitchedRunsChecked})`,
        assertionFieldCoverage: {
          normativeFieldPaths: assertionCoverageReport.normativeFieldPaths,
          unconsumedNormativeCount: assertionCoverageReport.unconsumedNormativeCount,
          unconsumedNormativeFields: assertionCoverageReport.unconsumedNormativeFields,
        },
        failures: report.corpusValidation.failures.slice(0, 10),
        exampleFailures: report.examplesValidation.details.filter((d) => !d.passed),
        goldenFailures: report.goldenPrefixesValidation.details.filter((d) => !d.passed),
      },
      null,
      2,
    ),
  );
  process.exit(report.allPassed ? 0 : 1);
}
