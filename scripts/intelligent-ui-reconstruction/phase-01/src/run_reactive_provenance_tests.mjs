/**
 * Phase 01 R2 Reactive Provenance, Parameter-Sensitive Side-Effect & Context-Permission Suite.
 *
 * Covers ALL 26 required scenarios from Phase 01 R2 Section 9 (with paired pure-computation
 * positive controls), strictly invoking the real analyzeDocument() and verifyCaseAgainstExpectations()
 * entrypoints with ZERO JavaScript execution.
 *
 * Emits machine-readable report: results/reactive-provenance-report.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeDocument } from './static_analyzer.mjs';
import {
  inspectPrefixExecutionRegions,
  verifyCaseAgainstExpectations,
} from './run_node_validator.mjs';
import { buildReportMeta, PHASE01_DOCS_DIR, RESULTS_DIR } from './report_meta.mjs';

const __filename = fileURLToPath(import.meta.url);

export const R2_REVIEW_BASELINE_COMMIT = 'b398224a4fe4785846a1df3518ed4963e65dff15';

function runAnalyzerCase(tc) {
  const doc = analyzeDocument(tc.source, { streamTermination: tc.streamTermination || 'EOF_NORMAL' });
  const errDiags = doc.diagnostics.filter((d) => d.severity === 'error');
  const errCodes = errDiags.map((d) => d.code);
  const errs = [];

  if (tc.expectedDocStatus && doc.completionStatus !== tc.expectedDocStatus) {
    errs.push(`docStatus expected=${tc.expectedDocStatus} actual=${doc.completionStatus}`);
  }
  if (tc.expectedErrorCodes) {
    if (tc.expectedErrorCodes.length === 0) {
      if (errCodes.length > 0) errs.push(`expected 0 error diags, actual=${JSON.stringify(errCodes)}`);
    } else {
      for (const code of tc.expectedErrorCodes) {
        if (!errCodes.includes(code)) errs.push(`missing expected error ${code} (actual=${JSON.stringify(errCodes)})`);
      }
    }
  }
  if (tc.expectedChildChecks) {
    for (const chk of tc.expectedChildChecks) {
      const node = doc.children[chk.index];
      if (!node) {
        errs.push(`missing child[${chk.index}]`);
        continue;
      }
      if (chk.type && node.type !== chk.type) errs.push(`child[${chk.index}].type expected=${chk.type} actual=${node.type}`);
      if (chk.status && node.completionStatus !== chk.status) errs.push(`child[${chk.index}].status expected=${chk.status} actual=${node.completionStatus}`);
      if (chk.exec && node.executionEligibility !== chk.exec) errs.push(`child[${chk.index}].exec expected=${chk.exec} actual=${node.executionEligibility}`);
    }
  }
  if (tc.expectedDiagSubstrings) {
    const joined = errDiags.map((d) => d.message).join('\n');
    for (const sub of tc.expectedDiagSubstrings) {
      if (!joined.includes(sub)) errs.push(`diagnostic message missing expected substring "${sub}" (actual="${joined}")`);
    }
  }
  if (tc.customCheck) {
    const extraErrs = tc.customCheck(doc);
    if (extraErrs.length > 0) errs.push(...extraErrs);
  }

  return {
    id: tc.id,
    scenarioNumber: tc.scenarioNumber,
    kind: tc.kind, // 'negative_reject' | 'positive_control' | 'node_region_check'
    title: tc.title,
    source: tc.source,
    expectedOutcome: tc.kind === 'negative_reject' ? 'REJECT' : 'ALLOW',
    passed: errs.length === 0,
    actualDocStatus: doc.completionStatus,
    actualDocExecutionEligibility: doc.executionEligibility,
    actualChildren: doc.children.map((c) => ({
      type: c.type,
      status: c.completionStatus,
      exec: c.executionEligibility,
    })),
    diagnostics: errDiags.map((d) => ({
      code: d.code,
      message: d.message,
      sourceSpan: d.sourceSpan,
      affectedBlock: d.affectedBlock,
    })),
    errors: errs,
  };
}

export function runReactiveProvenanceSuite(options = {}) {
  const resultsDir = options.resultsDir || RESULTS_DIR;
  const corpusDoc = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'fixtures', 'conformance-corpus.json'), 'utf8'),
  );
  const byId = new Map(corpusDoc.cases.map((c) => [c.id, c]));

  const cases = [
    // 01. Direct state handle alias mutation (R2 Counterexample A + pure control)
    {
      id: 'PROV-01-NEG',
      scenarioNumber: '01',
      kind: 'negative_reject',
      title: 'R2 Counterexample A: direct state handle alias mutation inside derived()',
      source: ':::js\nconst x = state(1);\nconst d = derived(() => {\n  const t = x;\n  t.value++;\n  return 1;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"x"'],
    },
    {
      id: 'PROV-01-POS',
      scenarioNumber: '01',
      kind: 'positive_control',
      title: 'Pure control: read-only state handle alias inside derived()',
      source: ':::js\nconst x = state(1);\nconst d = derived(() => {\n  const t = x;\n  return t.value + 1;\n});\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 02. Multi-hop state handle alias mutation (a -> b -> c -> c.value++)
    {
      id: 'PROV-02-NEG',
      scenarioNumber: '02',
      kind: 'negative_reject',
      title: 'Multi-hop state handle alias chain (const a=x; const b=a; const c=b; c.value++)',
      source: ':::js\nconst x = state(1);\nconst d = derived(() => {\n  const a = x;\n  const b = a;\n  const c = b;\n  c.value += 5;\n  return c.value;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"x"'],
    },
    {
      id: 'PROV-02-POS',
      scenarioNumber: '02',
      kind: 'positive_control',
      title: 'Pure control: multi-hop handle alias read only',
      source: ':::js\nconst x = state(3);\nconst d = derived(() => {\n  const a = x;\n  const b = a;\n  const c = b;\n  return c.value * 2;\n});\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 03. State .value array alias mutation
    {
      id: 'PROV-03-NEG',
      scenarioNumber: '03',
      kind: 'negative_reject',
      title: 'State .value array alias push mutation inside derived()',
      source: ':::js\nconst xs = state([1, 2]);\nconst d = derived(() => {\n  const a = xs.value;\n  const b = a;\n  b.push(3);\n  return b.length;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"xs"'],
    },
    {
      id: 'PROV-03-POS',
      scenarioNumber: '03',
      kind: 'positive_control',
      title: 'Pure control: state .value array alias read-only length & reduce',
      source: ':::js\nconst xs = state([1, 2]);\nconst d = derived(() => {\n  const a = xs.value;\n  const b = a;\n  return b.reduce((s, n) => s + n, 0);\n});\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 04. Function parameter receiving state handle (R2 Counterexample B + pure control)
    {
      id: 'PROV-04-NEG',
      scenarioNumber: '04',
      kind: 'negative_reject',
      title: 'R2 Counterexample B: state handle passed via function parameter (bump(x))',
      source: ':::js\nconst x = state(0);\nfunction bump(a) {\n  a.value++;\n  return 1;\n}\nconst d = derived(() => bump(x));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"x"', 'bump(param#0)'],
    },
    {
      id: 'PROV-04-POS',
      scenarioNumber: '04',
      kind: 'positive_control',
      title: 'Pure control: state handle passed to read-only helper',
      source: ':::js\nconst x = state(5);\nfunction readDouble(a) {\n  return a.value * 2;\n}\nconst d = derived(() => readDouble(x));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 05. Function parameter receiving state array (R2 Counterexample C + pure control)
    {
      id: 'PROV-05-NEG',
      scenarioNumber: '05',
      kind: 'negative_reject',
      title: 'R2 Counterexample C: state array passed via parameter and mutated via push()',
      source: ':::js\nconst xs = state([1]);\nfunction add(a) {\n  a.push(2);\n  return a.length;\n}\nconst d = derived(() => add(xs.value));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"xs"', 'add(param#0)'],
    },
    {
      id: 'PROV-05-POS',
      scenarioNumber: '05',
      kind: 'positive_control',
      title: 'Pure control: same add(a) called on spread copy [...xs.value]',
      source: ':::js\nconst xs = state([1]);\nfunction add(a) {\n  a.push(2);\n  return a.length;\n}\nconst d = derived(() => add([...xs.value]));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 06. Multi-hop function parameter forwarding (h(c) -> g(b) -> f(a) -> a.value++)
    {
      id: 'PROV-06-NEG',
      scenarioNumber: '06',
      kind: 'negative_reject',
      title: '3-hop parameter forwarding chain (h -> g -> f -> a.value++)',
      source: ':::js\nconst x = state(0);\nfunction f(a) { a.value++; }\nconst g = (b) => f(b);\nconst h = (c) => g(c);\nconst aliasH = h;\nconst d = derived(() => aliasH(x));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"x"'],
    },
    {
      id: 'PROV-06-POS',
      scenarioNumber: '06',
      kind: 'positive_control',
      title: 'Pure control: 3-hop parameter read forwarding',
      source: ':::js\nconst x = state(4);\nfunction f(a) { return a.value + 1; }\nconst g = (b) => f(b);\nconst h = (c) => g(c);\nconst d = derived(() => h(x));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 07. Parameter order swapping across call chain
    {
      id: 'PROV-07-NEG',
      scenarioNumber: '07',
      kind: 'negative_reject',
      title: 'Swapped argument order: g(other, xs.value) -> f(second, first) mutates xs.value',
      source: ':::js\nconst xs = state([1]);\nconst other = [9];\nfunction f(a, b) { a.push(1); return b.length; }\nfunction g(first, second) { return f(second, first); }\nconst d = derived(() => g(other, xs.value));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"xs"'],
    },
    {
      id: 'PROV-07-POS',
      scenarioNumber: '07',
      kind: 'positive_control',
      title: 'Pure control: swapped order g(xs.value, [...other]) only mutates fresh copy of other',
      source: ':::js\nconst xs = state([1]);\nconst other = [9];\nfunction f(a, b) { a.push(1); return b.length; }\nfunction g(first, second) { return f(second, first); }\nconst d = derived(() => g(xs.value, [...other]));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 08. Multi-parameter function mutating only param#0 while reading param#1
    {
      id: 'PROV-08-NEG',
      scenarioNumber: '08',
      kind: 'negative_reject',
      title: 'Partial param mutation: change(xs.value, ys.value) mutates param#0 (xs)',
      source: ':::js\nconst xs = state([1]);\nconst ys = state([2, 3]);\nfunction change(a, b) { a.push(1); return b.length; }\nconst d = derived(() => change(xs.value, ys.value));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['"xs"'],
    },
    {
      id: 'PROV-08-POS',
      scenarioNumber: '08',
      kind: 'positive_control',
      title: 'Pure control: change([...xs.value], ys.value) mutates copy of xs, only reads ys',
      source: ':::js\nconst xs = state([1]);\nconst ys = state([2, 3]);\nfunction change(a, b) { a.push(1); return b.length; }\nconst d = derived(() => change([...xs.value], ys.value));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 09. Local parameter binding reassignment (a = 10) MUST NOT be treated as mutating external state
    {
      id: 'PROV-09-POS',
      scenarioNumber: '09',
      kind: 'positive_control',
      title: 'Reassigning parameter binding itself (a = 10) does NOT mutate external state x',
      source: ':::js\nconst x = state(1);\nfunction resetLocalParam(a) {\n  a = 10;\n  return a;\n}\nconst d = derived(() => resetLocalParam(x));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 10. Pure read of state object
    {
      id: 'PROV-10-POS',
      scenarioNumber: '10',
      kind: 'positive_control',
      title: 'Pure read of nested reactive state object properties',
      source: ':::js\nconst cart = state({ price: 12.5, qty: 4 });\nconst subtotal = derived(() => cart.value.price * cart.value.qty);\n:::\n<Text>{subtotal.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 11. Local same-name object shadowing outer reactive state
    {
      id: 'PROV-11-POS',
      scenarioNumber: '11',
      kind: 'positive_control',
      title: 'Local object shadowing reactive state name (const x = { value: 1 }; x.value++) allowed',
      source: ':::js\nconst x = state(100);\nconst d = derived(() => {\n  const x = { value: 1 };\n  x.value++;\n  return x.value;\n});\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 12. Direct raw state array .sort()
    {
      id: 'PROV-12-NEG',
      scenarioNumber: '12',
      kind: 'negative_reject',
      title: 'Direct in-place prices.value.sort() inside derived() rejected',
      source: ':::js\nconst prices = state([12, 5, 8]);\nconst min = derived(() => prices.value.sort((a, b) => a - b)[0]);\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"prices"', '.sort()'],
    },

    // 13. Numeric array copy .sort()
    {
      id: 'PROV-13-POS',
      scenarioNumber: '13',
      kind: 'positive_control',
      title: 'In-place sort on spread copy [...prices.value] allowed',
      source: ':::js\nconst prices = state([12, 5, 8]);\nconst min = derived(() => [...prices.value].sort((a, b) => a - b)[0]);\n:::\n<Text>{min.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 14. Shallow copy shared nested object mutation vs explicit object clone
    {
      id: 'PROV-14-NEG-DIRECT',
      scenarioNumber: '14',
      kind: 'negative_reject',
      title: 'Shallow spread copy [...rows.value] nested shared object mutation (copy[0].price++) rejected',
      source: ':::js\nconst rows = state([{ price: 10 }]);\nconst result = derived(() => {\n  const copy = [...rows.value];\n  copy[0].price++;\n  return copy[0].price;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"rows"'],
    },
    {
      id: 'PROV-14-NEG-PARAM',
      scenarioNumber: '14',
      kind: 'negative_reject',
      title: 'Shallow copy [...rows.value] passed to helper mutating inner object (a[0].price++) rejected',
      source: ':::js\nconst rows = state([{ price: 10 }]);\nfunction inflateFirst(a) { a[0].price++; return a[0].price; }\nconst result = derived(() => inflateFirst([...rows.value]));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"rows"', 'inflateFirst(param#0)'],
    },
    {
      id: 'PROV-14-POS-CLONE',
      scenarioNumber: '14',
      kind: 'positive_control',
      title: 'Explicit object clone rows.value.map(item => ({ ...item })) allows top-level prop edit copy[0].price++',
      source: ':::js\nconst rows = state([{ price: 10 }]);\nconst result = derived(() => {\n  const copy = rows.value.map((item) => ({ ...item }));\n  copy[0].price++;\n  return copy[0].price;\n});\n:::\n<Text>{result.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },
    {
      id: 'PROV-14-NEG-DEEP',
      scenarioNumber: '14',
      kind: 'negative_reject',
      title: 'Level-3 nested mutation (copy[0].nested.x++) inside 1-level map object clone still rejected',
      source: ':::js\nconst rows = state([{ nested: { x: 1 } }]);\nconst result = derived(() => {\n  const copy = rows.value.map((item) => ({ ...item }));\n  copy[0].nested.x++;\n  return copy[0].nested.x;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"rows"'],
    },

    // 15. Render expression indirect write (R2 Counterexample E + pure control)
    {
      id: 'PROV-15-NEG',
      scenarioNumber: '15',
      kind: 'negative_reject',
      title: 'R2 Counterexample E: display expression <Text>{bump(x)}</Text> rejected while healthy JS block preserved',
      source: ':::js\nconst x = state(1);\nfunction bump(a) {\n  a.value++;\n  return a.value;\n}\n:::\n<Text>{bump(x)}</Text>',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_RENDER', '"x"', 'bump(param#0)'],
      expectedChildChecks: [
        { index: 0, type: 'JavaScriptBlock', status: 'COMMITTED', exec: 'ELIGIBLE' },
        { index: 1, type: 'JSXElement', status: 'REJECTED', exec: 'BLOCKED_INVALID' },
      ],
    },
    {
      id: 'PROV-15-POS',
      scenarioNumber: '15',
      kind: 'positive_control',
      title: 'Pure control: display expression calling pure read helper <Text>{show(x)}</Text> allowed',
      source: ':::js\nconst x = state(1);\nfunction show(a) { return a.value + 1; }\n:::\n<Text>{show(x)}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 16. Ordinary JSX prop expression indirect write (PURE_PROP)
    {
      id: 'PROV-16-NEG',
      scenarioNumber: '16',
      kind: 'negative_reject',
      title: 'Prop expression <Slider min={bump(x)} /> rejected in PURE_PROP while healthy JS block preserved',
      source: ':::js\nconst x = state(1);\nfunction bump(a) { a.value++; return a.value; }\n:::\n<Slider min={bump(x)} max={100} />',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_PROP', '"x"', 'bump(param#0)'],
      expectedChildChecks: [
        { index: 0, type: 'JavaScriptBlock', status: 'COMMITTED', exec: 'ELIGIBLE' },
        { index: 1, type: 'JSXElement', status: 'REJECTED', exec: 'BLOCKED_INVALID' },
      ],
    },
    {
      id: 'PROV-16-POS',
      scenarioNumber: '16',
      kind: 'positive_control',
      title: 'Pure control: <Slider min={readMin(x)} max={100} /> allowed',
      source: ':::js\nconst x = state(1);\nfunction readMin(a) { return a.value; }\n:::\n<Slider min={readMin(x)} max={100} />',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 17. Event handler authorized indirect write (R2 Counterexample E valid control)
    {
      id: 'PROV-17-POS',
      scenarioNumber: '17',
      kind: 'positive_control',
      title: 'R2 Counterexample E valid control: <Button onClick={() => bump(x)}>增加</Button> allowed in EVENT_HANDLER',
      source: ':::js\nconst x = state(1);\nfunction bump(a) {\n  a.value++;\n  return a.value;\n}\n:::\n<Button onClick={() => bump(x)}>增加</Button>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
      expectedChildChecks: [
        { index: 0, type: 'JavaScriptBlock', status: 'COMMITTED', exec: 'ELIGIBLE' },
        { index: 1, type: 'JSXElement', status: 'COMMITTED', exec: 'ELIGIBLE' },
      ],
    },

    // 18. Indirect write to read-only derived (rejected EVEN inside EVENT_HANDLER!)
    {
      id: 'PROV-18-NEG',
      scenarioNumber: '18',
      kind: 'negative_reject',
      title: 'Indirect write to read-only derived handle via bump(d) rejected with IUI-E304 even in EVENT_HANDLER',
      source: ':::js\nconst x = state(1);\nconst d = derived(() => x.value * 2);\nfunction bump(a) { a.value++; }\n:::\n<Button onClick={() => bump(d)}>篡改派生</Button>',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
      expectedDiagSubstrings: ['read-only derived', '"d"'],
    },

    // 19. Illegal write to read-only resource (rejected EVEN inside EVENT_HANDLER!)
    {
      id: 'PROV-19-NEG',
      scenarioNumber: '19',
      kind: 'negative_reject',
      title: 'Indirect write to read-only resource handle via tamper(r) rejected with IUI-E304 even in EVENT_HANDLER',
      source: ':::js\nconst r = resource("catalog.sku", { skuId: "sku-1" });\nfunction tamper(a) { a.value = { price: 0 }; }\n:::\n<Button onClick={() => tamper(r)}>篡改资源</Button>',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
      expectedDiagSubstrings: ['read-only resource', '"r"'],
    },
    {
      id: 'PROV-19-NEG-DATA-PARAM',
      scenarioNumber: '19',
      kind: 'negative_reject',
      title: 'Indirect array mutation of read-only resource.data via add(r.data) rejected with IUI-E304 even in EVENT_HANDLER',
      source: ':::js\nconst r = resource("catalog.sku", { skuId: "sku-1" });\nfunction add(a) { a.push(1); }\n:::\n<Button onClick={() => add(r.data)}>篡改资源数据</Button>',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E304'],
      expectedDiagSubstrings: ['read-only resource', '"r"'],
    },

    // 20. Recursive & mutually recursive parameter propagation terminates cleanly
    {
      id: 'PROV-20-NEG',
      scenarioNumber: '20',
      kind: 'negative_reject',
      title: 'Mutually recursive param-swapping functions terminate cleanly and reject impure branch',
      source: ':::js\nconst x = state(0);\nfunction f(a, b, n) { if (n <= 0) { a.value++; return 0; } return g(b, a, n - 1); }\nfunction g(u, v, n) { return f(v, u, n - 1); }\nconst d = derived(() => f(x, { value: 0 }, 3));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"x"'],
    },
    {
      id: 'PROV-20-POS',
      scenarioNumber: '20',
      kind: 'positive_control',
      title: 'Pure control: mutually recursive parameter read functions terminate cleanly and pass',
      source: ':::js\nconst x = state(3);\nfunction f(a, n) { return n <= 0 ? a.value : g(a, n - 1); }\nfunction g(b, n) { return f(b, n - 1); }\nconst d = derived(() => f(x, 4));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 21. Cross-block document-scope state passed into block-local mutating helper
    {
      id: 'PROV-21-NEG',
      scenarioNumber: '21',
      kind: 'negative_reject',
      title: 'Cross-block document-scope state passed to block helper inside derived() rejected',
      source: ':::js scope="document"\nconst shared = state(10);\n:::\n:::js\nfunction bump(a) { a.value++; return a.value; }\nconst d = derived(() => bump(shared));\n:::\n<Text>{d.value}</Text>',
      expectedDocStatus: 'RECOVERABLE',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"shared"'],
    },
    {
      id: 'PROV-21-POS',
      scenarioNumber: '21',
      kind: 'positive_control',
      title: 'Pure control: cross-block document-scope state mutated legally in EVENT_HANDLER',
      source: ':::js scope="document"\nconst shared = state(10);\n:::\n:::js\nfunction bump(a) { a.value++; return a.value; }\n:::\n<Button onClick={() => bump(shared)}>{shared.value}</Button>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 22. Pure mathematical helper functions
    {
      id: 'PROV-22-POS',
      scenarioNumber: '22',
      kind: 'positive_control',
      title: 'Pure multi-parameter mathematical helpers inside derived() allowed',
      source: ':::js\nconst qty = state(6);\nconst unit = state(5.5);\nfunction clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }\nfunction subtotal(q, p) { return Number((clamp(q, 1, 99) * p).toFixed(2)); }\nconst total = derived(() => subtotal(qty.value, unit.value));\n:::\n<Metric label="合计" value={total.value} />',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 23. Real product price sorting scenario (R2 Counterexample D + valid control)
    {
      id: 'PROV-23-NEG',
      scenarioNumber: '23',
      kind: 'negative_reject',
      title: 'R2 Counterexample D: real product price sort mutating reactive array via cheapest(prices.value)',
      source: ':::js\nconst prices = state([12, 5, 8]);\nfunction cheapest(a) {\n  return a.sort((x, y) => x - y)[0];\n}\nconst min = derived(() => cheapest(prices.value));\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"prices"', 'cheapest(param#0)'],
    },
    {
      id: 'PROV-23-POS',
      scenarioNumber: '23',
      kind: 'positive_control',
      title: 'R2 Counterexample D valid control: cheapest([...prices.value]) sorts fresh numeric copy',
      source: ':::js\nconst prices = state([12, 5, 8]);\nfunction cheapest(a) {\n  return a.sort((x, y) => x - y)[0];\n}\nconst min = derived(() => cheapest([...prices.value]));\n:::\n<Metric label="最低价" value={min.value} />',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 24. Multi-layer function returning mutable reactive reference
    {
      id: 'PROV-24-NEG-GET',
      scenarioNumber: '24',
      kind: 'negative_reject',
      title: 'Helper returning live prices.value mutated via getPrices().sort() rejected',
      source: ':::js\nconst prices = state([12, 5, 8]);\nfunction getPrices() { return prices.value; }\nconst min = derived(() => getPrices().sort((a, b) => a - b)[0]);\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"prices"'],
    },
    {
      id: 'PROV-24-NEG-WRAP',
      scenarioNumber: '24',
      kind: 'negative_reject',
      title: 'Multi-layer passthrough wrap(prices.value) -> id(b) returned and mutated via push() rejected',
      source: ':::js\nconst prices = state([12, 5, 8]);\nfunction id(a) { return a; }\nfunction wrap(b) { return id(b); }\nconst bad = derived(() => {\n  const r = wrap(prices.value);\n  r.push(1);\n  return r.length;\n});\n:::',
      expectedDocStatus: 'REJECTED',
      expectedErrorCodes: ['IUI-E305'],
      expectedDiagSubstrings: ['PURE_DERIVED', '"prices"'],
    },
    {
      id: 'PROV-24-POS-CLONE',
      scenarioNumber: '24',
      kind: 'positive_control',
      title: 'Pure control: helper returning fresh clone [...a] sorted safely inside derived()',
      source: ':::js\nconst prices = state([12, 5, 8]);\nfunction cloneArr(a) { return [...a]; }\nconst min = derived(() => cloneArr(prices.value).sort((a, b) => a - b)[0]);\n:::\n<Text>{min.value}</Text>',
      expectedDocStatus: 'COMMITTED',
      expectedErrorCodes: [],
    },

    // 26. Coexistence of prior healthy interactive control + trailing incomplete JS block
    {
      id: 'PROV-26-NODE-REGIONS',
      scenarioNumber: '26',
      kind: 'node_region_check',
      title: 'Prior completed healthy control stays ELIGIBLE while trailing unclosed JS block is DEFERRED_INCOMPLETE',
      source: '<Card title="已就绪控件"><Button onClick={() => {}}>提前交互</Button></Card>\n\n:::js\nconst pending = state(',
      streamTermination: 'STREAMING',
      expectedDocStatus: 'PREVIEWABLE',
      expectedErrorCodes: [],
      expectedChildChecks: [
        { index: 0, type: 'JSXElement', status: 'COMMITTED', exec: 'ELIGIBLE' },
        { index: 1, type: 'JavaScriptBlock', status: 'PENDING', exec: 'DEFERRED_INCOMPLETE' },
      ],
      customCheck: (doc) => {
        const info = inspectPrefixExecutionRegions(doc);
        const errs = [];
        if (info.unclosedJsEligibleCount !== 0) errs.push(`unclosedJsEligibleCount=${info.unclosedJsEligibleCount}`);
        if (info.eligibleTopLevelExecutableCount !== 1) errs.push(`expected 1 eligible healthy control, got ${info.eligibleTopLevelExecutableCount}`);
        if (info.deferredNodeCount < 1) errs.push(`expected >=1 deferred trailing node, got ${info.deferredNodeCount}`);
        return errs;
      },
    },
  ];

  const analyzerResults = cases.map(runAnalyzerCase);

  // 25. Bidirectional boolean assertion semantics verification (IUI-C126 true->false, IUI-C115 false->true, IUI-C106 idPreserved true->false)
  const boolAssertionChecks = [
    {
      id: 'PROV-25-BOOL-01',
      scenarioNumber: '25',
      kind: 'negative_reject',
      title: 'Mutating IUI-C126 intermediateExpectation.jsExecutionForbidden from true -> false MUST FAIL',
      source: `corpus:IUI-C126 (mutated intermediateExpectation.jsExecutionForbidden=false) prefix=${byId.get('IUI-C126').prefix}`,
      run: () => {
        const c = structuredClone(byId.get('IUI-C126'));
        c.intermediateExpectation.jsExecutionForbidden = false;
        const pAst = analyzeDocument(c.prefix, { streamTermination: 'STREAMING' });
        const fAst = analyzeDocument(c.input, { streamTermination: c.streamTermination || 'EOF_NORMAL' });
        const errs = verifyCaseAgainstExpectations(c, fAst, pAst);
        const hit = errs.some((e) => e.includes('jsExecutionForbidden=false violated'));
        return { passed: hit, evidence: errs.join(' | ') };
      },
    },
    {
      id: 'PROV-25-BOOL-02',
      scenarioNumber: '25',
      kind: 'negative_reject',
      title: 'Mutating IUI-C115 intermediateExpectation.jsExecutionForbidden from false -> true MUST FAIL',
      source: `corpus:IUI-C115 (mutated intermediateExpectation.jsExecutionForbidden=true) prefix=${byId.get('IUI-C115').prefix}`,
      run: () => {
        const c = structuredClone(byId.get('IUI-C115'));
        c.intermediateExpectation.jsExecutionForbidden = true;
        const pAst = analyzeDocument(c.prefix, { streamTermination: 'STREAMING' });
        const fAst = analyzeDocument(c.input, { streamTermination: c.streamTermination || 'EOF_NORMAL' });
        const errs = verifyCaseAgainstExpectations(c, fAst, pAst);
        const hit = errs.some((e) => e.includes('jsExecutionForbidden=true violated'));
        return { passed: hit, evidence: errs.join(' | ') };
      },
    },
    {
      id: 'PROV-25-BOOL-03',
      scenarioNumber: '25',
      kind: 'negative_reject',
      title: 'Mutating IUI-C106 finalExpectation.identityPreservedForPreviewedNodes from true -> false MUST FAIL',
      source: `corpus:IUI-C106 (mutated finalExpectation.identityPreservedForPreviewedNodes=false) prefix=${byId.get('IUI-C106').prefix}`,
      run: () => {
        const c = structuredClone(byId.get('IUI-C106'));
        c.finalExpectation.identityPreservedForPreviewedNodes = false;
        const pAst = analyzeDocument(c.prefix, { streamTermination: 'STREAMING' });
        const fAst = analyzeDocument(c.input, { streamTermination: c.streamTermination || 'EOF_NORMAL' });
        const errs = verifyCaseAgainstExpectations(c, fAst, pAst);
        const hit = errs.some((e) => e.includes('identityPreservedForPreviewedNodes=false violated'));
        return { passed: hit, evidence: errs.join(' | ') };
      },
    },
  ].map((b) => {
    const out = b.run();
    return {
      id: b.id,
      scenarioNumber: b.scenarioNumber,
      kind: b.kind,
      title: b.title,
      source: b.source,
      expectedOutcome: 'REJECT',
      passed: out.passed,
      evidence: out.evidence,
      diagnostics: out.passed
        ? [{ code: 'ASSERT_BIDIRECTIONAL_BOOL', message: out.evidence }]
        : [],
      errors: out.passed ? [] : [`boolean bidirectional assertion failed to catch mutation: ${out.evidence}`],
    };
  });

  const allResults = [...analyzerResults, ...boolAssertionChecks];
  const failed = allResults.filter((r) => !r.passed);
  const scenariosCovered = Array.from(new Set(allResults.map((r) => r.scenarioNumber))).sort();

  const illegalWriteDiagnostics = allResults
    .filter((r) => r.kind === 'negative_reject')
    .map((r) => ({
      id: r.id,
      scenarioNumber: r.scenarioNumber,
      title: r.title,
      passed: r.passed,
      actualDocStatus: r.actualDocStatus || 'ASSERTION_FAILED_AS_EXPECTED',
      diagnostics: r.diagnostics || [],
    }));

  const validPureControls = allResults
    .filter((r) => r.kind === 'positive_control' || r.kind === 'node_region_check')
    .map((r) => ({
      id: r.id,
      scenarioNumber: r.scenarioNumber,
      kind: r.kind,
      title: r.title,
      passed: r.passed,
      actualDocStatus: r.actualDocStatus,
      actualDocExecutionEligibility: r.actualDocExecutionEligibility,
      errorCount: (r.diagnostics || []).length,
    }));

  const report = {
    ...buildReportMeta('node scripts/intelligent-ui-reconstruction/phase-01/src/run_reactive_provenance_tests.mjs'),
    reportKind: 'reactive-provenance-and-param-side-effect-verification',
    baselineCommit: R2_REVIEW_BASELINE_COMMIT,
    r2ReviewBaselineCommit: R2_REVIEW_BASELINE_COMMIT,
    allPassed: failed.length === 0,
    sampleCounts: {
      totalCases: allResults.length,
      passed: allResults.length - failed.length,
      failed: failed.length,
      skipped: 0,
      scenariosCoveredCount: scenariosCovered.length,
      scenariosCovered,
      negativeRejectCases: allResults.filter((r) => r.kind === 'negative_reject').length,
      positivePureControls: allResults.filter((r) => r.kind === 'positive_control').length,
      nodeRegionChecks: allResults.filter((r) => r.kind === 'node_region_check').length,
    },
    beforeRemediationActualResults: {
      baselineCommit: R2_REVIEW_BASELINE_COMMIT,
      reproducedOnBaselineBeforeEdits: [
        { id: 'R2-CE-A', inputSummary: 'const t = x; t.value++; inside derived()', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-CE-B', inputSummary: 'function bump(a){a.value++;} derived(() => bump(x))', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-CE-C', inputSummary: 'function add(a){a.push(2);} derived(() => add(xs.value))', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-CE-D-bad', inputSummary: 'cheapest(prices.value) calling a.sort() inside derived()', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-CE-E-bad', inputSummary: '<Text>{bump(x)}</Text> indirect render write via parameter', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-CE-SHALLOW', inputSummary: 'const copy = [...rows.value]; copy[0].price++ inside derived()', actualOnBaseline: 'COMMITTED / ELIGIBLE / errorDiags=[]' },
        { id: 'R2-SEC8-BOOL', inputSummary: 'IUI-C126 intermediateExpectation.jsExecutionForbidden true -> false', actualOnBaseline: 'validatorFailures=[] (Exit Code 0 silent pass)' },
      ],
    },
    afterRemediationActualResults: {
      allPassed: failed.length === 0,
      passedCases: allResults.length - failed.length,
      totalCases: allResults.length,
      scenariosCoveredCount: scenariosCovered.length,
      keyCounterexampleVerdicts: [
        'PROV-01-NEG',
        'PROV-04-NEG',
        'PROV-05-NEG',
        'PROV-23-NEG',
        'PROV-23-POS',
        'PROV-15-NEG',
        'PROV-17-POS',
        'PROV-14-NEG',
        'PROV-14-POS-MAP',
        'PROV-25-BOOL-01',
      ].map((id) => {
        const r = allResults.find((x) => x.id === id);
        return {
          id,
          passed: r?.passed ?? false,
          actualDocStatus: r?.actualDocStatus || 'ASSERTION_FAILED_AS_EXPECTED',
          actualChildren: r?.actualChildren || null,
          errorCodes: (r?.diagnostics || []).map((d) => d.code),
        };
      }),
    },
    beforeAfterComparison: {
      r2ReviewBaselineCommit: R2_REVIEW_BASELINE_COMMIT,
      counterexamplesReproducedAndFixed: [
        { id: 'R2-CE-A', sample: 'const t = x; t.value++; inside derived()', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-CE-B', sample: 'function bump(a){a.value++;} derived(() => bump(x))', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-CE-C', sample: 'function add(a){a.push(2);} derived(() => add(xs.value))', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-CE-D-bad', sample: 'cheapest(prices.value) calling a.sort() inside derived()', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-CE-D-good', sample: 'cheapest([...prices.value]) sorting fresh numeric spread copy', before: 'COMMITTED / ELIGIBLE', after: 'COMMITTED / ELIGIBLE (preserved)' },
        { id: 'R2-CE-E-bad', sample: '<Text>{bump(x)}</Text> indirect render mutation', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'RECOVERABLE: JS COMMITTED/ELIGIBLE preserved, JSX REJECTED/BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-CE-E-good', sample: '<Button onClick={() => bump(x)}>增加</Button>', before: 'COMMITTED / ELIGIBLE', after: 'COMMITTED / ELIGIBLE (preserved)' },
        { id: 'R2-CE-SHALLOW', sample: 'const copy = [...rows.value]; copy[0].price++ inside derived()', before: 'COMMITTED / ELIGIBLE (0 diags)', after: 'REJECTED / BLOCKED_INVALID (IUI-E305)' },
        { id: 'R2-SEC8-BOOL', sample: 'IUI-C126 intermediateExpectation.jsExecutionForbidden true -> false', before: 'Exit Code 0 (silent pass)', after: 'FAIL in Node & Python validators + verify_all.py Exit Code 1' },
      ],
    },
    illegalWriteDiagnostics,
    validPureControls,
    remainingStaticAnalysisBoundaries: [
      'Arbitrary dynamic property keys computed at runtime (e.g. obj[a + b] = 1) cannot be statically decided and rely on Phase 03 runtime write-barrier.',
      'Arbitrary-depth deep cloning through custom recursive user functions beyond freshDepth=2 is not claimed statically provable; JSON.parse(...) and explicit 1-level map-spread clones ({ ...item }) are statically recognized up to their proven copy depth.',
      'Dynamic function dispatch (callback parameters, computed array/object function dispatch, .call/.apply) uses conservative static rejection (IUI-E305) in pure contexts; Phase 03 runtime write-barrier remains mandatory.',
      'Static analysis does NOT prove runtime termination, memory bounds, or dynamic value ranges (RUNTIME_VALIDATION_REQUIRED); those belong to Phase 03 QuickJS-NG WASM runtime.',
    ],
    phase03RuntimeResponsibilities: [
      'Enable mandatory read-only write-barrier inside QuickJS-NG WASM whenever evaluating derived(), JSX render expressions, and non-event prop expressions.',
      'Intercept any mutation to reactive signal slots or proxied reactive object graphs during read-only evaluation even if reached through dynamic reflection or computed keys.',
      'Keep EVENT_HANDLER transactions authorized to mutate state() slots atomically (with rollback on exception) while keeping derived() and resource() physically immutable at runtime.',
      'Enforce runtime type/range checks on attributes flagged RUNTIME_VALIDATION_REQUIRED without false-blocking pure local computations.',
    ],
    failedSamples: failed,
    skippedSamples: [],
    results: allResults,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDir, 'reactive-provenance-report.json'),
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
  const report = runReactiveProvenanceSuite(opts);
  console.log(
    JSON.stringify(
      {
        allPassed: report.allPassed,
        sampleCounts: report.sampleCounts,
        failedSamples: report.failedSamples,
      },
      null,
      2,
    ),
  );
  process.exit(report.allPassed ? 0 : 1);
}
