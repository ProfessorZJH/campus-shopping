/**
 * Pure static AST verifier for compiled Intelligent UI programs (`executesModelJs: false`).
 *
 * Runs on the server in < 1 ms WITHOUT executing any model-authored JavaScript:
 * 1. Parses compiled JS via @babel/parser (strict syntax check).
 * 2. Performs full lexical scope resolution via @babel/traverse to catch undeclared
 *    identifiers (e.g. `x is not defined`), forbidden runtime globals (`fetch`, `window`,
 *    `document`, `eval`, `Function`, `process`, `globalThis`), and prototype pollution.
 * 3. Audits every `__h(component, id, props, ...)` primitive call against the canonical
 *    component & prop allowlist (rejecting `HtmlSandbox` and disallowed components/props).
 * 4. Checks that the compiled program emits at least one rendered primitive node (`__push`).
 */

import { parse } from '@babel/parser';
import _traverse, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import {
  ALLOWED_COMPONENTS,
  ALLOWED_COMPONENT_SET,
  ALLOWED_FN_HELPER_NAMES,
  ALLOWED_FN_HELPER_SET,
  COMPONENT_ALLOWED_EVENTS,
  COMPONENT_ALLOWED_PROPS,
  FORBIDDEN_PROP_KEYS,
  type AllowedComponentName,
} from '../protocol/index.ts';

const traverse: typeof _traverse =
  typeof _traverse === 'function'
    ? _traverse
    : (_traverse as unknown as { default: typeof _traverse }).default;

export interface StaticVerifyIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  line?: number;
  column?: number;
  suggestion?: string;
}

export interface StaticVerifyResult {
  ok: boolean;
  errorCode?: string;
  message?: string;
  issues: StaticVerifyIssue[];
  nodeCallCount: number;
  executionMs: number;
  executesModelJs: false;
}

const FORBIDDEN_RUNTIME_GLOBALS = new Set([
  'window',
  'document',
  'globalThis',
  'self',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'navigator',
  'location',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'cookie',
  'eval',
  'Function',
  'importScripts',
  'require',
  'process',
  'Buffer',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
]);

const ALLOWED_ES_BUILTINS = new Set([
  'Math',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'JSON',
  'Date',
  'Set',
  'Map',
  'WeakSet',
  'WeakMap',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'Symbol',
  'BigInt',
  'Intl',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'Infinity',
  'NaN',
  'undefined',
  'encodeURIComponent',
  'decodeURIComponent',
  'arguments',
  'console',
  'Fn',
]);

const KNOWN_SANDBOX_GLOBALS = [
  '__CATALOG__',
  'useState',
  'syncProposalDraft',
  'formatCny',
  'Fn',
  'Math',
  'Number',
  'String',
  'Array',
  'Object',
  'JSON',
  'Boolean',
  'Date',
  'Set',
  'Map',
  'RegExp',
  'Intl',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
] as const;

const UNSUPPORTED_REACT_HOOKS = new Set([
  'useEffect',
  'useLayoutEffect',
  'useMemo',
  'useCallback',
  'useRef',
  'useContext',
  'useReducer',
  'useId',
  'useTransition',
  'useDeferredValue',
  'useImperativeHandle',
  'useSyncExternalStore',
]);

const REACT_HOOKS_HINT =
  'React hooks like useEffect/useMemo/useRef are not available; compute derived values directly in :::js and use useState(initialValue) for state.';

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const FORBIDDEN_OBJECT_PROTO_METHODS = new Set(['setPrototypeOf', 'getPrototypeOf']);
const GUARDED_OBJECT_DEFINE_METHODS = new Set(['defineProperty', 'defineProperties', 'getOwnPropertyDescriptor']);
const FALSY_ZERO_NUMERIC_PROPS = new Set(['sugarScore', 'caffeineScore', 'priceCent', 'available']);

const COMPONENT_SUGGESTION_HINTS: Readonly<Record<string, string>> = Object.freeze({
  div: 'Use <Box> (with layout props p, gap, direction, surface, border, radius) or <Stack> instead.',
  section: 'Use <Box> or <Stack gap={12}> instead.',
  article: 'Use <Box surface="card" p={12}> or <Stack variant="card"> instead.',
  container: 'Use <Box> or <Stack> instead.',
  card: 'Use <Box surface="card" border="subtle" radius="lg" p={12}> or <Stack variant="card"> instead.',
  panel: 'Use <Box surface="card" p={12}> or <Stack variant="card"> instead.',
  wrapper: 'Use <Box> or <Stack> instead.',
  flex: 'Use <Row> or <Box display="flex" direction="row" gap={8}> instead.',
  span: 'Use <Text text="..." /> (or inline <Text inline={true}>) instead.',
  p: 'Use <Text text="..." /> or <Prose> instead.',
  paragraph: 'Use <Text text="..." /> or <Prose> instead.',
  label: 'Use <Text text="..." size="sm" tone="muted" /> or <Badge label="..." /> instead.',
  caption: 'Use <Text text="..." size="xs" tone="muted" /> instead.',
  h1: 'Use <Heading text="..." level={1} /> instead.',
  h2: 'Use <Heading text="..." level={2} /> instead.',
  h3: 'Use <Heading text="..." level={3} /> instead.',
  h4: 'Use <Heading text="..." level={4} /> instead.',
  title: 'Use <Heading text="..." level={2} /> instead.',
  img: 'Use <Media skuId={...} /> (authoritative catalog media, zero raw URLs) instead.',
  image: 'Use <Media skuId={...} /> (authoritative catalog media, zero raw URLs) instead.',
  picture: 'Use <Media skuId={...} /> instead.',
  avatar: 'Use <Media skuId={...} /> or <Badge label="..." /> instead.',
  scatterchart: 'Use <LineChart mode="quadrant" points={...} xLabel="..." yLabel="..." /> instead.',
  scatterplot: 'Use <LineChart mode="quadrant" points={...} xLabel="..." yLabel="..." /> instead.',
  scatter: 'Use <LineChart mode="quadrant" points={...} xLabel="..." yLabel="..." /> instead.',
  quadrantchart: 'Use <LineChart mode="quadrant" points={...} xLabel="..." yLabel="..." /> instead.',
  quadrant: 'Use <LineChart mode="quadrant" points={...} xLabel="..." yLabel="..." /> instead.',
  bubblechart: 'Use <LineChart mode="quadrant" points={...} /> instead.',
  piechart: 'Use <DonutChart items={...} /> instead.',
  pie: 'Use <DonutChart items={...} /> instead.',
  areachart: 'Use <LineChart series={...} labels={...} /> instead.',
  columnchart: 'Use <BarChart items={...} /> instead.',
  ul: 'Use <Stack gap={6}> with <Row> / <Text> items instead.',
  ol: 'Use <Stack gap={6}> with <Row> / <Text> items instead.',
  li: 'Use <Row> or <Text> inside <Stack> instead.',
  a: 'External links are forbidden; use <Button onClick={...}> or <Pill onClick={...}> for interactive actions.',
  link: 'External links are forbidden; use <Button onClick={...}> or <Pill onClick={...}> for interactive actions.',
  form: 'Omit <form>; place <Input>, <Select>, <Slider>, <Checkbox>, and <Button> inside <Stack> or <Box>.',
  hr: 'Use <Divider /> instead.',
  tag: 'Use <Badge label="..." /> or <Pill label="..." onClick={...} /> instead.',
  chip: 'Use <Pill label="..." onClick={...} /> or <Badge label="..." /> instead.',
  toggle: 'Use <Switch checked={...} onChange={...} /> instead.',
  htmlsandbox: 'Raw HTML containers are forbidden; compose UI from allowed primitives (<Box>, <Stack>, <Row>, <Grid>, <Text>, <Svg>).',
  iframe: 'Iframes are forbidden in the zero-network sandbox.',
  script: 'Script tags are forbidden; place state logic inside :::js blocks.',
  style: 'Style tags are forbidden; use declarative layout/tone props on <Box>, <Stack>, and <Text>.',
});

function getNodeLoc(node: t.Node | null | undefined): { line?: number; column?: number } {
  const start = node?.loc?.start;
  if (!start) return {};
  return {
    line: start.line,
    column: typeof start.column === 'number' ? start.column + 1 : undefined,
  };
}

function buildIssue(input: StaticVerifyIssue): StaticVerifyIssue {
  const out: StaticVerifyIssue = {
    code: input.code,
    severity: input.severity,
    message: input.message,
  };
  if (typeof input.line === 'number') out.line = input.line;
  if (typeof input.column === 'number') out.column = input.column;
  if (input.suggestion) out.suggestion = input.suggestion;
  return out;
}

function extractLineExcerpt(code: string, line?: number, column?: number): string | undefined {
  if (typeof line !== 'number' || line < 1) return undefined;
  const lines = code.split(/\r?\n/);
  const rawLine = lines[line - 1];
  if (rawLine === undefined) return undefined;
  const clean = rawLine.replace(/\t/g, '  ');
  if (clean.length <= 120) {
    return clean.trim() || clean;
  }
  const idx = typeof column === 'number' && column >= 1 ? Math.min(clean.length - 1, column - 1) : 0;
  const start = Math.max(0, idx - 50);
  const end = Math.min(clean.length, idx + 70);
  return `${start > 0 ? '...' : ''}${clean.slice(start, end)}${end < clean.length ? '...' : ''}`;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function findClosestMatch(query: string, candidates: Iterable<string>, maxDistance = 3): string | null {
  const qLower = query.toLowerCase();
  const qStripped = qLower.replace(/^_+|_+$/g, '');
  let best: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const cand of candidates) {
    if (!cand) continue;
    const cLower = cand.toLowerCase();
    if (cLower === qLower) {
      return cand;
    }
    const cStripped = cLower.replace(/^_+|_+$/g, '');
    if (qStripped.length >= 2 && cStripped === qStripped) {
      if (0.5 < bestScore) {
        bestScore = 0.5;
        best = cand;
      }
      continue;
    }
    const dist = editDistance(qLower, cLower);
    const strippedDist =
      qStripped.length >= 3 && cStripped.length >= 3
        ? editDistance(qStripped, cStripped) + 0.25
        : Number.POSITIVE_INFINITY;
    const effectiveDist = Math.min(dist, strippedDist);
    const allowedMax = qLower.length <= 2 ? (qLower.length === 2 ? 1 : 0) : maxDistance;
    if (effectiveDist <= allowedMax && effectiveDist < bestScore) {
      bestScore = effectiveDist;
      best = cand;
    }
  }
  return best;
}

function suggestForForbiddenGlobal(name: string): string {
  if (name === 'fetch' || name === 'XMLHttpRequest' || name === 'WebSocket' || name === 'EventSource') {
    return 'Network calls are disabled in the zero-network sandbox; read pre-verified data from __CATALOG__ instead.';
  }
  if (name === 'window' || name === 'document' || name === 'globalThis' || name === 'self' || name === 'navigator' || name === 'location') {
    return 'Browser DOM/window globals are unavailable in QuickJS; express UI declaratively with allowed JSX primitives and useState().';
  }
  if (name === 'localStorage' || name === 'sessionStorage' || name === 'indexedDB' || name === 'cookie') {
    return 'Browser storage is unavailable; keep transient state in useState(initialValue) and sync basket drafts via syncProposalDraft(...).';
  }
  if (name === 'setTimeout' || name === 'setInterval' || name === 'setImmediate' || name === 'queueMicrotask') {
    return 'Imperative timers are disabled in :::js; use the declarative <Timer durationSec={...} /> primitive if a timer UI is needed.';
  }
  return 'Dynamic evaluation and host/Node globals are forbidden; write pure declarative state logic inside :::js.';
}

function suggestForUndeclaredIdentifier(
  name: string,
  path: { scope: { getAllBindings(): Record<string, unknown> } },
): string {
  if (UNSUPPORTED_REACT_HOOKS.has(name) || (/^use[A-Z]/.test(name) && name !== 'useState')) {
    return REACT_HOOKS_HINT;
  }
  if (name === 'useState') {
    return `Declare state at top level inside :::js using array destructuring \`const [value, setValue] = useState(initialValue);\`. ${REACT_HOOKS_HINT}`;
  }
  if (name === 'React') {
    return `React is not imported in the sandbox; write JSX primitives directly and call useState(initialValue) inside :::js. ${REACT_HOOKS_HINT}`;
  }

  const allBindings = Object.keys(path.scope.getAllBindings()).filter(
    (b) => b === '__CATALOG__' || !b.startsWith('__'),
  );
  const candidatePool = new Set<string>([...allBindings, ...KNOWN_SANDBOX_GLOBALS]);
  const closest = findClosestMatch(name, candidatePool, 3);
  if (closest) {
    return `Did you mean "${closest}"? Declare local variables inside :::js before referencing them in JSX.`;
  }
  if (/catalog|items|products|skus/i.test(name)) {
    return 'Did you mean "__CATALOG__"? Read pre-verified product data from __CATALOG__ and declare local variables inside :::js before referencing them in JSX.';
  }
  if (/price|cny|currency|yuan|money/i.test(name) && /fmt|format/i.test(name)) {
    return 'Did you mean "formatCny"? Use formatCny(priceCent) to format cent amounts and declare helpers inside :::js.';
  }
  if (/proposal|draft|cart|basket/i.test(name) && /sync|update|set/i.test(name)) {
    return 'Did you mean "syncProposalDraft"? Call syncProposalDraft([{ skuId, quantity }], { budgetCent }) inside :::js.';
  }
  return 'Declare local variables inside :::js before referencing them in JSX (or read pre-verified data from __CATALOG__).';
}

function isValidBoundUseStateCall(path: NodePath<t.CallExpression>): boolean {
  if (!path.parentPath.isVariableDeclarator() || path.parentPath.node.init !== path.node) {
    return false;
  }
  const id = path.parentPath.node.id;
  if (!t.isArrayPattern(id) || id.elements.length < 1 || id.elements.length > 2) {
    return false;
  }
  let cur: NodePath | null = path.parentPath;
  while (cur) {
    if (
      cur.isIfStatement() ||
      cur.isConditionalExpression() ||
      cur.isForStatement() ||
      cur.isForInStatement() ||
      cur.isForOfStatement() ||
      cur.isWhileStatement() ||
      cur.isDoWhileStatement() ||
      cur.isSwitchStatement() ||
      cur.isLogicalExpression()
    ) {
      return false;
    }
    if (cur.isCallExpression()) {
      return false;
    }
    cur = cur.parentPath;
  }
  return true;
}

function suggestForDisallowedComponent(compName: string): string {
  const direct = COMPONENT_SUGGESTION_HINTS[compName.toLowerCase()];
  if (direct) return direct;

  const closest = findClosestMatch(compName, ALLOWED_COMPONENTS, 3);
  if (closest) {
    return `Did you mean <${closest}>? Allowed primitives include: Box, Stack, Row, Grid, Text, Heading, Media, Button, Pill, Slider, Stepper, Select, Segmented, Tabs, Switch, Checkbox, Metric, Progress, Badge, BarChart, LineChart, DonutChart, Table, Divider, Alert, Svg.`;
  }
  return `Replace <${compName}> with an allowed primitive (<Box>, <Stack>, <Row>, <Grid>, <Text>, <Heading>, <Media>, <Button>, <Pill>, <Slider>, <Stepper>, <Select>, <Segmented>, <Tabs>, <Switch>, <Checkbox>, <Metric>, <Progress>, <Badge>, <BarChart>, <LineChart>, <DonutChart>, <Table>, <Divider>, <Alert>, <Svg>).`;
}

function formatAllowedPropsList(compName: AllowedComponentName): string {
  const props = Array.from(COMPONENT_ALLOWED_PROPS[compName]);
  const events = Array.from(COMPONENT_ALLOWED_EVENTS[compName] ?? []);
  const eventNote = events.length > 0 ? ` (events: ${events.join(', ')})` : '';
  return `Allowed props on <${compName}>: ${props.join(', ')}${eventNote}.`;
}

function suggestForDisallowedProp(compName: AllowedComponentName, keyName: string | null): string {
  const allowedListText = formatAllowedPropsList(compName);
  if (!keyName) {
    return `Pass static allowlisted prop names instead of dynamic computed keys. ${allowedListText}`;
  }

  const allowedProps = COMPONENT_ALLOWED_PROPS[compName];
  const allowedEvents = COMPONENT_ALLOWED_EVENTS[compName] ?? new Set<string>();
  const lower = keyName.toLowerCase();

  if (lower === 'classname' || lower === 'class' || lower === 'style') {
    if (compName === 'Box') {
      return `CSS "${keyName}" is forbidden; use <Box> layout props (p, px, py, gap, direction, align, justify, surface, border, radius, shadow). ${allowedListText}`;
    }
    return `CSS "${keyName}" is forbidden; wrap with <Box> layout props (p, gap, direction, surface, border, radius) or use semantic tone/variant/size props. ${allowedListText}`;
  }

  if (lower === 'src' || lower === 'href' || lower === 'xlink:href' || lower === 'xlinkhref' || lower === 'url' || lower === 'imageurl') {
    if (compName === 'Media') {
      return `Raw URL prop "${keyName}" is forbidden on <Media>; pass authoritative skuId={...} (or resourceId) instead. ${allowedListText}`;
    }
    return `Raw URL prop "${keyName}" is forbidden; for product images use <Media skuId={...} />. ${allowedListText}`;
  }

  if (lower === 'innerhtml' || lower === 'outerhtml' || lower === 'dangerouslysetinnerhtml' || lower === 'vhtml' || lower === 'srcdoc') {
    return `Raw HTML injection prop "${keyName}" is forbidden; pass plain text via text/label props or JSX children. ${allowedListText}`;
  }

  if (lower === 'data' || lower === 'dataset' || lower === 'datasets' || lower === 'values' || lower === 'chartdata') {
    if (compName === 'LineChart') {
      return `Use "series" + "labels" (or "items", or "points" with mode="quadrant") instead of "${keyName}" on <LineChart>. ${allowedListText}`;
    }
    if (compName === 'BarChart' || compName === 'DonutChart') {
      return `Use "items" (array of { label, value }) instead of "${keyName}" on <${compName}>. ${allowedListText}`;
    }
    if (compName === 'Table') {
      return `Use "columns" and "rows" instead of "${keyName}" on <Table>. ${allowedListText}`;
    }
  }

  if (/^on[A-Z]/.test(keyName) || lower === 'onclick' || lower === 'onchange' || lower === 'onselect' || lower === 'oninput') {
    const eventsArr = Array.from(allowedEvents);
    if (eventsArr.length > 0) {
      const closestEvt = findClosestMatch(keyName, eventsArr, 4) ?? eventsArr[0];
      return `Event "${keyName}" is not supported on <${compName}>; did you mean "${closestEvt}"? ${allowedListText}`;
    }
    return `<${compName}> does not support event handlers; use <Button onClick={...}>, <Pill onClick={...}>, or <Box onClick={...}> for interactive clicks. ${allowedListText}`;
  }

  if ((lower === 'content' || lower === 'children' || lower === 'value') && allowedProps.has('text')) {
    return `Did you mean "text" (or JSX text children)? ${allowedListText}`;
  }
  if ((lower === 'text' || lower === 'caption' || lower === 'children') && !allowedProps.has(keyName) && allowedProps.has('label')) {
    return `Did you mean "label"? ${allowedListText}`;
  }
  if ((lower === 'padding' || lower === 'margin') && compName === 'Box') {
    return `Use shorthand spacing props ("p", "px", "py", "pt", "pb", "pl", "pr") or parent "gap" on <Box>. ${allowedListText}`;
  }
  if ((lower === 'color' || lower === 'status' || lower === 'severity') && allowedProps.has('tone')) {
    return `Did you mean "tone"? ${allowedListText}`;
  }
  if ((lower === 'type' || lower === 'kind' || lower === 'theme') && !allowedProps.has(keyName) && allowedProps.has('variant')) {
    return `Did you mean "variant"? ${allowedListText}`;
  }
  if (lower === 'width' && allowedProps.has('w')) {
    return `Did you mean "w"? ${allowedListText}`;
  }
  if (lower === 'height' && allowedProps.has('h')) {
    return `Did you mean "h"? ${allowedListText}`;
  }
  if ((lower === 'cols' || lower === 'col') && allowedProps.has('columns')) {
    return `Did you mean "columns"? ${allowedListText}`;
  }

  const candidateAttrs = [...Array.from(allowedProps), ...Array.from(allowedEvents)];
  const closest = findClosestMatch(keyName, candidateAttrs, 3);
  if (closest) {
    return `Did you mean "${closest}"? ${allowedListText}`;
  }
  return allowedListText;
}

function formatSingleErrorIssue(issue: StaticVerifyIssue): string {
  const locPrefix =
    typeof issue.line === 'number' && typeof issue.column === 'number'
      ? `[L${issue.line}:C${issue.column}] `
      : typeof issue.line === 'number'
        ? `[L${issue.line}] `
        : '';
  const hint = issue.suggestion ? ` Hint: ${issue.suggestion}` : '';
  return `${locPrefix}${issue.message}${hint}`;
}

function formatVerifyMessage(errorIssues: readonly StaticVerifyIssue[]): string {
  if (errorIssues.length === 0) return '';
  const deduped: StaticVerifyIssue[] = [];
  const seen = new Set<string>();
  for (const issue of errorIssues) {
    const sig = `${issue.code}:${issue.line ?? ''}:${issue.column ?? ''}:${issue.message}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(issue);
  }
  const top = deduped.slice(0, 3);
  const primary = formatSingleErrorIssue(top[0]);
  if (top.length === 1) return primary;
  const extras = top.slice(1).map((err) => formatSingleErrorIssue(err));
  const remaining = deduped.length > 3 ? ` (+${deduped.length - 3} more)` : '';
  return `${primary}; Also: ${extras.join('; Also: ')}${remaining}`;
}

function evalStaticString(node: t.Node | null | undefined, depth = 0): string | null {
  if (!node || depth > 8) return null;
  if (t.isStringLiteral(node)) return node.value;
  if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join('');
  }
  if (t.isBinaryExpression(node) && node.operator === '+') {
    const left = evalStaticString(node.left, depth + 1);
    const right = evalStaticString(node.right, depth + 1);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

export function staticVerifyCompiledProgram(code: string): StaticVerifyResult {
  const started = performance.now();
  const issues: StaticVerifyIssue[] = [];
  let nodeCallCount = 0;
  let pushCount = 0;

  if (typeof code !== 'string' || !code.trim()) {
    const emptyIssue = buildIssue({
      code: 'EMPTY_PROGRAM',
      severity: 'error',
      message: 'Compiled program code is empty.',
    });
    return {
      ok: false,
      errorCode: 'EMPTY_PROGRAM',
      message: emptyIssue.message,
      issues: [emptyIssue],
      nodeCallCount: 0,
      executionMs: Number((performance.now() - started).toFixed(3)),
      executesModelJs: false,
    };
  }

  let ast: t.File;
  try {
    ast = parse(code, {
      sourceType: 'script',
      strictMode: true,
      errorRecovery: false,
    });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const errLoc = (err as { loc?: { line?: number; column?: number } } | null)?.loc;
    const errLine = typeof errLoc?.line === 'number' ? errLoc.line : undefined;
    const errCol = typeof errLoc?.column === 'number' ? errLoc.column + 1 : undefined;
    const excerpt = extractLineExcerpt(code, errLine, errCol);
    const msg = excerpt ? `${rawMsg} | Excerpt: ${excerpt}` : rawMsg;
    const syntaxIssue = buildIssue({
      code: 'SYNTAX_ERROR',
      severity: 'error',
      message: msg,
      line: errLine,
      column: errCol,
      suggestion:
        'Fix the syntax error near the excerpt (check closed JSX tags, balanced braces/parentheses, and valid :::js expressions).',
    });
    return {
      ok: false,
      errorCode: 'SYNTAX_ERROR',
      message: formatVerifyMessage([syntaxIssue]),
      issues: [syntaxIssue],
      nodeCallCount: 0,
      executionMs: Number((performance.now() - started).toFixed(3)),
      executesModelJs: false,
    };
  }

  traverse(ast, {
    ReferencedIdentifier(path) {
      const name = path.node.name;
      if (path.scope.hasBinding(name)) return;
      // Ignore `typeof foo` existence checks
      if (path.parentPath.isUnaryExpression({ operator: 'typeof' })) return;
      const { line, column } = getNodeLoc(path.node);
      if (FORBIDDEN_RUNTIME_GLOBALS.has(name)) {
        issues.push(
          buildIssue({
            code: 'FORBIDDEN_GLOBAL',
            severity: 'error',
            message: `Forbidden global "${name}" is not available in the zero-network sandbox.`,
            line,
            column,
            suggestion: suggestForForbiddenGlobal(name),
          }),
        );
        return;
      }
      if (!ALLOWED_ES_BUILTINS.has(name)) {
        issues.push(
          buildIssue({
            code: 'UNDECLARED_IDENTIFIER',
            severity: 'error',
            message: `ReferenceError: ${name} is not defined`,
            line,
            column,
            suggestion: suggestForUndeclaredIdentifier(name, path),
          }),
        );
      }
    },

    WithStatement(path) {
      const { line, column } = getNodeLoc(path.node);
      issues.push(
        buildIssue({
          code: 'FORBIDDEN_WITH_STATEMENT',
          severity: 'error',
          message: '"with" statements are forbidden in the sandbox.',
          line,
          column,
          suggestion: 'Remove the "with" statement and access object properties explicitly.',
        }),
      );
    },

    MetaProperty(path) {
      const { line, column } = getNodeLoc(path.node);
      issues.push(
        buildIssue({
          code: 'FORBIDDEN_META_PROPERTY',
          severity: 'error',
          message: 'Meta properties (such as import.meta) are forbidden in the sandbox.',
          line,
          column,
          suggestion: 'Remove import.meta or new.target meta properties.',
        }),
      );
    },

    ImportExpression(path) {
      const { line, column } = getNodeLoc(path.node);
      issues.push(
        buildIssue({
          code: 'FORBIDDEN_DYNAMIC_IMPORT',
          severity: 'error',
          message: 'Dynamic import() is forbidden in the zero-network sandbox.',
          line,
          column,
          suggestion: 'Remove import(); sandbox helpers (useState, formatCny, syncProposalDraft, __CATALOG__) are pre-injected.',
        }),
      );
    },

    MemberExpression(path) {
      const prop = path.node.property;
      const key =
        !path.node.computed && t.isIdentifier(prop)
          ? prop.name
          : path.node.computed
            ? evalStaticString(prop)
            : null;
      if (key && FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        const { line, column } = getNodeLoc(prop.loc ? prop : path.node);
        issues.push(
          buildIssue({
            code: 'FORBIDDEN_PROTOTYPE_ACCESS',
            severity: 'error',
            message: `Access to prototype property "${key}" is forbidden in the sandbox.`,
            line,
            column,
            suggestion: 'Use plain object fields or Object.keys()/Map instead of accessing __proto__, prototype, or constructor.',
          }),
        );
        return;
      }
      if (key && t.isIdentifier(path.node.object, { name: 'Fn' }) && !ALLOWED_FN_HELPER_SET.has(key)) {
        const fnBinding = path.scope.getBinding('Fn');
        const isSandboxFn =
          !fnBinding ||
          (fnBinding.path.isVariableDeclarator() &&
            t.isMemberExpression(fnBinding.path.node.init) &&
            t.isIdentifier(fnBinding.path.node.init.object, { name: '__rt' }) &&
            t.isIdentifier(fnBinding.path.node.init.property, { name: 'Fn' }));
        if (isSandboxFn) {
          const { line, column } = getNodeLoc(prop.loc ? prop : path.node);
          const closest = findClosestMatch(key, ALLOWED_FN_HELPER_NAMES);
          const hint = closest ? `Did you mean "Fn.${closest}"? ` : '';
          issues.push(
            buildIssue({
              code: 'UNKNOWN_FN_HELPER',
              severity: 'error',
              message: `Unknown sandbox helper "Fn.${key}".`,
              line,
              column,
              suggestion: `${hint}Allowed Fn helpers: ${ALLOWED_FN_HELPER_NAMES.join(', ')}.`,
            }),
          );
        }
      }
    },

    ObjectPattern(path) {
      for (const prop of path.node.properties) {
        if (!t.isObjectProperty(prop)) continue;
        const key =
          !prop.computed && t.isIdentifier(prop.key)
            ? prop.key.name
            : evalStaticString(prop.key);
        if (key && FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
          const { line, column } = getNodeLoc(prop);
          issues.push(
            buildIssue({
              code: 'FORBIDDEN_PROTOTYPE_ACCESS',
              severity: 'error',
              message: `Destructuring prototype property "${key}" is forbidden in the sandbox.`,
              line,
              column,
              suggestion: 'Do not destructure __proto__, prototype, or constructor.',
            }),
          );
        }
      }
    },

    LogicalExpression(path) {
      if (path.node.operator !== '||') return;
      if (
        t.isMemberExpression(path.node.left) &&
        !path.node.left.computed &&
        t.isIdentifier(path.node.left.property) &&
        FALSY_ZERO_NUMERIC_PROPS.has(path.node.left.property.name)
      ) {
        const fieldName = path.node.left.property.name;
        const { line, column } = getNodeLoc(path.node);
        issues.push(
          buildIssue({
            code: 'FALSY_ZERO_COALESCING',
            severity: 'warning',
            message: `Numeric field "${fieldName}" can legitimately be 0; use "??" instead of "||".`,
            line,
            column,
            suggestion: `Replace "${fieldName} || ..." with "${fieldName} ?? ..." so legitimate 0 values are preserved.`,
          }),
        );
      }
    },

    CallExpression(path) {
      const callee = path.node.callee;
      if (t.isImport(callee)) {
        const { line, column } = getNodeLoc(path.node);
        issues.push(
          buildIssue({
            code: 'FORBIDDEN_DYNAMIC_IMPORT',
            severity: 'error',
            message: 'Dynamic import() is forbidden in the zero-network sandbox.',
            line,
            column,
            suggestion: 'Remove import(); sandbox helpers (useState, formatCny, syncProposalDraft, __CATALOG__) are pre-injected.',
          }),
        );
        return;
      }
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.object) && (callee.object.name === 'Object' || callee.object.name === 'Reflect')) {
        const methodName = !callee.computed && t.isIdentifier(callee.property)
          ? callee.property.name
          : callee.computed
            ? evalStaticString(callee.property)
            : null;
        if (methodName && FORBIDDEN_OBJECT_PROTO_METHODS.has(methodName)) {
          const { line, column } = getNodeLoc(path.node);
          issues.push(
            buildIssue({
              code: 'FORBIDDEN_PROTOTYPE_ACCESS',
              severity: 'error',
              message: `${callee.object.name}.${methodName} is forbidden in the sandbox.`,
              line,
              column,
              suggestion: 'Prototype mutation and inspection APIs are disabled in the sandbox.',
            }),
          );
          return;
        }
        if (methodName && GUARDED_OBJECT_DEFINE_METHODS.has(methodName)) {
          const propArg = path.node.arguments[1];
          const staticProp = evalStaticString(propArg);
          if (methodName === 'defineProperties' || !staticProp || FORBIDDEN_PROTOTYPE_KEYS.has(staticProp)) {
            const { line, column } = getNodeLoc(path.node);
            issues.push(
              buildIssue({
                code: 'FORBIDDEN_PROTOTYPE_ACCESS',
                severity: 'error',
                message: `${callee.object.name}.${methodName} targeting prototype or dynamic keys is forbidden in the sandbox.`,
                line,
                column,
                suggestion: 'Assign plain object properties directly instead of calling Object.defineProperty on dynamic/prototype keys.',
              }),
            );
            return;
          }
        }
      }
      if (!t.isIdentifier(callee)) return;
      if (callee.name === 'useState' && path.scope.hasBinding('useState')) {
        if (!isValidBoundUseStateCall(path)) {
          const { line, column } = getNodeLoc(path.node);
          issues.push(
            buildIssue({
              code: 'UNDECLARED_IDENTIFIER',
              severity: 'error',
              message: 'Invalid useState() call pattern; state hooks must use top-level array destructuring.',
              line,
              column,
              suggestion: `Use top-level array destructuring \`const [value, setValue] = useState(initialValue);\` inside :::js. ${REACT_HOOKS_HINT}`,
            }),
          );
        }
        return;
      }
      if (callee.name === '__push') {
        pushCount += 1;
        return;
      }
      if (callee.name !== '__h') return;
      nodeCallCount += 1;
      const [compArg, , propsArg] = path.node.arguments;
      if (!t.isStringLiteral(compArg)) return;
      const compName = compArg.value;
      if (!ALLOWED_COMPONENT_SET.has(compName)) {
        const { line, column } = getNodeLoc(compArg.loc ? compArg : path.node);
        issues.push(
          buildIssue({
            code: 'DISALLOWED_COMPONENT',
            severity: 'error',
            message: `Component <${compName}> is not in the allowed primitive catalog.`,
            line,
            column,
            suggestion: suggestForDisallowedComponent(compName),
          }),
        );
        return;
      }
      const typedComp = compName as AllowedComponentName;
      const allowedProps = COMPONENT_ALLOWED_PROPS[typedComp];
      if (propsArg && t.isObjectExpression(propsArg)) {
        for (const prop of propsArg.properties) {
          if (t.isSpreadElement(prop)) {
            const { line, column } = getNodeLoc(prop);
            issues.push(
              buildIssue({
                code: 'DISALLOWED_PROP_SPREAD',
                severity: 'error',
                message: `Spread props are not allowed on <${compName}>; pass explicit allowlisted props.`,
                line,
                column,
                suggestion: `Pass explicit props instead of {...spread}. ${formatAllowedPropsList(typedComp)}`,
              }),
            );
            continue;
          }
          if (!t.isObjectProperty(prop)) continue;
          const keyName = !prop.computed
            ? t.isIdentifier(prop.key)
              ? prop.key.name
              : t.isStringLiteral(prop.key)
                ? prop.key.value
                : null
            : evalStaticString(prop.key);
          if (!keyName) {
            const { line, column } = getNodeLoc(prop);
            issues.push(
              buildIssue({
                code: 'DISALLOWED_PROP',
                severity: 'error',
                message: `Dynamic computed prop key is not allowed on <${compName}>.`,
                line,
                column,
                suggestion: suggestForDisallowedProp(typedComp, null),
              }),
            );
            continue;
          }
          if (FORBIDDEN_PROP_KEYS.has(keyName) || !allowedProps.has(keyName)) {
            const { line, column } = getNodeLoc(prop);
            issues.push(
              buildIssue({
                code: 'DISALLOWED_PROP',
                severity: 'error',
                message: `Prop "${keyName}" is not allowed on <${compName}>.`,
                line,
                column,
                suggestion: suggestForDisallowedProp(typedComp, keyName),
              }),
            );
          }
        }
      }
    },
  });

  if (pushCount === 0 && nodeCallCount === 0) {
    issues.push(
      buildIssue({
        code: 'EMPTY_TREE',
        severity: 'error',
        message: 'Compiled program renders no UI primitives.',
        suggestion: 'Render at least one allowed JSX UI primitive (e.g., <Box>, <Stack>, <Text>).',
      }),
    );
  }

  const errorIssues = issues.filter((i) => i.severity === 'error');
  const firstError = errorIssues[0];
  const executionMs = Number((performance.now() - started).toFixed(3));
  if (firstError) {
    return {
      ok: false,
      errorCode: firstError.code,
      message: formatVerifyMessage(errorIssues),
      issues,
      nodeCallCount,
      executionMs,
      executesModelJs: false,
    };
  }
  return {
    ok: true,
    issues,
    nodeCallCount,
    executionMs,
    executesModelJs: false,
  };
}
