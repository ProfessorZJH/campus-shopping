/**
 * Static Semantics & Grammar Conformance Test Suite for Phase 01 R1 (P01-02, P01-04, P01-05).
 *
 * Emits two machine-readable reports:
 * 1. results/static-semantics-report.json
 *    - P01-02: Scoped call-graph + fixed-point indirect side-effect suite (18 cases)
 *    - P01-04: Registry-driven component static typing suite (17 cases)
 *    - P01-05: EBNF / builtin arity / const immutability / 4-context purity suite (16 cases)
 * 2. results/grammar-conformance-report.json
 *    - Formal EBNF production -> implementation -> positive/negative conformance matrix
 *
 * Strictly offline, non-executing (zero eval / Function / VM).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeDocument } from './static_analyzer.mjs';
import { buildReportMeta, RESULTS_DIR } from './report_meta.mjs';

const __filename = fileURLToPath(import.meta.url);

function findAttrStatus(doc, compName, propName) {
  const stack = [...(doc.children || [])];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n) continue;
    if (n.type === 'JSXElement') {
      if (n.componentName === compName) {
        const attr = (n.attributes || []).find((a) => a.name === propName);
        if (attr) return attr.staticTypeStatus || null;
      }
      for (const a of n.attributes || []) {
        if (a.expression?.nestedJsxElements) stack.push(...a.expression.nestedJsxElements);
      }
      for (const ch of n.children || []) stack.push(ch);
    } else if (n.type === 'JSXFragment') {
      for (const ch of n.children || []) stack.push(ch);
    } else if (n.type === 'Expression' && n.nestedJsxElements) {
      stack.push(...n.nestedJsxElements);
    }
  }
  return null;
}

function runCase(tc) {
  const doc = analyzeDocument(tc.source, { streamTermination: tc.streamTermination || 'EOF_NORMAL' });
  const diagCodes = doc.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
  const errs = [];

  if (tc.expectedStatus && doc.completionStatus !== tc.expectedStatus) {
    errs.push(`status expected=${tc.expectedStatus} actual=${doc.completionStatus}`);
  }
  if (tc.expectedJsBlockStatus) {
    const jsNodes = doc.children.filter((c) => c.type === 'JavaScriptBlock');
    if (jsNodes.length === 0 || !jsNodes.some((j) => j.completionStatus === tc.expectedJsBlockStatus)) {
      errs.push(`jsBlock status expected=${tc.expectedJsBlockStatus} actual=${JSON.stringify(jsNodes.map((j) => j.completionStatus))}`);
    }
  }
  if (tc.expectedJsBlockExec) {
    const jsNodes = doc.children.filter((c) => c.type === 'JavaScriptBlock');
    if (jsNodes.length === 0 || !jsNodes.some((j) => j.executionEligibility === tc.expectedJsBlockExec)) {
      errs.push(`jsBlock exec expected=${tc.expectedJsBlockExec} actual=${JSON.stringify(jsNodes.map((j) => j.executionEligibility))}`);
    }
  }
  if (tc.expectedErrorCodes) {
    if (tc.expectedErrorCodes.length === 0) {
      if (diagCodes.length > 0) errs.push(`expected 0 error diags, got ${JSON.stringify(diagCodes)}`);
    } else {
      for (const code of tc.expectedErrorCodes) {
        if (!diagCodes.includes(code)) {
          errs.push(`missing expected error code ${code} (actual=${JSON.stringify(diagCodes)})`);
        }
      }
    }
  }
  if (tc.expectedAttrTypeChecks) {
    for (const chk of tc.expectedAttrTypeChecks) {
      const actualStatus = findAttrStatus(doc, chk.component, chk.prop);
      if (actualStatus !== chk.expectedStaticTypeStatus) {
        errs.push(
          `attr ${chk.component}.${chk.prop} staticTypeStatus expected=${chk.expectedStaticTypeStatus} actual=${actualStatus}`,
        );
      }
    }
  }

  return {
    id: tc.id,
    group: tc.group,
    description: tc.description,
    expectedOutcome: tc.expectedStatus === 'COMMITTED' ? 'ALLOW' : 'REJECT',
    passed: errs.length === 0,
    actualStatus: doc.completionStatus,
    actualExecutionEligibility: doc.executionEligibility,
    actualErrorCodes: diagCodes,
    errors: errs,
  };
}

export function runStaticSemanticsSuite(options = {}) {
  const resultsDir = options.resultsDir || RESULTS_DIR;
  // 1. P01-02 Indirect Derived Side-Effect & Scope-Aware Purity Cases (18 cases)
  const p0102Cases = [
    {
      id: 'SEM-P02-01',
      group: 'P01-02_indirect_side_effects',
      description: 'Direct state write inside derived()',
      source: ':::js\nconst x = state(0);\nconst d = derived(() => { x.value++; return x.value; });\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-02',
      group: 'P01-02_indirect_side_effects',
      description: '1-level indirect state write inside derived() (f -> x.value++)',
      source: ':::js\nconst x = state(0);\nfunction f() { x.value++; return x.value; }\nconst d = derived(() => f());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-03',
      group: 'P01-02_indirect_side_effects',
      description: '2-level indirect state write inside derived() (exact reviewer counterexample: g -> f -> x.value++)',
      source: ':::js\nconst x = state(0);\nfunction f() { x.value++; }\nfunction g() { f(); }\nconst d = derived(() => g());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-04',
      group: 'P01-02_indirect_side_effects',
      description: '5-level indirect state write chain inside derived() (f5 -> f4 -> f3 -> f2 -> f1 -> x.value++)',
      source: ':::js\nconst x = state(0);\nfunction f1() { x.value += 1; }\nfunction f2() { return f1(); }\nfunction f3() { return f2(); }\nfunction f4() { return f3(); }\nfunction f5() { return f4(); }\nconst d = derived(() => f5());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-05',
      group: 'P01-02_indirect_side_effects',
      description: 'Arrow function multi-hop indirect state write inside derived()',
      source: ':::js\nconst x = state(0);\nconst stepA = () => { x.value = 9; };\nconst stepB = () => stepA();\nconst d = derived(() => stepB());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-06',
      group: 'P01-02_indirect_side_effects',
      description: 'Const function alias indirect state write (const alias = f)',
      source: ':::js\nconst x = state(0);\nconst f = () => { x.value++; };\nconst alias = f;\nconst d = derived(() => alias());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-07',
      group: 'P01-02_indirect_side_effects',
      description: 'Cross-block document-scope mutating helper called inside block derived()',
      source: ':::js scope="document"\nconst shared = state(1);\nfunction bumpShared() { shared.value++; }\n:::\n:::js\nconst d = derived(() => bumpShared());\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-08',
      group: 'P01-02_indirect_side_effects',
      description: 'Pure multi-level helper calls inside derived() remain ALLOWED',
      source: ':::js\nconst x = state(4);\nfunction addTax(v) { return v * 1.1; }\nfunction round2(v) { return Number(v.toFixed(2)); }\nfunction computeFinal(v) { return round2(addTax(v)); }\nconst d = derived(() => computeFinal(x.value));\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-09',
      group: 'P01-02_indirect_side_effects',
      description: 'Pure mutual recursion cycle (a <-> b) terminates cleanly and stays ALLOWED',
      source: ':::js\nconst n = state(4);\nfunction isEven(k) { return k === 0 ? true : isOdd(k - 1); }\nfunction isOdd(k) { return k === 0 ? false : isEven(k - 1); }\nconst d = derived(() => isEven(n.value));\n:::\n<Text>{d.value ? "偶" : "奇"}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-10',
      group: 'P01-02_indirect_side_effects',
      description: 'Impure mutual recursion cycle (a <-> b where a writes x.value) terminates cleanly and REJECTS',
      source: ':::js\nconst x = state(0);\nfunction a(k) { if (k <= 0) { x.value++; return 0; } return b(k - 1); }\nfunction b(k) { return a(k - 1); }\nconst d = derived(() => b(3));\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-11',
      group: 'P01-02_indirect_side_effects',
      description: 'Local variable shadowing reactive state name (const x = { value: 1 }; x.value++) stays ALLOWED',
      source: ':::js\nconst x = state(10);\nfunction pureShadow() { const x = { value: 1 }; x.value++; return x.value; }\nconst d = derived(() => pureShadow() + x.value);\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-12',
      group: 'P01-02_indirect_side_effects',
      description: 'Local accumulator variable inside derived() stays ALLOWED',
      source: ':::js\nconst nums = state([3, 5, 7]);\nconst total = derived(() => { let acc = 0; for (const n of nums.value) { acc += n; } return acc; });\n:::\n<Text>{total.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-13',
      group: 'P01-02_indirect_side_effects',
      description: 'Local copy sorting ([...items.value].sort and slice().sort) stays ALLOWED',
      source: ':::js\nconst items = state([5, 1, 3]);\nconst asc = derived(() => [...items.value].sort((a, b) => a - b));\nconst desc = derived(() => { const cp = items.value.slice(); cp.sort((a, b) => b - a); return cp; });\n:::\n<Text>{asc.value.join(",")} / {desc.value.join(",")}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-14',
      group: 'P01-02_indirect_side_effects',
      description: 'In-place mutation of reactive state array (local alias push) is REJECTED',
      source: ':::js\nconst items = state([1, 2]);\nfunction mutateAlias() { const ref = items.value; ref.push(3); return ref.length; }\nconst d = derived(() => mutateAlias());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-15',
      group: 'P01-02_indirect_side_effects',
      description: 'Read-only access to reactive state via helper inside derived() stays ALLOWED',
      source: ':::js\nconst a = state(10);\nconst b = state(20);\nfunction sumBoth() { return a.value + b.value; }\nconst total = derived(() => sumBoth());\n:::\n<Text>{total.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-16',
      group: 'P01-02_indirect_side_effects',
      description: 'Same-name function in different scopes: inner pure shadows outer mutating -> ALLOWED',
      source: ':::js\nconst x = state(0);\nfunction helper() { x.value++; }\nfunction wrapper() { function helper() { return 42; } return helper(); }\nconst d = derived(() => wrapper());\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedJsBlockStatus: 'COMMITTED',
      expectedJsBlockExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P02-17',
      group: 'P01-02_indirect_side_effects',
      description: 'Same-name function in different scopes: inner mutating shadows outer pure -> REJECTED',
      source: ':::js\nconst x = state(0);\nfunction helper() { return 42; }\nfunction wrapper() { function helper() { x.value++; return 1; } return helper(); }\nconst d = derived(() => wrapper());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P02-18',
      group: 'P01-02_indirect_side_effects',
      description: 'Unprovable dynamic function call (computed array call fns[0]()) -> conservative IUI-E305',
      source: ':::js\nconst x = state(0);\nfunction bump() { x.value++; }\nconst fns = [bump];\nconst d = derived(() => fns[0]());\n:::',
      expectedStatus: 'REJECTED',
      expectedJsBlockStatus: 'REJECTED',
      expectedJsBlockExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E305'],
    },
  ];

  // 2. P01-04 Component Static Type Validation Cases (17 cases)
  const p0104Cases = [
    {
      id: 'SEM-P04-01',
      group: 'P01-04_component_static_typing',
      description: 'Reviewer counterexample: <Slider min="abc" max={false} /> must be STATIC_INVALID',
      source: '<Slider min="abc" max={false} />',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'min', expectedStaticTypeStatus: 'STATIC_INVALID' },
        { component: 'Slider', prop: 'max', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-02',
      group: 'P01-04_component_static_typing',
      description: 'Bad boolean prop literals (<Card elevated="yes" />, <Button disabled={123} />)',
      source: '<Card elevated="yes"><Button disabled={123}>Go</Button></Card>',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Card', prop: 'elevated', expectedStaticTypeStatus: 'STATIC_INVALID' },
        { component: 'Button', prop: 'disabled', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-03',
      group: 'P01-04_component_static_typing',
      description: 'Invalid enum value string and wrong enum type (number)',
      source: '<Button variant="neon" size={99}>Click</Button>',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Button', prop: 'variant', expectedStaticTypeStatus: 'STATIC_INVALID' },
        { component: 'Button', prop: 'size', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-04',
      group: 'P01-04_component_static_typing',
      description: 'Disallowed null/undefined on typed props',
      source: '<Slider min={null} max={undefined} />',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'min', expectedStaticTypeStatus: 'STATIC_INVALID' },
        { component: 'Slider', prop: 'max', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-05',
      group: 'P01-04_component_static_typing',
      description: 'Invalid event binding (string literal / number / undeclared event)',
      source: '<Button onClick={123}>Bad</Button>',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E206'],
    },
    {
      id: 'SEM-P04-06',
      group: 'P01-04_component_static_typing',
      description: 'Invalid state binding: bind={derivedVal} rejected as IUI-E304',
      source: ':::js\nconst a = state(10);\nconst d = derived(() => a.value * 2);\n:::\n<Slider bind={d} />',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'bind', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-07',
      group: 'P01-04_component_static_typing',
      description: 'State binding type mismatch: Slider bind={stringState} rejected as IUI-E204',
      source: ':::js\nconst txt = state("hello");\n:::\n<Slider bind={txt} />',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'bind', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-08',
      group: 'P01-04_component_static_typing',
      description: 'Invalid array prop (string passed to Select.options)',
      source: '<Select options="not-an-array" />',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Select', prop: 'options', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-09',
      group: 'P01-04_component_static_typing',
      description: 'Invalid resource_handle literal (number or external URL)',
      source: '<ResourceView resource={123} />',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E406'],
      expectedAttrTypeChecks: [
        { component: 'ResourceView', prop: 'resource', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-10',
      group: 'P01-04_component_static_typing',
      description: 'Union ternary branch with invalid branch rejected (cond ? "primary" : "bogus")',
      source: ':::js\nconst ok = state(true);\n:::\n<Button variant={ok.value ? "primary" : "bogus"}>Go</Button>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Button', prop: 'variant', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-11',
      group: 'P01-04_component_static_typing',
      description: 'Union ternary with all valid branches accepted as STATIC_VALID',
      source: ':::js\nconst ok = state(true);\n:::\n<Button variant={ok.value ? "primary" : "danger"}>Go</Button>',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
      expectedAttrTypeChecks: [
        { component: 'Button', prop: 'variant', expectedStaticTypeStatus: 'STATIC_VALID' },
      ],
    },
    {
      id: 'SEM-P04-12',
      group: 'P01-04_component_static_typing',
      description: 'Valid numeric expressions statically verified as STATIC_VALID',
      source: '<Slider min={0} max={100 + 50} step={Math.max(1, 5)} disabled={false} />',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'min', expectedStaticTypeStatus: 'STATIC_VALID' },
        { component: 'Slider', prop: 'max', expectedStaticTypeStatus: 'STATIC_VALID' },
        { component: 'Slider', prop: 'step', expectedStaticTypeStatus: 'STATIC_VALID' },
        { component: 'Slider', prop: 'disabled', expectedStaticTypeStatus: 'STATIC_VALID' },
      ],
    },
    {
      id: 'SEM-P04-13',
      group: 'P01-04_component_static_typing',
      description: 'Valid dynamic state read & helper call marked RUNTIME_VALIDATION_REQUIRED (allowed)',
      source: ':::js\nconst limit = state(120);\nfunction cap(v) { return v * 2; }\n:::\n<Slider value={limit.value} max={cap(limit.value)} />',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'value', expectedStaticTypeStatus: 'RUNTIME_VALIDATION_REQUIRED' },
        { component: 'Slider', prop: 'max', expectedStaticTypeStatus: 'RUNTIME_VALIDATION_REQUIRED' },
      ],
    },
    {
      id: 'SEM-P04-14',
      group: 'P01-04_component_static_typing',
      description: 'Missing required prop (<Select /> without options) rejected as IUI-E204',
      source: '<Select label="取餐点" />',
      expectedStatus: 'REJECTED',
      expectedExec: 'BLOCKED_INVALID',
      expectedErrorCodes: ['IUI-E204'],
    },
    {
      id: 'SEM-P04-15',
      group: 'P01-04_component_static_typing',
      description: 'Component with all-defaulted optional props (<Slider />) allowed with zero props',
      source: '<Slider />',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P04-16',
      group: 'P01-04_component_static_typing',
      description: 'Const string identifier passed to number prop caught statically',
      source: ':::js\nconst BAD_MIN = "oops";\n:::\n<Slider min={BAD_MIN} />',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'min', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
    {
      id: 'SEM-P04-17',
      group: 'P01-04_component_static_typing',
      description: 'Embedded JSX inside .map() enforces identical registry static typing',
      source: ':::js\nconst rows = [{ id: "a" }];\n:::\n<Stack>{rows.map((r) => <Slider key={r.id} min="bad" />)}</Stack>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E204'],
      expectedAttrTypeChecks: [
        { component: 'Slider', prop: 'min', expectedStaticTypeStatus: 'STATIC_INVALID' },
      ],
    },
  ];

  // 3. P01-05 EBNF / Builtin Arity / Const Immutability / 4-Context Purity Cases (16 cases)
  const p0105Cases = [
    {
      id: 'SEM-P05-01',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Reviewer counterexample: state(0, 1) extra argument rejected as IUI-E304',
      source: ':::js\nconst x = state(0, 1);\n:::\n<Text>{x.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-02',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'state() zero arguments rejected as IUI-E304',
      source: ':::js\nconst x = state();\n:::\n<Text>{x.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-03',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Reviewer counterexample: derived((v) => v) non-zero callback param rejected as IUI-E304',
      source: ':::js\nconst x = state(0);\nconst d = derived((v) => v);\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-04',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'derived(() => 1, 2) extra argument rejected as IUI-E304',
      source: ':::js\nconst d = derived(() => 1, 2);\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-05',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Reviewer counterexample: const k = 1; k = 2; rejected as IUI-E401',
      source: ':::js\nconst k = 1;\nk = 2;\n:::\n<Text>{k}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E401'],
    },
    {
      id: 'SEM-P05-06',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'const k = 1; k++; update expression on const rejected as IUI-E401',
      source: ':::js\nconst k = 1;\nk++;\n:::\n<Text>{k}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E401'],
    },
    {
      id: 'SEM-P05-07',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'let k = 1; k = 2; inside pure helper remains ALLOWED',
      source: ':::js\nconst n = state(2);\nfunction calc(v) { let k = v; k = k * 3; return k; }\nconst d = derived(() => calc(n.value));\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P05-08',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Reviewer counterexample: <Text>{x.value++}</Text> display expression mutation rejected as IUI-E305',
      source: ':::js\nconst x = state(0);\n:::\n<Text>{x.value++}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P05-09',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Indirect mutating helper call inside JSX display expression <Text>{g()}</Text> rejected as IUI-E305',
      source: ':::js\nconst x = state(0);\nfunction f() { x.value++; return x.value; }\nfunction g() { return f(); }\n:::\n<Text>{g()}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P05-10',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'State mutation inside non-event JSX attribute <Slider min={x.value++} /> rejected as IUI-E305',
      source: ':::js\nconst x = state(0);\n:::\n<Slider min={x.value++} />',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P05-11',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Event handler direct & indirect mutation (<Button onClick={() => ...}>) remains ALLOWED',
      source: ':::js\nconst x = state(0);\nfunction bump() { x.value++; }\n:::\n<Button onClick={() => { x.value += 1; bump(); }}>{x.value}</Button>',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P05-12',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Event handler inside .map() embedded JSX remains ALLOWED while render map body stays pure',
      source: ':::js\nconst items = state([{ id: "a", q: 1 }]);\nfunction inc(id) { items.value = items.value.map((it) => it.id === id ? { ...it, q: it.q + 1 } : it); }\n:::\n<Stack>{items.value.map((it) => <Button key={it.id} onClick={() => inc(it.id)}>{it.q}</Button>)}</Stack>',
      expectedStatus: 'COMMITTED',
      expectedExec: 'ELIGIBLE',
      expectedErrorCodes: [],
    },
    {
      id: 'SEM-P05-13',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'Top-level reactive mutation during initialization rejected as IUI-E304',
      source: ':::js\nconst x = state(0);\nx.value = 5;\n:::\n<Text>{x.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-14',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'batch() invalid arity / non-zero-param callback rejected as IUI-E304',
      source: ':::js\nconst x = state(0);\nfunction bad() { batch((v) => { x.value = v; }); }\n:::\n<Button onClick={bad}>Go</Button>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
    },
    {
      id: 'SEM-P05-15',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'batch() called inside derived() rejected as IUI-E305',
      source: ':::js\nconst x = state(0);\nconst d = derived(() => { batch(() => { x.value = 1; }); return x.value; });\n:::\n<Text>{d.value}</Text>',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
    },
    {
      id: 'SEM-P05-16',
      group: 'P01-05_ebnf_and_purity_unification',
      description: 'resource() extra 3rd argument rejected as IUI-E406',
      source: ':::js\nconst r = resource("catalog.sku", { skuId: "s1" }, "extra");\n:::\n<ResourceView resource={r} />',
      expectedStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E406'],
    },
  ];

  const allCases = [...p0102Cases, ...p0104Cases, ...p0105Cases];
  const results = allCases.map(runCase);
  const failed = results.filter((r) => !r.passed);

  const groupSummary = {};
  for (const r of results) {
    if (!groupSummary[r.group]) groupSummary[r.group] = { total: 0, passed: 0, failed: 0 };
    groupSummary[r.group].total += 1;
    if (r.passed) groupSummary[r.group].passed += 1;
    else groupSummary[r.group].failed += 1;
  }

  const staticSemanticsReport = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_static_semantics_tests.mjs'),
    reportKind: 'static-semantics-verification',
    allPassed: failed.length === 0,
    sampleCounts: {
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      skipped: 0,
      byGroup: groupSummary,
    },
    beforeAfterComparison: {
      reviewBaselineCommit: 'bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb',
      baselineGapsClosed: [
        { id: 'P01-02', sample: 'derived(() => g()) where g->f->x.value++', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'P01-04', sample: '<Slider min="abc" max={false} />', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E204, STATIC_INVALID)' },
        { id: 'P01-05a', sample: 'const x = state(0, 1);', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED JSBlock (IUI-E304)' },
        { id: 'P01-05b', sample: 'const d = derived((v) => v);', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED JSBlock (IUI-E304)' },
        { id: 'P01-05c', sample: 'const k = 1; k = 2;', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED JSBlock (IUI-E401)' },
        { id: 'P01-05d', sample: '<Text>{x.value++}</Text>', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED JSXElement (IUI-E305)' },
      ],
    },
    failedSamples: failed,
    skippedSamples: [],
    results,
  };

  // 4. Grammar Conformance Matrix (language.ebnf <-> Acorn <-> static_analyzer)
  const grammarRows = [
    {
      production: 'Document / UTF8_BOM',
      specRef: 'spec/language.ebnf:L42',
      enforcementLayer: 'LexicalParser (StreamingUtf8Decoder + parseDocumentStructure)',
      implementationPath: 'src/utf8_source.mjs::StreamingUtf8Decoder.finish; src/lexer_parser.mjs::parseDocumentStructure',
      validSample: '\uFEFF标题\n<Text>正文</Text>',
      invalidSample: 'a'.repeat(300000),
      expectedInvalidCode: 'IUI-E504',
    },
    {
      production: 'MarkdownFencedCode',
      specRef: 'spec/language.ebnf:L59',
      enforcementLayer: 'LexicalParser (MODE_MD_FENCED_CODE)',
      implementationPath: 'src/lexer_parser.mjs::matchFenceOpen / matchFenceClose',
      validSample: '```jsx\n:::js\nconst a = 1;\n:::\n<Card />\n```',
      invalidSample: ':::iui\nlegacy\n:::',
      expectedInvalidCode: 'IUI-E102',
    },
    {
      production: 'MarkdownInlineCode & MarkdownEscape',
      specRef: 'spec/language.ebnf:L68-L73',
      enforcementLayer: 'LexicalParser (MODE_MD_INLINE_CODE + escape)',
      implementationPath: 'src/lexer_parser.mjs::parseDocumentStructure (steps 2-3)',
      validSample: '行内 `:::js <Card />` 与转义 \\:::js \\<Card>',
      invalidSample: '孤立分隔符 ::: 泄漏',
      expectedInvalidCode: 'IUI-E102',
    },
    {
      production: 'MarkdownRawHtmlTag',
      specRef: 'spec/language.ebnf:L80',
      enforcementLayer: 'LexicalParser (Raw HTML policy)',
      implementationPath: 'src/lexer_parser.mjs::parseDocumentStructure (step 7c)',
      validSample: '提示：<span>已转义良性标签</span>',
      invalidSample: '<script>alert(1)</script>',
      expectedInvalidCode: 'IUI-E405',
    },
    {
      production: 'JavaScriptBlock / JsBlockOpen / JsBlockHeader / JsBlockClose',
      specRef: 'spec/language.ebnf:L89-L110',
      enforcementLayer: 'LexicalParser (MODE_JS_HEADER + MODE_JS_BODY)',
      implementationPath: 'src/lexer_parser.mjs::parseJsBlock',
      validSample: ':::js scope="document" block="shared_1"\nconst a = state(1);\n:::\n<Text>{a.value}</Text>',
      invalidSample: ':::js scope="global"\nconst a = 1;\n:::',
      expectedInvalidCode: 'IUI-E102',
    },
    {
      production: 'StateDeclStmt',
      specRef: 'spec/language.ebnf:L138',
      enforcementLayer: 'Acorn ESTree (syntax) + StaticSemanticAnalyzer (const, arity===1, serializable)',
      implementationPath: 'src/static_analyzer.mjs::analyzeJsBlock (Pass 1 state)',
      validSample: ':::js\nconst count = state(0);\n:::\n<Text>{count.value}</Text>',
      invalidSample: ':::js\nconst count = state(0, 1);\n:::\n<Text>{count.value}</Text>',
      expectedInvalidCode: 'IUI-E304',
    },
    {
      production: 'DerivedDeclStmt & ArrowOrFnZeroArg',
      specRef: 'spec/language.ebnf:L139,L149',
      enforcementLayer: 'Acorn ESTree (syntax) + StaticSemanticAnalyzer (const, arity===1, 0 params, pure call-graph, DAG)',
      implementationPath: 'src/static_analyzer.mjs::analyzeJsBlock (Pass 2) + propagateFnGraphFixedPoint',
      validSample: ':::js\nconst n = state(2);\nconst dbl = derived(() => n.value * 2);\n:::\n<Text>{dbl.value}</Text>',
      invalidSample: ':::js\nconst n = state(2);\nconst dbl = derived((v) => v * 2);\n:::\n<Text>{dbl.value}</Text>',
      expectedInvalidCode: 'IUI-E304',
    },
    {
      production: 'ResourceDeclStmt',
      specRef: 'spec/language.ebnf:L140',
      enforcementLayer: 'Acorn ESTree (syntax) + StaticSemanticAnalyzer (const, arity 1..2, allowlisted kind, static params, no URL)',
      implementationPath: 'src/static_analyzer.mjs::analyzeJsBlock (Pass 1 resource)',
      validSample: ':::js\nconst sku = resource("catalog.sku", { skuId: "sku-1" });\n:::\n<ResourceView resource={sku} />',
      invalidSample: ':::js\nconst sku = resource("media.product_image", { url: "https://evil.test/a.png" });\n:::\n<ResourceView resource={sku} />',
      expectedInvalidCode: 'IUI-E406',
    },
    {
      production: 'ConstOrLetDeclStmt',
      specRef: 'spec/language.ebnf:L142-L147',
      enforcementLayer: 'Acorn ESTree (parsing) + StaticSemanticAnalyzer (forbid var, forbid const reassignment)',
      implementationPath: 'src/static_analyzer.mjs::walkEstree (VariableDeclaration / AssignmentExpression)',
      validSample: ':::js\nconst [a, b] = [1, 2];\nlet total = a + b;\ntotal += 3;\n:::\n<Text>{total}</Text>',
      invalidSample: ':::js\nconst k = 1;\nk = 2;\n:::\n<Text>{k}</Text>',
      expectedInvalidCode: 'IUI-E401',
    },
    {
      production: 'FunctionDeclStmt & ParamList',
      specRef: 'spec/language.ebnf:L148-L151',
      enforcementLayer: 'Acorn ESTree (parsing) + StaticSemanticAnalyzer (forbid async/generator, build call-graph)',
      implementationPath: 'src/static_analyzer.mjs::walkEstree (FunctionDeclaration) + analyzeFunctionBodyForGraph',
      validSample: ':::js\nfunction sum(a, b = 1, ...rest) { return a + b + rest.length; }\n:::\n<Text>{sum(1, 2, 3)}</Text>',
      invalidSample: ':::js\nasync function fetchIt() { return 1; }\n:::\n<Text>x</Text>',
      expectedInvalidCode: 'IUI-E401',
    },
    {
      production: 'ControlFlowStmts (If/Switch/For/ForOf/While/Try)',
      specRef: 'spec/language.ebnf:L155-L165',
      enforcementLayer: 'Acorn ESTree (strict ES2022 syntax) + StaticSemanticAnalyzer (block scoping & safety)',
      implementationPath: 'src/static_analyzer.mjs::walkEstree (ForStatement/ForOfStatement/SwitchCase/TryStatement)',
      validSample: ':::js\nconst n = state(3);\nconst res = derived(() => { let s = 0; for (let i = 1; i <= n.value; i++) { s += i; } return s; });\n:::\n<Text>{res.value}</Text>',
      invalidSample: ':::js\nwith ({ a: 1 }) { a; }\n:::\n<Text>x</Text>',
      expectedInvalidCode: 'IUI-E401',
    },
    {
      production: 'JsExpr (Safe Subset + Embedded JSX)',
      specRef: 'spec/language.ebnf:L171',
      enforcementLayer: 'Acorn+acorn-jsx (ESTree) + StaticSemanticAnalyzer (allowlist, no eval/Proxy/__proto__, render purity)',
      implementationPath: 'src/static_analyzer.mjs::walkEstree + analyzeEmbeddedEstreeJsx',
      validSample: ':::js\nconst rows = [{ id: "1", name: "水" }];\n:::\n<Stack>{rows.map((r) => <Text key={r.id}>{r.name}</Text>)}</Stack>',
      invalidSample: ':::js\nconst x = state(0);\n:::\n<Text>{x.value++}</Text>',
      expectedInvalidCode: 'IUI-E305',
    },
    {
      production: 'JSXElement / JSXSelfClosingElement / JSXClosingElement',
      specRef: 'spec/language.ebnf:L180-L188',
      enforcementLayer: 'LexicalParser (MODE_JSX_OPEN_TAG/CHILDREN) + StaticSemanticAnalyzer (component registry)',
      implementationPath: 'src/lexer_parser.mjs::parseJsxNode; src/static_analyzer.mjs::analyzeJsxNode',
      validSample: '<Card title="预算"><Divider /><Text>说明</Text></Card>',
      invalidSample: '<Card><Text>错配</Card></Text>',
      expectedInvalidCode: 'IUI-E202',
    },
    {
      production: 'JSXFragment',
      specRef: 'spec/language.ebnf:L183',
      enforcementLayer: 'LexicalParser (parseJsxNode fragment branch) + StaticSemanticAnalyzer',
      implementationPath: 'src/lexer_parser.mjs::parseJsxNode (Fragment); src/static_analyzer.mjs::analyzeJsxNode',
      validSample: '<><Text>A</Text><Badge>B</Badge></>',
      invalidSample: '<><Text>A</Text></Card>',
      expectedInvalidCode: 'IUI-E202',
    },
    {
      production: 'JSXAttribute & JSXAttributeValue',
      specRef: 'spec/language.ebnf:L192-L197',
      enforcementLayer: 'LexicalParser (attribute parsing) + StaticSemanticAnalyzer (registry static typing & duplicate/disallowed check)',
      implementationPath: 'src/lexer_parser.mjs::parseJsxNode; src/static_analyzer.mjs::validatePropStaticType',
      validSample: '<Slider label="预算" min={0} max={200} disabled />',
      invalidSample: '<Slider min="abc" max={false} />',
      expectedInvalidCode: 'IUI-E204',
    },
    {
      production: 'JSXExpressionContainer & JSXComment',
      specRef: 'spec/language.ebnf:L199-L200',
      enforcementLayer: 'LexicalParser (scanBalancedBraces + comment strip) + StaticSemanticAnalyzer (Acorn + purity)',
      implementationPath: 'src/lexer_parser.mjs::scanBalancedBraces / parseJsxChild; src/static_analyzer.mjs::analyzeJsxExpression',
      validSample: '<Card>{/* 注释 */}<Text>{1 + 2}</Text></Card>',
      invalidSample: '<Button onClick={123}>错</Button>',
      expectedInvalidCode: 'IUI-E206',
    },
    {
      production: 'SyntheticAutoClose (Streaming Prefix)',
      specRef: 'spec/language.ebnf:L209',
      enforcementLayer: 'LexicalParser (STREAMING auto-close + lexical boundary confirmation)',
      implementationPath: 'src/lexer_parser.mjs::parseJsxNode (syntheticAutoClosed)',
      validSample: '<Card title="预览"><Text>生成中',
      validTerm: 'STREAMING',
      validExpectedStatus: 'PREVIEWABLE',
      invalidSample: '<Card title="未闭合"><Text>终态缺失',
      expectedInvalidCode: 'IUI-E201',
    },
  ];

  const matrixResults = grammarRows.map((row, idx) => {
    const posDoc = analyzeDocument(row.validSample, { streamTermination: row.validTerm || 'EOF_NORMAL' });
    const posExpected = row.validExpectedStatus || 'COMMITTED';
    const posErrDiags = posDoc.diagnostics.filter((d) => d.severity === 'error');
    const posOk = posDoc.completionStatus === posExpected && posErrDiags.length === 0;

    const negDoc = analyzeDocument(row.invalidSample, { streamTermination: 'EOF_NORMAL' });
    const negCodes = negDoc.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
    const negOk = negCodes.includes(row.expectedInvalidCode);

    return {
      id: `GCM-${String(idx + 1).padStart(2, '0')}`,
      production: row.production,
      specRef: row.specRef,
      enforcementLayer: row.enforcementLayer,
      implementationPath: row.implementationPath,
      positiveSamplePassed: posOk,
      positiveActualStatus: posDoc.completionStatus,
      negativeSamplePassed: negOk,
      negativeExpectedCode: row.expectedInvalidCode,
      negativeActualCodes: negCodes,
      passed: posOk && negOk,
    };
  });

  const matrixFailed = matrixResults.filter((m) => !m.passed);
  const grammarConformanceReport = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_static_semantics_tests.mjs'),
    reportKind: 'grammar-conformance-matrix',
    ebnfVsAcornBoundaryStatement:
      'language.ebnf defines outer mixed-mode transitions, block boundaries, JSX structure, and declarative reactive statement forms; ECMA-262 expression/statement syntax inside :::js and {...} is parsed by version-locked Acorn + acorn-jsx; arity, zero-param derived, const immutability, scoped call-graph purity, component static typing, and security allowlists are enforced by static_analyzer.mjs.',
    allPassed: matrixFailed.length === 0,
    sampleCounts: {
      totalProductionGroups: matrixResults.length,
      passedGroups: matrixResults.length - matrixFailed.length,
      failedGroups: matrixFailed.length,
      skipped: 0,
    },
    failedSamples: matrixFailed,
    skippedSamples: [],
    matrix: matrixResults,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'static-semantics-report.json'),
    JSON.stringify(staticSemanticsReport, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(resultsDir, 'grammar-conformance-report.json'),
    JSON.stringify(grammarConformanceReport, null, 2) + '\n',
    'utf8',
  );

  return { staticSemanticsReport, grammarConformanceReport };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--results-dir' && args[i + 1]) opts.resultsDir = path.resolve(args[++i]);
  }
  const { staticSemanticsReport, grammarConformanceReport } = runStaticSemanticsSuite(opts);
  console.log(
    JSON.stringify(
      {
        staticSemanticsAllPassed: staticSemanticsReport.allPassed,
        staticSemanticsCounts: staticSemanticsReport.sampleCounts,
        staticSemanticsFailed: staticSemanticsReport.failedSamples,
        grammarMatrixAllPassed: grammarConformanceReport.allPassed,
        grammarMatrixCounts: grammarConformanceReport.sampleCounts,
        grammarMatrixFailed: grammarConformanceReport.failedSamples,
      },
      null,
      2,
    ),
  );
  process.exit(staticSemanticsReport.allPassed && grammarConformanceReport.allPassed ? 0 : 1);
}
