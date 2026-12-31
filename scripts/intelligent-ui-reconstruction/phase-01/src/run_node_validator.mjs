/**
 * Node.js Offline Reference Validator for IUI Language Specification v1.0 (Phase 01).
 *
 * Performs genuine, non-executing offline verification:
 * 1. Validates JSON Schemas (Draft 2020-12) and component-registry.json via Ajv 2020.
 * 2. Validates all 12 complex examples across all 5 UTF-8 byte chunking strategies.
 * 3. Validates all step-by-step streaming golden prefix progressions (including raw UTF-8 mid-byte splits).
 * 4. Validates all 126 conformance corpus cases against corpus-case.schema.json,
 *    runs every case across all 5 chunking strategies (asserting byte-identical canonical AST),
 *    runs intermediate streaming prefix + continuation checks on all streaming cases,
 *    and validates every emitted AST against ast.schema.json.
 * 5. Never mutates golden fixtures; exits non-zero on ANY failed assertion.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

import { generateAllFiveChunkings } from './chunkers.mjs';
import { analyzeDocument, SPEC_DIR } from './static_analyzer.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PHASE01_SCRIPTS_DIR = path.resolve(__dirname, '..');
const REPO_ROOT_DIR = path.resolve(PHASE01_SCRIPTS_DIR, '..', '..', '..');
const PHASE01_DOCS_DIR = path.resolve(SPEC_DIR, '..');
const RESULTS_DIR = path.join(PHASE01_SCRIPTS_DIR, 'results');
const INTERMEDIATE_DIR = path.join(REPO_ROOT_DIR, 'var', 'verify', 'phase-01');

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

export function verifyCaseAgainstExpectations(caseDef, doc, prefixDoc = null) {
  const failures = [];
  const summary = collectAstSummary(doc);

  // 1. Expected Document status
  if (doc.completionStatus !== caseDef.expectedStatus) {
    failures.push(`status mismatch: expected=${caseDef.expectedStatus} actual=${doc.completionStatus}`);
  }

  // 2. Expected Diagnostics
  const expectedDiags = caseDef.expectedDiagnostics || [];
  if (expectedDiags.length === 0) {
    const unexpectedErrors = doc.diagnostics.filter((d) => d.severity === 'error');
    if (unexpectedErrors.length > 0) {
      failures.push(`unexpected error diagnostics: ${unexpectedErrors.map((d) => `${d.code}:${d.message}`).join('; ')}`);
    }
  } else {
    for (const exp of expectedDiags) {
      const matched = doc.diagnostics.filter((d) => d.code === exp.code && d.severity === exp.severity);
      const minCount = exp.minCount || 1;
      if (matched.length < minCount) {
        failures.push(
          `missing diagnostic ${exp.code} (${exp.severity}, minCount=${minCount}); actual=${JSON.stringify(doc.diagnostics.map((d) => d.code))}`,
        );
      }
      if (typeof exp.recoverable === 'boolean' && matched.some((d) => d.recoverable !== exp.recoverable)) {
        failures.push(`diagnostic ${exp.code} recoverable flag mismatch (expected ${exp.recoverable})`);
      }
    }
  }

  // 3. Expected AST Assertions
  const a = caseDef.expectedAstAssertions || {};
  if (a.topLevelTypes && JSON.stringify(summary.topLevelTypes) !== JSON.stringify(a.topLevelTypes)) {
    failures.push(`topLevelTypes mismatch: expected=${JSON.stringify(a.topLevelTypes)} actual=${JSON.stringify(summary.topLevelTypes)}`);
  }
  if (typeof a.uiBlockCount === 'number' && summary.uiBlockCount !== a.uiBlockCount) {
    failures.push(`uiBlockCount mismatch: expected=${a.uiBlockCount} actual=${summary.uiBlockCount}`);
  }
  if (typeof a.jsBlockCount === 'number' && summary.jsBlockCount !== a.jsBlockCount) {
    failures.push(`jsBlockCount mismatch: expected=${a.jsBlockCount} actual=${summary.jsBlockCount}`);
  }
  if (typeof a.markdownCount === 'number' && summary.markdownCount !== a.markdownCount) {
    failures.push(`markdownCount mismatch: expected=${a.markdownCount} actual=${summary.markdownCount}`);
  }
  if (a.stateNames) {
    for (const s of a.stateNames) {
      if (!summary.stateNames.includes(s)) failures.push(`missing state declaration "${s}" (actual=${JSON.stringify(summary.stateNames)})`);
    }
  }
  if (a.derivedNames) {
    for (const d of a.derivedNames) {
      if (!summary.derivedNames.includes(d)) failures.push(`missing derived declaration "${d}" (actual=${JSON.stringify(summary.derivedNames)})`);
    }
  }
  if (a.resourceKinds) {
    for (const r of a.resourceKinds) {
      if (!summary.resourceKinds.includes(r)) failures.push(`missing resource kind "${r}" (actual=${JSON.stringify(summary.resourceKinds)})`);
    }
  }
  if (a.componentNames) {
    for (const c of a.componentNames) {
      if (!summary.componentNames.includes(c)) failures.push(`missing component "${c}" (actual=${JSON.stringify(summary.componentNames)})`);
    }
  }
  if (a.allJsExecutionEligibility && JSON.stringify(summary.allJsExecutionEligibility) !== JSON.stringify(a.allJsExecutionEligibility)) {
    failures.push(`allJsExecutionEligibility mismatch: expected=${JSON.stringify(a.allJsExecutionEligibility)} actual=${JSON.stringify(summary.allJsExecutionEligibility)}`);
  }
  if (typeof a.hasSyntheticAutoClose === 'boolean' && summary.hasSyntheticAutoClose !== a.hasSyntheticAutoClose) {
    failures.push(`hasSyntheticAutoClose mismatch: expected=${a.hasSyntheticAutoClose} actual=${summary.hasSyntheticAutoClose}`);
  }
  if (typeof a.distinctBlockScopeCount === 'number' && summary.distinctBlockScopeCount !== a.distinctBlockScopeCount) {
    failures.push(`distinctBlockScopeCount mismatch: expected=${a.distinctBlockScopeCount} actual=${summary.distinctBlockScopeCount}`);
  }
  if (a.documentScopeSymbols) {
    for (const sym of a.documentScopeSymbols) {
      if (!summary.documentScopeSymbols.includes(sym)) {
        failures.push(`missing document-scope symbol "${sym}" (actual=${JSON.stringify(summary.documentScopeSymbols)})`);
      }
    }
  }

  // 4. Source Spans
  const sp = caseDef.expectedSourceSpans;
  if (sp) {
    if (doc.sourceMeta.totalBytes !== sp.totalBytes) {
      failures.push(`totalBytes mismatch: expected=${sp.totalBytes} actual=${doc.sourceMeta.totalBytes}`);
    }
    if (typeof sp.hasBom === 'boolean' && doc.sourceMeta.hasBom !== sp.hasBom) {
      failures.push(`hasBom mismatch: expected=${sp.hasBom} actual=${doc.sourceMeta.hasBom}`);
    }
    if (sp.lineEndingStyle && doc.sourceMeta.lineEndingStyle !== sp.lineEndingStyle) {
      failures.push(`lineEndingStyle mismatch: expected=${sp.lineEndingStyle} actual=${doc.sourceMeta.lineEndingStyle}`);
    }
    if (typeof sp.firstNodeStartByte === 'number' && doc.children[0]?.sourceSpan.startByte !== sp.firstNodeStartByte) {
      failures.push(`firstNodeStartByte mismatch: expected=${sp.firstNodeStartByte} actual=${doc.children[0]?.sourceSpan.startByte}`);
    }
  }

  // 5. Commit Boundary & Recovery
  const cb = caseDef.expectedCommitBoundary;
  if (cb) {
    if (doc.commitBoundary.committedNodeIds.length < cb.minCommittedNodes) {
      failures.push(`committedNodeIds count ${doc.commitBoundary.committedNodeIds.length} < minCommittedNodes ${cb.minCommittedNodes}`);
    }
    if (doc.commitBoundary.pendingTailKind !== cb.pendingTailKind) {
      failures.push(`pendingTailKind mismatch: expected=${cb.pendingTailKind} actual=${doc.commitBoundary.pendingTailKind}`);
    }
  }
  if (caseDef.expectedRecovery?.preservedCommittedBlocksMin) {
    if (doc.commitBoundary.committedNodeIds.length < caseDef.expectedRecovery.preservedCommittedBlocksMin) {
      failures.push(
        `recovery preserved committed blocks ${doc.commitBoundary.committedNodeIds.length} < ${caseDef.expectedRecovery.preservedCommittedBlocksMin}`,
      );
    }
  }

  // 6. Streaming intermediate + continuation identity check
  if (prefixDoc && caseDef.intermediateExpectation && caseDef.finalExpectation) {
    const ie = caseDef.intermediateExpectation;
    const fe = caseDef.finalExpectation;
    const pSummary = collectAstSummary(prefixDoc);
    if (prefixDoc.completionStatus !== ie.status) {
      failures.push(`[prefix] status mismatch: expected=${ie.status} actual=${prefixDoc.completionStatus}`);
    }
    if (prefixDoc.commitBoundary.pendingTailKind !== ie.pendingTailKind) {
      failures.push(`[prefix] pendingTailKind mismatch: expected=${ie.pendingTailKind} actual=${prefixDoc.commitBoundary.pendingTailKind}`);
    }
    if (ie.jsExecutionForbidden) {
      // Check that incomplete tail/JS is NEVER ELIGIBLE
      const unclosedJsEligible = prefixDoc.children.some(
        (c) => c.type === 'JavaScriptBlock' && !c.closed && c.executionEligibility === 'ELIGIBLE',
      );
      if (unclosedJsEligible) {
        failures.push('[prefix] SECURITY VIOLATION: unclosed JS block marked ELIGIBLE');
      }
      if (prefixDoc.executionEligibility === 'ELIGIBLE') {
        failures.push('[prefix] expected overall executionEligibility != ELIGIBLE while JS/expr incomplete');
      }
    }
    if (typeof ie.hasSyntheticAutoClose === 'boolean' && pSummary.hasSyntheticAutoClose !== ie.hasSyntheticAutoClose) {
      failures.push(`[prefix] hasSyntheticAutoClose mismatch: expected=${ie.hasSyntheticAutoClose} actual=${pSummary.hasSyntheticAutoClose}`);
    }
    if (typeof ie.minCommittedNodes === 'number' && prefixDoc.commitBoundary.committedNodeIds.length < ie.minCommittedNodes) {
      failures.push(`[prefix] committedNodes ${prefixDoc.commitBoundary.committedNodeIds.length} < ${ie.minCommittedNodes}`);
    }
    for (const code of ie.diagnosticCodes || []) {
      if (!prefixDoc.diagnostics.some((d) => d.code === code)) {
        failures.push(`[prefix] missing expected diagnostic ${code} (actual=${JSON.stringify(prefixDoc.diagnostics.map((d) => d.code))})`);
      }
    }

    // Final expectation checks
    if (doc.completionStatus !== fe.status) {
      failures.push(`[final] status mismatch: expected=${fe.status} actual=${doc.completionStatus}`);
    }
    if (doc.commitBoundary.pendingTailKind !== fe.pendingTailKind) {
      failures.push(`[final] pendingTailKind mismatch: expected=${fe.pendingTailKind} actual=${doc.commitBoundary.pendingTailKind}`);
    }
    if (typeof fe.hasSyntheticAutoClose === 'boolean' && summary.hasSyntheticAutoClose !== fe.hasSyntheticAutoClose) {
      failures.push(`[final] hasSyntheticAutoClose mismatch: expected=${fe.hasSyntheticAutoClose} actual=${summary.hasSyntheticAutoClose}`);
    }
    if (fe.identityPreservedForPreviewedNodes) {
      // Every JSXElement previewed in prefix MUST keep the exact same identity.nodeId in final doc!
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
      const finIds = new Set(collectJsxIds(doc.children));
      for (const pid of preIds) {
        if (!finIds.has(pid)) {
          failures.push(`[identity] previewed JSX nodeId "${pid}" changed or disappeared upon stream completion!`);
        }
      }
    }
  }

  return failures;
}

export function runFullNodeValidation() {
  const validators = createValidators();
  const report = {
    specVersion: '1.0.0',
    validatorRuntime: `node ${process.version}`,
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
      chunkInvarianceFailures: 0,
      astSchemaFailures: 0,
      spanInvariantFailures: 0,
      failures: [],
    },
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
      // Feed 1 byte at a time to test true streaming UTF-8 byte boundary holdback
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

  // 4. Validate 126-case conformance corpus across all 5 chunkings
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );
  const canonicalAstBundle = {
    specVersion: '1.0.0',
    examples: exampleAsts,
    corpus: {},
    streamingPrefixes: {},
  };

  for (const c of corpusDoc.cases) {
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

    // Intermediate prefix check for streaming_prefix cases (also verified across 5 chunkings!)
    let prefixAst = null;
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
      canonicalAstBundle.streamingPrefixes[c.id] = prefixAst;
    }

    caseErrs.push(...verifyCaseAgainstExpectations(c, baseAst, prefixAst));
    canonicalAstBundle.corpus[c.id] = baseAst;

    if (caseErrs.length === 0) {
      report.corpusValidation.passedBaseCases += 1;
    } else {
      report.corpusValidation.failedBaseCases += 1;
      report.corpusValidation.failures.push({ id: c.id, category: c.category, errors: caseErrs });
    }
  }

  report.allPassed =
    report.schemaValidation.componentRegistry.valid &&
    report.examplesValidation.failed === 0 &&
    report.goldenPrefixesValidation.failedSteps === 0 &&
    report.corpusValidation.failedBaseCases === 0 &&
    report.corpusValidation.chunkInvarianceFailures === 0 &&
    report.corpusValidation.astSchemaFailures === 0 &&
    report.corpusValidation.spanInvariantFailures === 0;

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.mkdirSync(INTERMEDIATE_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(RESULTS_DIR, 'node_validation_report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(INTERMEDIATE_DIR, 'canonical_ast_bundle.json'),
    JSON.stringify(canonicalAstBundle, null, 2) + '\n',
    'utf8',
  );

  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const report = runFullNodeValidation();
  console.log(
    JSON.stringify(
      {
        allPassed: report.allPassed,
        componentRegistryValid: report.schemaValidation.componentRegistry.valid,
        examples: `${report.examplesValidation.passed}/${report.examplesValidation.total} (${report.examplesValidation.chunkVariantsChecked} chunked runs)`,
        goldenPrefixes: `${report.goldenPrefixesValidation.passedSteps}/${report.goldenPrefixesValidation.totalSteps}`,
        corpus: `${report.corpusValidation.passedBaseCases}/${report.corpusValidation.totalBaseCases} (valid=${report.corpusValidation.validComplete}, invalid=${report.corpusValidation.invalidComplete}, streaming=${report.corpusValidation.streamingPrefix}, chunkVariants=${report.corpusValidation.chunkVariantsChecked})`,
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
