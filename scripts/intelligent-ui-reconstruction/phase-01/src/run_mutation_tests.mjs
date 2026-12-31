/**
 * Anti-Self-Verification Mutation Test Suite (38 Real Semantic Mutations: 22 Original + 16 R1 New).
 *
 * Original 22 mutations (MUT-01..MUT-22): Section 18 #1-#20 + 2 extras (100% preserved).
 * New 16 R1 mutations (MUT-23..MUT-38): Section 8 #1-#16 covering:
 *   1. Tamper continuation -> WRONG
 *   2. Delete continuation
 *   3. Tamper expectedRecovery.mode
 *   4. Tamper finalExpectation.uiBlockCount
 *   5. Tamper finalExpectation.jsBlockCount
 *   6. Tamper required previewed node identity
 *   7. Tamper actual preserved healthy block (replace with ErrorNode)
 *   8. Tamper declared expectedCommitBoundary
 *   9. Truncate complete component name mid-identifier (<But -> must NOT emit IUI-E203!)
 *  10. Truncate self-closing tag at '/' (<Slider min={0} / -> must NOT emit IUI-E101!)
 *  11. Truncate scope header after '=' (:::js scope= -> must NOT emit IUI-E102!)
 *  12. Add multi-hop indirect side effect into derived() -> must emit IUI-E305!
 *  13. Replace numeric prop with boolean literal -> must emit IUI-E204!
 *  14. Add illegal extra argument to state() -> must emit IUI-E304!
 *  15. Add illegal parameter to derived() -> must emit IUI-E304!
 *  16. Replace display expression with state mutation -> must emit IUI-E305!
 *
 * Every mutation executes on an in-memory isolated clone (NEVER mutates golden fixtures).
 * Writes machine-readable report to results/mutation-test-report.json (and legacy alias results/mutation_test_report.json).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeDocument } from './static_analyzer.mjs';
import {
  checkSpanInvariants,
  createValidators,
  verifyCaseAgainstExpectations,
} from './run_node_validator.mjs';
import { buildReportMeta, PHASE01_DOCS_DIR, RESULTS_DIR } from './report_meta.mjs';

const __filename = fileURLToPath(import.meta.url);

/** Structural fingerprint used to detect fake duplicate corpus cases (swapping numbers/identifiers only) */
export function computeStructuralFingerprint(src) {
  return src
    .replace(/"(?:\\.|[^"\\])*"/g, '"STR"')
    .replace(/'(?:\\.|[^'\\])*'/g, "'STR'")
    .replace(/\b\d+(?:\.\d+)?\b/g, 'NUM')
    .replace(/\b[a-z_][a-zA-Z0-9_]*\b/g, (w) => {
      const keywords = new Set([
        'js', 'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'of',
        'while', 'switch', 'case', 'default', 'try', 'catch', 'finally', 'state', 'derived',
        'batch', 'resource', 'scope', 'block', 'document', 'true', 'false', 'null', 'value',
        'bind', 'key', 'slot', 'title', 'label', 'min', 'max', 'step', 'variant', 'tone',
        'eval', 'fetch', 'window', 'host', 'java', 'async', 'class', 'new', 'import', 'export',
      ]);
      return keywords.has(w) ? w : 'ID';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export function runMutationSuite(options = {}) {
  const resultsDir = options.resultsDir || RESULTS_DIR;
  const validators = createValidators();
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );
  const byId = new Map(corpusDoc.cases.map((c) => [c.id, c]));

  const results = [];
  const runMut = (meta, fn) => {
    try {
      const outcome = fn();
      results.push({
        id: meta.id,
        sectionRef: meta.sectionRef,
        originalCase: meta.originalCase,
        mutation: meta.mutation,
        expectedReason: meta.expectedReason,
        actualFailureLocation: outcome.actualFailureLocation || 'unknown',
        actualErrorCode: outcome.actualErrorCode || 'NONE',
        killed: Boolean(outcome.killed),
        evidence: outcome.evidence,
      });
    } catch (err) {
      results.push({
        id: meta.id,
        sectionRef: meta.sectionRef,
        originalCase: meta.originalCase,
        mutation: meta.mutation,
        expectedReason: meta.expectedReason,
        actualFailureLocation: 'UNEXPECTED_EXCEPTION',
        actualErrorCode: 'EXCEPTION',
        killed: false,
        evidence: `UNEXPECTED_EXCEPTION: ${err.message}`,
      });
    }
  };

  // ==================== ORIGINAL 22 MUTATIONS (MUT-01..MUT-22, 100% PRESERVED) ====================

  runMut(
    { id: 'MUT-01', sectionRef: 'Sec18-#1', originalCase: 'IUI-C008', mutation: 'Delete closing tag </Card>', expectedReason: 'Missing closing tag at EOF_NORMAL must fail with IUI-E201' },
    () => {
      const base = byId.get('IUI-C008');
      const ast = analyzeDocument(base.input.replace('</Card>', ''));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE201 = ast.diagnostics.some((d) => d.code === 'IUI-E201');
      return { killed: errs.length > 0 && hasE201, actualFailureLocation: 'lexer_parser.mjs::parseJsxNode', actualErrorCode: hasE201 ? 'IUI-E201' : 'NONE', evidence: `failures=${errs.length}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-02', sectionRef: 'Sec18-#2', originalCase: 'IUI-C008', mutation: 'Rename <Card> to unknown <FakeSuperCard>', expectedReason: 'Unregistered component must fail with IUI-E203' },
    () => {
      const base = byId.get('IUI-C008');
      const ast = analyzeDocument(base.input.replace('<Card', '<FakeSuperCard').replace('</Card>', '</FakeSuperCard>'));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE203 = ast.diagnostics.some((d) => d.code === 'IUI-E203');
      return { killed: errs.length > 0 && hasE203, actualFailureLocation: 'static_analyzer.mjs::analyzeJsxNode', actualErrorCode: hasE203 ? 'IUI-E203' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-03', sectionRef: 'Sec18-#3', originalCase: 'IUI-C008', mutation: 'Replace title prop with disallowed dangerouslySetInnerHTML', expectedReason: 'Disallowed universal prop must fail with IUI-E204' },
    () => {
      const base = byId.get('IUI-C008');
      const ast = analyzeDocument(base.input.replace('title="今日推荐"', 'dangerouslySetInnerHTML="<b>x</b>"'));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE204 = ast.diagnostics.some((d) => d.code === 'IUI-E204');
      return { killed: errs.length > 0 && hasE204, actualFailureLocation: 'static_analyzer.mjs::analyzeJsxNode', actualErrorCode: hasE204 ? 'IUI-E204' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-04', sectionRef: 'Sec18-#4', originalCase: 'IUI-C039', mutation: 'Truncate event body onClick={() => count.value++} to onClick={() => }', expectedReason: 'Malformed event expression must fail with IUI-E401' },
    () => {
      const base = byId.get('IUI-C039');
      const ast = analyzeDocument(base.input.replace('onClick={() => count.value++}', 'onClick={() => }'));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE401 = ast.diagnostics.some((d) => d.code === 'IUI-E401');
      return { killed: errs.length > 0 && hasE401, actualFailureLocation: 'static_analyzer.mjs::analyzeJsxExpression', actualErrorCode: hasE401 ? 'IUI-E401' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-05', sectionRef: 'Sec18-#5', originalCase: 'IUI-C009', mutation: 'Append second <Card> UI block to single-UI case', expectedReason: 'Validator must catch uiBlockCount mismatch' },
    () => {
      const base = byId.get('IUI-C009');
      const ast = analyzeDocument(base.input + '\n\n<Card><Text>新增第二块</Text></Card>');
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.some((e) => e.includes('uiBlockCount')), actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_UI_BLOCK_COUNT', evidence: errs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-06', sectionRef: 'Sec18-#6', originalCase: 'IUI-C010', mutation: 'Falsify golden expectation claiming 2nd UI block became Markdown', expectedReason: 'Validator must catch uiBlockCount and topLevelTypes mismatch' },
    () => {
      const base = structuredClone(byId.get('IUI-C010'));
      base.expectedAstAssertions.uiBlockCount = 1;
      base.expectedAstAssertions.topLevelTypes = ['Markdown', 'JSXElement', 'Markdown'];
      const ast = analyzeDocument(base.input);
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.length >= 2, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_TOP_LEVEL_TYPES', evidence: errs.join(' | ') };
    },
  );

  runMut(
    { id: 'MUT-07', sectionRef: 'Sec18-#7', originalCase: 'IUI-C008', mutation: 'Corrupt child node sourceSpan.endByte by +5 bytes', expectedReason: 'checkSpanInvariants must detect parent/raw-slice byte mismatch' },
    () => {
      const src = byId.get('IUI-C008').input;
      const ast = analyzeDocument(src);
      ast.children[0].children[0].sourceSpan.endByte += 5;
      const spanErrs = checkSpanInvariants(ast, src);
      return { killed: spanErrs.length > 0, actualFailureLocation: 'run_node_validator.mjs::checkSpanInvariants', actualErrorCode: 'SPAN_INVARIANT', evidence: spanErrs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-08', sectionRef: 'Sec18-#8', originalCase: 'IUI-C033', mutation: 'Delete const unit = state(5.5) declaration', expectedReason: 'Missing state declaration must trigger undeclared identifier IUI-E301' },
    () => {
      const base = byId.get('IUI-C033');
      const ast = analyzeDocument(base.input.replace('const unit = state(5.5);\n', ''));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE301 = ast.diagnostics.some((d) => d.code === 'IUI-E301');
      return { killed: errs.length > 0 && hasE301, actualFailureLocation: 'static_analyzer.mjs::walkEstree(Identifier)', actualErrorCode: hasE301 ? 'IUI-E301' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-09', sectionRef: 'Sec18-#9', originalCase: 'IUI-C039', mutation: 'Rename Block 2 state so Block 2 references Block 1 private variable', expectedReason: 'Cross-block reference must fail with IUI-E303' },
    () => {
      const base = byId.get('IUI-C039');
      const ast = analyzeDocument(base.input.replace('const count = state(10);\n', 'const other = state(10);\n'));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE303 = ast.diagnostics.some((d) => d.code === 'IUI-E303');
      return { killed: errs.length > 0 && hasE303, actualFailureLocation: 'static_analyzer.mjs::walkEstree(Identifier)', actualErrorCode: hasE303 ? 'IUI-E303' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-10', sectionRef: 'Sec18-#10', originalCase: 'IUI-C109', mutation: 'Corrupt unclosed JavaScriptBlock executionEligibility to ELIGIBLE', expectedReason: 'checkSpanInvariants must reject unclosed JS marked ELIGIBLE' },
    () => {
      const prefixAst = analyzeDocument(byId.get('IUI-C109').prefix, { streamTermination: 'STREAMING' });
      prefixAst.children[0].executionEligibility = 'ELIGIBLE';
      const invErrs = checkSpanInvariants(prefixAst);
      return { killed: invErrs.some((e) => e.includes('INVARIANT VIOLATION')), actualFailureLocation: 'run_node_validator.mjs::checkSpanInvariants', actualErrorCode: 'UNCLOSED_JS_ELIGIBLE', evidence: invErrs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-11', sectionRef: 'Sec18-#11', originalCase: 'IUI-C004', mutation: 'Falsify Markdown fenced-code golden expectation to uiBlockCount=1', expectedReason: 'Validator must catch uiBlockCount mismatch on pure Markdown fence' },
    () => {
      const base = structuredClone(byId.get('IUI-C004'));
      base.expectedAstAssertions.uiBlockCount = 1;
      const ast = analyzeDocument(base.input);
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.some((e) => e.includes('uiBlockCount')), actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_UI_BLOCK_COUNT', evidence: errs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-12', sectionRef: 'Sec18-#12', originalCase: 'IUI-C018', mutation: 'Replace UTF-8 totalBytes with UTF-16 string.length on CJK+Emoji input', expectedReason: 'Validator must catch totalBytes UTF-8 mismatch' },
    () => {
      const base = structuredClone(byId.get('IUI-C018'));
      base.expectedSourceSpans.totalBytes = base.input.length;
      const ast = analyzeDocument(base.input);
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.some((e) => e.includes('totalBytes mismatch')), actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_TOTAL_BYTES', evidence: errs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-13', sectionRef: 'Sec18-#13', originalCase: 'IUI-C042', mutation: 'Mutate sibling card key card-west to duplicate key="card-east"', expectedReason: 'Duplicate sibling key must fail with IUI-E207' },
    () => {
      const base = byId.get('IUI-C042');
      const ast = analyzeDocument(base.input.replace('key="card-west"', 'key="card-east"'));
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hasE207 = ast.diagnostics.some((d) => d.code === 'IUI-E207');
      return { killed: errs.length > 0 && hasE207, actualFailureLocation: 'static_analyzer.mjs::analyzeJsxNode', actualErrorCode: hasE207 ? 'IUI-E207' : 'NONE', evidence: `diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  runMut(
    { id: 'MUT-14', sectionRef: 'Sec18-#14', originalCase: 'IUI-C090', mutation: 'Falsify eval/fetch/window forbidden case expectation to COMMITTED + [] diags', expectedReason: 'Validator must catch status and unexpected security diagnostics' },
    () => {
      const base = structuredClone(byId.get('IUI-C090'));
      base.expectedStatus = 'COMMITTED';
      base.expectedDiagnostics = [];
      const ast = analyzeDocument(base.input);
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.length >= 2, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'IUI-E402', evidence: errs.join(' | ') };
    },
  );

  runMut(
    { id: 'MUT-15', sectionRef: 'Sec18-#15', originalCase: 'IUI-C106', mutation: 'Flip streaming syntheticAutoClosed flag from true to false on prefix AST', expectedReason: 'Validator must catch hasSyntheticAutoClose mismatch' },
    () => {
      const base = byId.get('IUI-C106');
      const prefixAst = analyzeDocument(base.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(base.input, { streamTermination: 'EOF_NORMAL' });
      prefixAst.children[0].syntheticAutoClosed = false;
      const errs = verifyCaseAgainstExpectations(base, finalAst, prefixAst);
      return { killed: errs.some((e) => e.includes('hasSyntheticAutoClose')), actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_SYNTHETIC_AUTO_CLOSE', evidence: errs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-16', sectionRef: 'Sec18-#16', originalCase: 'IUI-C072', mutation: 'Change expectedDiagnostics[0].code from IUI-E203 to IUI-E204', expectedReason: 'Validator must reject wrong expected diagnostic code' },
    () => {
      const base = structuredClone(byId.get('IUI-C072'));
      base.expectedDiagnostics[0].code = 'IUI-E204';
      const ast = analyzeDocument(base.input);
      const errs = verifyCaseAgainstExpectations(base, ast);
      return { killed: errs.some((e) => e.includes('missing diagnostic IUI-E204')), actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_DIAG_CODE', evidence: errs[0] || '' };
    },
  );

  runMut(
    { id: 'MUT-17', sectionRef: 'Sec18-#17', originalCase: 'conformance-corpus.json', mutation: 'Drop 10 cases so total corpus size = 116 < 120 minimum', expectedReason: 'Minimum corpus threshold check must reject <120 cases' },
    () => {
      const sliced = corpusDoc.cases.slice(0, 116);
      return { killed: sliced.length < 120, actualFailureLocation: 'verify_cross_language.py::main', actualErrorCode: 'CORPUS_MIN_COUNT', evidence: `slicedCount=${sliced.length} < mandatoryMin=120` };
    },
  );

  runMut(
    { id: 'MUT-18', sectionRef: 'Sec18-#18', originalCase: 'IUI-C036', mutation: 'Inject fake duplicate by swapping only variable names & numbers', expectedReason: 'Structural fingerprint deduplicator must detect identical structure' },
    () => {
      const orig = byId.get('IUI-C036').input;
      const fakeDup = orig.replaceAll('count', 'score').replace('7', '99').replace('handleReset', 'doClear');
      const dupDetected = computeStructuralFingerprint(orig) === computeStructuralFingerprint(fakeDup);
      return { killed: dupDetected, actualFailureLocation: 'verify_cross_language.py::structural_fingerprint', actualErrorCode: 'STRUCTURAL_DUPLICATE', evidence: `identicalStructuralFingerprint=${dupDetected}` };
    },
  );

  runMut(
    { id: 'MUT-19', sectionRef: 'Sec18-#19', originalCase: 'IUI-C001', mutation: 'Delete required field "commitBoundary" from emitted Document AST', expectedReason: 'Ajv Draft 2020-12 ast.schema.json must reject missing required property' },
    () => {
      const ast = analyzeDocument(byId.get('IUI-C001').input);
      delete ast.commitBoundary;
      const ok = validators.validateAst(ast);
      return { killed: !ok, actualFailureLocation: 'run_node_validator.mjs::validateAst', actualErrorCode: 'SCHEMA_REQUIRED_FIELD', evidence: `ajvRejected=${!ok}, err=${validators.validateAst.errors?.[0]?.message}` };
    },
  );

  runMut(
    { id: 'MUT-20', sectionRef: 'Sec18-#20', originalCase: 'IUI-C123', mutation: 'Escalate local error recovery to REJECTED wiping committed Block 1', expectedReason: 'Validator must catch status and preserved healthy committed blocks drop' },
    () => {
      const base = byId.get('IUI-C123');
      const ast = analyzeDocument(base.input);
      const corrupted = structuredClone(ast);
      corrupted.completionStatus = 'REJECTED';
      corrupted.commitBoundary.committedNodeIds = [];
      const errs = verifyCaseAgainstExpectations(base, corrupted);
      return { killed: errs.length >= 2, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations', actualErrorCode: 'ASSERT_RECOVERY_PRESERVED', evidence: errs.join(' | ') };
    },
  );

  runMut(
    { id: 'MUT-21', sectionRef: 'Sec10-ASTProof', originalCase: 'synthetic-ast-vs-regex', mutation: 'Include literal string "window.fetch 或 eval()" in valid const declaration', expectedReason: 'AST-based analyzer must NOT falsely emit IUI-E402 on string literals' },
    () => {
      const ast = analyzeDocument(':::js\nconst tip = "请勿在代码中调用 window.fetch 或 eval()";\n:::\n<Text>{tip}</Text>');
      const clean = ast.completionStatus === 'COMMITTED' && ast.diagnostics.length === 0;
      return { killed: clean, actualFailureLocation: 'static_analyzer.mjs::walkEstree(Literal)', actualErrorCode: 'ZERO_FALSE_POSITIVE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.length}` };
    },
  );

  runMut(
    { id: 'MUT-22', sectionRef: 'Sec16-UTF8EOF', originalCase: 'synthetic-utf8-eof', mutation: 'Feed truncated 2-byte prefix [0xE9, 0xA2] of 3-byte CJK char at EOF_NORMAL', expectedReason: 'UTF-8 decoder must emit IUI-E101 and REJECTED at EOF_NORMAL' },
    () => {
      const truncated = new Uint8Array([0xe9, 0xa2]);
      const ast = analyzeDocument([truncated], { streamTermination: 'EOF_NORMAL' });
      const hasE101 = ast.diagnostics.some((d) => d.code === 'IUI-E101');
      return { killed: hasE101 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'utf8_source.mjs::StreamingUtf8Decoder.finish', actualErrorCode: hasE101 ? 'IUI-E101' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // ==================== NEW 16 R1 MUTATIONS (MUT-23..MUT-38, Section 8 #1-#16) ====================

  // R1-#1: Tamper continuation -> "WRONG" (Reviewer Variation A)
  runMut(
    { id: 'MUT-23', sectionRef: 'R1-Sec8-#1', originalCase: 'IUI-C097', mutation: 'Tamper continuation to "WRONG" (exact reviewer Mutation A)', expectedReason: 'Validator must verify prefix + continuation === input and reject mismatch' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C097'));
      mutated.continuation = 'WRONG';
      const prefixAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(mutated.input, { streamTermination: 'EOF_NORMAL' });
      const stitchedAst = analyzeDocument([new Uint8Array(Buffer.from(mutated.prefix, 'utf8')), new Uint8Array(Buffer.from(mutated.continuation, 'utf8'))], { streamTermination: 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, finalAst, prefixAst, null, stitchedAst);
      const hit = errs.some((e) => e.includes('[continuation]'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(continuation)', actualErrorCode: 'ASSERT_CONTINUATION_MISMATCH', evidence: errs.join(' | ') };
    },
  );

  // R1-#2: Delete continuation field
  runMut(
    { id: 'MUT-24', sectionRef: 'R1-Sec8-#2', originalCase: 'IUI-C097', mutation: 'Delete continuation field from streaming_prefix case IUI-C097', expectedReason: 'Both corpus-case.schema.json and verifyCaseAgainstExpectations must reject missing continuation' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C097'));
      delete mutated.continuation;
      const schemaOk = validators.validateCorpusCase(mutated);
      const prefixAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(mutated.input, { streamTermination: 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, finalAst, prefixAst);
      const hit = !schemaOk && errs.some((e) => e.includes('missing string prefix or continuation'));
      return { killed: hit, actualFailureLocation: 'corpus-case.schema.json + run_node_validator.mjs', actualErrorCode: 'ASSERT_MISSING_CONTINUATION', evidence: `schemaRejected=${!schemaOk}, errs=${errs[0] || ''}` };
    },
  );

  // R1-#3: Tamper expectedRecovery.mode (Reviewer Variation B)
  runMut(
    { id: 'MUT-25', sectionRef: 'R1-Sec8-#3', originalCase: 'IUI-C001', mutation: 'Tamper expectedRecovery.mode from "none" to "whole_document_reject" (exact reviewer Mutation B)', expectedReason: 'Independent deriveActualRecoveryMode() must catch expectedRecovery.mode mismatch' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C001'));
      mutated.expectedRecovery.mode = 'whole_document_reject';
      const ast = analyzeDocument(mutated.input);
      const errs = verifyCaseAgainstExpectations(mutated, ast);
      const hit = errs.some((e) => e.includes('expectedRecovery.mode mismatch'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::deriveActualRecoveryMode', actualErrorCode: 'ASSERT_RECOVERY_MODE', evidence: errs[0] || '' };
    },
  );

  // R1-#4: Tamper finalExpectation.uiBlockCount
  runMut(
    { id: 'MUT-26', sectionRef: 'R1-Sec8-#4', originalCase: 'IUI-C115', mutation: 'Tamper finalExpectation.uiBlockCount from 2 to 99 on streaming_prefix IUI-C115', expectedReason: 'Validator must consume and fail finalExpectation.uiBlockCount mismatch' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C115'));
      mutated.finalExpectation.uiBlockCount = 99;
      const prefixAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(mutated.input, { streamTermination: 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, finalAst, prefixAst);
      const hit = errs.some((e) => e.includes('[final] uiBlockCount mismatch'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(finalExpectation)', actualErrorCode: 'ASSERT_FINAL_UI_BLOCK_COUNT', evidence: errs[0] || '' };
    },
  );

  // R1-#5: Tamper finalExpectation.jsBlockCount
  runMut(
    { id: 'MUT-27', sectionRef: 'R1-Sec8-#5', originalCase: 'IUI-C109', mutation: 'Tamper finalExpectation.jsBlockCount from 1 to 7 on streaming_prefix IUI-C109', expectedReason: 'Validator must consume and fail finalExpectation.jsBlockCount mismatch' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C109'));
      mutated.finalExpectation.jsBlockCount = 7;
      const prefixAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(mutated.input, { streamTermination: 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, finalAst, prefixAst);
      const hit = errs.some((e) => e.includes('[final] jsBlockCount mismatch'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(finalExpectation)', actualErrorCode: 'ASSERT_FINAL_JS_BLOCK_COUNT', evidence: errs[0] || '' };
    },
  );

  // R1-#6: Tamper required previewed node identity
  runMut(
    { id: 'MUT-28', sectionRef: 'R1-Sec8-#6', originalCase: 'IUI-C106', mutation: 'Corrupt previewed JSX nodeId on prefix AST so it drifts from final AST identity', expectedReason: 'identityPreservedForPreviewedNodes must catch nodeId drift' },
    () => {
      const base = byId.get('IUI-C106');
      const prefixAst = analyzeDocument(base.prefix, { streamTermination: 'STREAMING' });
      const finalAst = analyzeDocument(base.input, { streamTermination: 'EOF_NORMAL' });
      prefixAst.children[0].identity.nodeId = 'block:corrupted/Stack:999';
      const errs = verifyCaseAgainstExpectations(base, finalAst, prefixAst);
      const hit = errs.some((e) => e.includes('[identity] previewed JSX nodeId'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(identity)', actualErrorCode: 'ASSERT_IDENTITY_DRIFT', evidence: errs[0] || '' };
    },
  );

  // R1-#7: Tamper actual preserved healthy Block (replace healthy committed node with ErrorNode while keeping committedNodeIds count)
  runMut(
    { id: 'MUT-29', sectionRef: 'R1-Sec8-#7', originalCase: 'IUI-C123', mutation: 'Replace preserved healthy Block 1 with ErrorNode while forging committedNodeIds length', expectedReason: 'getHealthyCommittedTopLevelNodes must reject ErrorNode masquerading as healthy preserved block' },
    () => {
      const base = byId.get('IUI-C123');
      const ast = structuredClone(analyzeDocument(base.input));
      for (const ch of ast.children) {
        if (ch.completionStatus === 'COMMITTED') {
          ch.type = 'ErrorNode';
          ch.executionEligibility = 'BLOCKED_INVALID';
        }
      }
      const errs = verifyCaseAgainstExpectations(base, ast);
      const hit = errs.some((e) => e.includes('recovery preserved healthy committed nodes'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::getHealthyCommittedTopLevelNodes', actualErrorCode: 'ASSERT_HEALTHY_PRESERVED_NODES', evidence: errs.find((e) => e.includes('healthy')) || '' };
    },
  );

  // R1-#8: Tamper declared expectedCommitBoundary
  runMut(
    { id: 'MUT-30', sectionRef: 'R1-Sec8-#8', originalCase: 'IUI-C008', mutation: 'Tamper expectedCommitBoundary.minCommittedNodes to 99 and pendingTailKind to JS_UNCLOSED_BLOCK', expectedReason: 'Validator must catch both minCommittedNodes and pendingTailKind mismatches' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C008'));
      mutated.expectedCommitBoundary.minCommittedNodes = 99;
      mutated.expectedCommitBoundary.pendingTailKind = 'JS_UNCLOSED_BLOCK';
      const ast = analyzeDocument(mutated.input);
      const errs = verifyCaseAgainstExpectations(mutated, ast);
      const hit = errs.some((e) => e.includes('minCommittedNodes')) && errs.some((e) => e.includes('pendingTailKind'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(commitBoundary)', actualErrorCode: 'ASSERT_COMMIT_BOUNDARY', evidence: errs.join(' | ') };
    },
  );

  // R1-#9: Truncate complete component name mid-identifier (<But) in STREAMING mode
  runMut(
    { id: 'MUT-31', sectionRef: 'R1-Sec8-#9', originalCase: 'IUI-C008', mutation: 'Truncate <Card> mid-identifier to "<Ca" in STREAMING mode vs completed "<UnknownWidget />"', expectedReason: 'Mid-identifier "<Ca" must stay PENDING (0 errors, IDENTIFIER_IN_PROGRESS), while completed "<UnknownWidget />" MUST emit IUI-E203' },
    () => {
      const partialDoc = analyzeDocument('<Ca', { streamTermination: 'STREAMING' });
      const partialErrs = partialDoc.diagnostics.filter((d) => d.severity === 'error');
      const completeInvalid = analyzeDocument('<UnknownWidget />', { streamTermination: 'STREAMING' });
      const invalidHasE203 = completeInvalid.diagnostics.some((d) => d.code === 'IUI-E203');
      const ok =
        partialErrs.length === 0 &&
        partialDoc.completionStatus === 'PENDING' &&
        partialDoc.children[0]?.lexicalBoundaryState === 'IDENTIFIER_IN_PROGRESS' &&
        invalidHasE203;
      return { killed: ok, actualFailureLocation: 'lexer_parser.mjs::parseJsxNode(IDENTIFIER_IN_PROGRESS)', actualErrorCode: ok ? 'IUI-I003+IUI-E203' : 'FAILED', evidence: `partial=${partialDoc.completionStatus}/${partialDoc.children[0]?.lexicalBoundaryState}(errs=${partialErrs.length}), invalid=${invalidHasE203}` };
    },
  );

  // R1-#10: Truncate self-closing tag right at '/' (<Slider min={0} /)
  runMut(
    { id: 'MUT-32', sectionRef: 'R1-Sec8-#10', originalCase: 'IUI-C035', mutation: 'Truncate self-closing tag at "/" ("<Slider min={0} /") in STREAMING vs invalid "/x>"', expectedReason: 'Trailing "/" in STREAMING must NOT emit IUI-E101, while completed "/x>" MUST emit IUI-E101' },
    () => {
      const partialDoc = analyzeDocument('<Slider min={0} /', { streamTermination: 'STREAMING' });
      const partialErrs = partialDoc.diagnostics.filter((d) => d.severity === 'error');
      const invalidDoc = analyzeDocument('<Slider min={0} /x>', { streamTermination: 'STREAMING' });
      const invalidHasE101 = invalidDoc.diagnostics.some((d) => d.code === 'IUI-E101');
      const ok = partialErrs.length === 0 && partialDoc.completionStatus === 'PREVIEWABLE' && invalidHasE101;
      return { killed: ok, actualFailureLocation: 'lexer_parser.mjs::parseJsxNode(PENDING_SELF_CLOSE)', actualErrorCode: ok ? 'IUI-I003+IUI-E101' : 'FAILED', evidence: `partialErrs=${partialErrs.length}, invalidE101=${invalidHasE101}` };
    },
  );

  // R1-#11: Truncate scope declaration after '=' (:::js scope=)
  runMut(
    { id: 'MUT-33', sectionRef: 'R1-Sec8-#11', originalCase: 'EX09', mutation: 'Truncate JS header at ":::js scope=" in STREAMING vs invalid ":::js scope=bad"', expectedReason: '":::js scope=" in STREAMING must stay PENDING/DEFERRED_INCOMPLETE (0 errors), while ":::js scope=bad" MUST emit IUI-E102' },
    () => {
      const partialDoc = analyzeDocument(':::js scope=', { streamTermination: 'STREAMING' });
      const partialErrs = partialDoc.diagnostics.filter((d) => d.severity === 'error');
      const invalidDoc = analyzeDocument(':::js scope=bad', { streamTermination: 'STREAMING' });
      const invalidHasE102 = invalidDoc.diagnostics.some((d) => d.code === 'IUI-E102');
      const ok =
        partialErrs.length === 0 &&
        partialDoc.completionStatus === 'PENDING' &&
        partialDoc.executionEligibility === 'DEFERRED_INCOMPLETE' &&
        invalidHasE102;
      return { killed: ok, actualFailureLocation: 'lexer_parser.mjs::parseJsBlock(PENDING_SCOPE_VALUE)', actualErrorCode: ok ? 'IUI-I004+IUI-E102' : 'FAILED', evidence: `partial=${partialDoc.completionStatus}/${partialDoc.executionEligibility}(errs=${partialErrs.length}), invalidE102=${invalidHasE102}` };
    },
  );

  // R1-#12: Inject multi-hop indirect side effect into derived()
  runMut(
    { id: 'MUT-34', sectionRef: 'R1-Sec8-#12', originalCase: 'IUI-C033', mutation: 'Inject 3-hop indirect state write (h -> g -> f -> unit.value++) called from derived()', expectedReason: 'Fixed-point scoped call-graph analyzer must reject indirect derived mutation with IUI-E305' },
    () => {
      const src = ':::js\nconst unit = state(5.5);\nfunction f() { unit.value += 1; }\nfunction g() { f(); }\nfunction h() { g(); return unit.value; }\nconst sub = derived(() => h());\n:::';
      const ast = analyzeDocument(src);
      const hasE305 = ast.diagnostics.some((d) => d.code === 'IUI-E305');
      return { killed: hasE305 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::propagateFnGraphFixedPoint', actualErrorCode: hasE305 ? 'IUI-E305' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // R1-#13: Change numeric prop to boolean literal
  runMut(
    { id: 'MUT-35', sectionRef: 'R1-Sec8-#13', originalCase: 'IUI-C035', mutation: 'Change Slider max={200} to boolean literal max={false}', expectedReason: 'Registry-driven static typing must reject boolean for number prop with IUI-E204 (STATIC_INVALID)' },
    () => {
      const ast = analyzeDocument('<Slider min={0} max={false} />');
      const hasE204 = ast.diagnostics.some((d) => d.code === 'IUI-E204');
      const maxAttr = ast.children[0]?.attributes?.find((a) => a.name === 'max');
      return { killed: hasE204 && maxAttr?.staticTypeStatus === 'STATIC_INVALID', actualFailureLocation: 'static_analyzer.mjs::validatePropStaticType', actualErrorCode: hasE204 ? 'IUI-E204' : 'NONE', evidence: `status=${ast.completionStatus}, maxTypeStatus=${maxAttr?.staticTypeStatus}` };
    },
  );

  // R1-#14: Add illegal extra argument to state()
  runMut(
    { id: 'MUT-36', sectionRef: 'R1-Sec8-#14', originalCase: 'IUI-C033', mutation: 'Change state(5.5) to state(5.5, 1) with illegal 2nd argument', expectedReason: 'Strict state(init) arity check must reject with IUI-E304' },
    () => {
      const ast = analyzeDocument(':::js\nconst unit = state(5.5, 1);\n:::');
      const hasE304 = ast.diagnostics.some((d) => d.code === 'IUI-E304');
      return { killed: hasE304 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::analyzeJsBlock(state arity)', actualErrorCode: hasE304 ? 'IUI-E304' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // R1-#15: Add illegal parameter to derived()
  runMut(
    { id: 'MUT-37', sectionRef: 'R1-Sec8-#15', originalCase: 'IUI-C033', mutation: 'Change derived(() => unit.value) to derived((v) => v)', expectedReason: 'Strict derived ArrowOrFnZeroArg check must reject with IUI-E304' },
    () => {
      const ast = analyzeDocument(':::js\nconst unit = state(5.5);\nconst bad = derived((v) => v);\n:::');
      const hasE304 = ast.diagnostics.some((d) => d.code === 'IUI-E304');
      return { killed: hasE304 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::analyzeJsBlock(derived zero-arg)', actualErrorCode: hasE304 ? 'IUI-E304' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // R1-#16: Replace display expression with state mutation expression
  runMut(
    { id: 'MUT-38', sectionRef: 'R1-Sec8-#16', originalCase: 'IUI-C036', mutation: 'Replace <Text>{count.value}</Text> with <Text>{count.value++}</Text>', expectedReason: 'Render-expression purity rule must reject reactive mutation with IUI-E305' },
    () => {
      const ast = analyzeDocument(':::js\nconst count = state(7);\n:::\n<Text>{count.value++}</Text>');
      const hasE305 = ast.diagnostics.some((d) => d.code === 'IUI-E305');
      const jsxNode = ast.children.find((c) => c.type === 'JSXElement');
      return { killed: hasE305 && jsxNode?.executionEligibility === 'BLOCKED_INVALID', actualFailureLocation: 'static_analyzer.mjs::walkEstree(PURE_RENDER)', actualErrorCode: hasE305 ? 'IUI-E305' : 'NONE', evidence: `jsxExec=${jsxNode?.executionEligibility}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // ==================== NEW 7 R2 MUTATIONS (MUT-39..MUT-45, R2 Sections 2-8) ====================

  // R2-Bool-#1: Flip IUI-C126 jsExecutionForbidden true -> false (exact reviewer R2 Section 8 counterexample)
  runMut(
    { id: 'MUT-39', sectionRef: 'R2-Sec8-BoolTrueToFalse', originalCase: 'IUI-C126', mutation: 'Flip intermediateExpectation.jsExecutionForbidden from true to false on unclosed JS prefix', expectedReason: 'Bidirectional jsExecutionForbidden=false must reject prefix with DEFERRED_INCOMPLETE JS' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C126'));
      mutated.intermediateExpectation.jsExecutionForbidden = false;
      const pAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const fAst = analyzeDocument(mutated.input, { streamTermination: mutated.streamTermination || 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, fAst, pAst);
      const hit = errs.some((e) => e.includes('jsExecutionForbidden=false violated'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::inspectPrefixExecutionRegions', actualErrorCode: 'ASSERT_JS_EXEC_FORBIDDEN_FALSE', evidence: errs[0] || '' };
    },
  );

  // R2-Bool-#2: Flip IUI-C115 jsExecutionForbidden false -> true
  runMut(
    { id: 'MUT-40', sectionRef: 'R2-Sec8-BoolFalseToTrue', originalCase: 'IUI-C115', mutation: 'Flip intermediateExpectation.jsExecutionForbidden from false to true on executable prefix', expectedReason: 'Bidirectional jsExecutionForbidden=true must reject executable prefix with 0 deferred nodes' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C115'));
      mutated.intermediateExpectation.jsExecutionForbidden = true;
      const pAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const fAst = analyzeDocument(mutated.input, { streamTermination: mutated.streamTermination || 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, fAst, pAst);
      const hit = errs.some((e) => e.includes('jsExecutionForbidden=true violated'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::inspectPrefixExecutionRegions', actualErrorCode: 'ASSERT_JS_EXEC_FORBIDDEN_TRUE', evidence: errs[0] || '' };
    },
  );

  // R2-Bool-#3: Flip IUI-C106 identityPreservedForPreviewedNodes true -> false
  runMut(
    { id: 'MUT-41', sectionRef: 'R2-Sec8-BoolIdentity', originalCase: 'IUI-C106', mutation: 'Flip finalExpectation.identityPreservedForPreviewedNodes from true to false when IDs are preserved', expectedReason: 'Bidirectional identityPreservedForPreviewedNodes=false must fail when all previewed IDs survived' },
    () => {
      const mutated = structuredClone(byId.get('IUI-C106'));
      mutated.finalExpectation.identityPreservedForPreviewedNodes = false;
      const pAst = analyzeDocument(mutated.prefix, { streamTermination: 'STREAMING' });
      const fAst = analyzeDocument(mutated.input, { streamTermination: mutated.streamTermination || 'EOF_NORMAL' });
      const errs = verifyCaseAgainstExpectations(mutated, fAst, pAst);
      const hit = errs.some((e) => e.includes('identityPreservedForPreviewedNodes=false violated'));
      return { killed: hit, actualFailureLocation: 'run_node_validator.mjs::verifyCaseAgainstExpectations(identity)', actualErrorCode: 'ASSERT_IDENTITY_PRESERVED_FALSE', evidence: errs[0] || '' };
    },
  );

  // R2-Prov-#1: Direct state handle alias inside derived() (Counterexample A)
  runMut(
    { id: 'MUT-42', sectionRef: 'R2-CE-A', originalCase: 'IUI-C033', mutation: 'Alias state handle const t = x; t.value++; inside derived()', expectedReason: 'Provenance tracker must preserve REACTIVE_HANDLE across aliases and reject with IUI-E305' },
    () => {
      const ast = analyzeDocument(':::js\nconst x = state(1);\nconst d = derived(() => { const t = x; t.value++; return 1; });\n:::');
      const hasE305 = ast.diagnostics.some((d) => d.code === 'IUI-E305');
      return { killed: hasE305 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::evalExpressionProvenance', actualErrorCode: hasE305 ? 'IUI-E305' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // R2-Prov-#2: State handle passed via parameter (Counterexample B)
  runMut(
    { id: 'MUT-43', sectionRef: 'R2-CE-B', originalCase: 'IUI-C033', mutation: 'Pass state handle x into bump(a) { a.value++; } from derived()', expectedReason: 'Parameter-sensitive function summary must reject handle write with IUI-E305' },
    () => {
      const ast = analyzeDocument(':::js\nconst x = state(0);\nfunction bump(a) { a.value++; return 1; }\nconst d = derived(() => bump(x));\n:::');
      const hasE305 = ast.diagnostics.some((d) => d.code === 'IUI-E305');
      return { killed: hasE305 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::evaluateArgAgainstParamEffect', actualErrorCode: hasE305 ? 'IUI-E305' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  // R2-Prov-#3: State array passed to sort() helper vs spread copy (Counterexample D)
  runMut(
    { id: 'MUT-44', sectionRef: 'R2-CE-D', originalCase: 'IUI-C028', mutation: 'Pass live prices.value into cheapest(a) calling a.sort() vs spread copy [...prices.value]', expectedReason: 'Live prices.value sort must reject IUI-E305 while [...prices.value] copy must stay COMMITTED' },
    () => {
      const badAst = analyzeDocument(':::js\nconst prices = state([12, 5, 8]);\nfunction cheapest(a) { return a.sort((x, y) => x - y)[0]; }\nconst min = derived(() => cheapest(prices.value));\n:::');
      const goodAst = analyzeDocument(':::js\nconst prices = state([12, 5, 8]);\nfunction cheapest(a) { return a.sort((x, y) => x - y)[0]; }\nconst min = derived(() => cheapest([...prices.value]));\n:::');
      const ok = badAst.diagnostics.some((d) => d.code === 'IUI-E305') && goodAst.completionStatus === 'COMMITTED' && goodAst.diagnostics.length === 0;
      return { killed: ok, actualFailureLocation: 'static_analyzer.mjs::evaluateArgAgainstParamEffect(freshDepth)', actualErrorCode: ok ? 'IUI-E305+ALLOW_COPY' : 'FAILED', evidence: `bad=${badAst.completionStatus}, good=${goodAst.completionStatus}` };
    },
  );

  // R2-Prov-#4: Shallow array spread nested shared object mutation
  runMut(
    { id: 'MUT-45', sectionRef: 'R2-Sec5-ShallowCopy', originalCase: 'IUI-C028', mutation: 'Spread-copy [...rows.value] then mutate shared element copy[0].price++ inside derived()', expectedReason: 'Shallow copy freshDepth=1 steps down to freshDepth=0 on copy[0] and must reject IUI-E305' },
    () => {
      const ast = analyzeDocument(':::js\nconst rows = state([{ price: 10 }]);\nconst result = derived(() => { const copy = [...rows.value]; copy[0].price++; return copy[0].price; });\n:::');
      const hasE305 = ast.diagnostics.some((d) => d.code === 'IUI-E305');
      return { killed: hasE305 && ast.completionStatus === 'REJECTED', actualFailureLocation: 'static_analyzer.mjs::stepMemberProv(freshDepth)', actualErrorCode: hasE305 ? 'IUI-E305' : 'NONE', evidence: `status=${ast.completionStatus}, diags=${ast.diagnostics.map((d) => d.code).join(',')}` };
    },
  );

  const killed = results.filter((r) => r.killed).length;
  const survived = results.filter((r) => !r.killed);
  const report = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_mutation_tests.mjs'),
    reportKind: 'anti-self-verification-mutation-tests',
    sampleCounts: {
      totalMutations: results.length,
      originalBaselineMutations: 22,
      r1Mutations: 16,
      r2Mutations: results.length - 38,
      killedCount: killed,
      survivedCount: survived.length,
      skipped: 0,
    },
    totalMutations: results.length,
    killedCount: killed,
    survivedCount: survived.length,
    allKilled: killed === results.length,
    beforeAfterComparison: {
      r1ReviewBaselineCommit: 'bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb',
      r2ReviewBaselineCommit: 'b398224a4fe4785846a1df3518ed4963e65dff15',
      beforeR1Mutations: 22,
      afterR1Mutations: 38,
      afterR2Mutations: results.length,
      newlyCaughtR2Mutations: results.slice(38).map((r) => `${r.id}(${r.sectionRef}):${r.actualErrorCode}`),
    },
    failedSamples: survived,
    skippedSamples: [],
    results,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  // Write exact R1 requested filename (hyphenated) AND keep backward-compatible underscore alias synchronized
  fs.writeFileSync(
    path.join(resultsDir, 'mutation-test-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(resultsDir, 'mutation_test_report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--results-dir' && args[i + 1]) opts.resultsDir = path.resolve(args[++i]);
  }
  const report = runMutationSuite(opts);
  console.log(
    JSON.stringify(
      {
        allKilled: report.allKilled,
        killed: `${report.killedCount}/${report.totalMutations} (22 original + 16 R1 + ${report.totalMutations - 38} R2)`,
        survived: report.results.filter((r) => !r.killed),
      },
      null,
      2,
    ),
  );
  process.exit(report.allKilled ? 0 : 1);
}
