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
import _traverse from '@babel/traverse';
import * as t from '@babel/types';
import {
  ALLOWED_COMPONENT_SET,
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
]);

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const FORBIDDEN_OBJECT_PROTO_METHODS = new Set(['setPrototypeOf', 'getPrototypeOf']);
const GUARDED_OBJECT_DEFINE_METHODS = new Set(['defineProperty', 'defineProperties', 'getOwnPropertyDescriptor']);
const FALSY_ZERO_NUMERIC_PROPS = new Set(['sugarScore', 'caffeineScore', 'priceCent', 'available']);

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
    return {
      ok: false,
      errorCode: 'EMPTY_PROGRAM',
      message: 'Compiled program code is empty.',
      issues: [{ code: 'EMPTY_PROGRAM', severity: 'error', message: 'Compiled program code is empty.' }],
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
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorCode: 'SYNTAX_ERROR',
      message: msg,
      issues: [{ code: 'SYNTAX_ERROR', severity: 'error', message: msg }],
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
      const line = path.node.loc?.start.line;
      if (FORBIDDEN_RUNTIME_GLOBALS.has(name)) {
        issues.push({
          code: 'FORBIDDEN_GLOBAL',
          severity: 'error',
          message: `Forbidden global "${name}" is not available in the zero-network sandbox.`,
          line,
        });
        return;
      }
      if (!ALLOWED_ES_BUILTINS.has(name)) {
        issues.push({
          code: 'UNDECLARED_IDENTIFIER',
          severity: 'error',
          message: `ReferenceError: ${name} is not defined`,
          line,
        });
      }
    },

    WithStatement(path) {
      issues.push({
        code: 'FORBIDDEN_WITH_STATEMENT',
        severity: 'error',
        message: '"with" statements are forbidden in the sandbox.',
        line: path.node.loc?.start.line,
      });
    },

    MetaProperty(path) {
      issues.push({
        code: 'FORBIDDEN_META_PROPERTY',
        severity: 'error',
        message: 'Meta properties (such as import.meta) are forbidden in the sandbox.',
        line: path.node.loc?.start.line,
      });
    },

    ImportExpression(path) {
      issues.push({
        code: 'FORBIDDEN_DYNAMIC_IMPORT',
        severity: 'error',
        message: 'Dynamic import() is forbidden in the zero-network sandbox.',
        line: path.node.loc?.start.line,
      });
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
        issues.push({
          code: 'FORBIDDEN_PROTOTYPE_ACCESS',
          severity: 'error',
          message: `Access to prototype property "${key}" is forbidden in the sandbox.`,
          line: path.node.loc?.start.line,
        });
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
          issues.push({
            code: 'FORBIDDEN_PROTOTYPE_ACCESS',
            severity: 'error',
            message: `Destructuring prototype property "${key}" is forbidden in the sandbox.`,
            line: prop.loc?.start.line,
          });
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
        issues.push({
          code: 'FALSY_ZERO_COALESCING',
          severity: 'warning',
          message: `Numeric field "${path.node.left.property.name}" can legitimately be 0; use "??" instead of "||".`,
          line: path.node.loc?.start.line,
        });
      }
    },

    CallExpression(path) {
      const callee = path.node.callee;
      if (t.isImport(callee)) {
        issues.push({
          code: 'FORBIDDEN_DYNAMIC_IMPORT',
          severity: 'error',
          message: 'Dynamic import() is forbidden in the zero-network sandbox.',
          line: path.node.loc?.start.line,
        });
        return;
      }
      if (t.isMemberExpression(callee) && t.isIdentifier(callee.object) && (callee.object.name === 'Object' || callee.object.name === 'Reflect')) {
        const methodName = !callee.computed && t.isIdentifier(callee.property)
          ? callee.property.name
          : callee.computed
            ? evalStaticString(callee.property)
            : null;
        if (methodName && FORBIDDEN_OBJECT_PROTO_METHODS.has(methodName)) {
          issues.push({
            code: 'FORBIDDEN_PROTOTYPE_ACCESS',
            severity: 'error',
            message: `${callee.object.name}.${methodName} is forbidden in the sandbox.`,
            line: path.node.loc?.start.line,
          });
          return;
        }
        if (methodName && GUARDED_OBJECT_DEFINE_METHODS.has(methodName)) {
          const propArg = path.node.arguments[1];
          const staticProp = evalStaticString(propArg);
          if (methodName === 'defineProperties' || !staticProp || FORBIDDEN_PROTOTYPE_KEYS.has(staticProp)) {
            issues.push({
              code: 'FORBIDDEN_PROTOTYPE_ACCESS',
              severity: 'error',
              message: `${callee.object.name}.${methodName} targeting prototype or dynamic keys is forbidden in the sandbox.`,
              line: path.node.loc?.start.line,
            });
            return;
          }
        }
      }
      if (!t.isIdentifier(callee)) return;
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
        issues.push({
          code: 'DISALLOWED_COMPONENT',
          severity: 'error',
          message: `Component <${compName}> is not in the allowed primitive catalog.`,
          line: path.node.loc?.start.line,
        });
        return;
      }
      const allowedProps = COMPONENT_ALLOWED_PROPS[compName as AllowedComponentName];
      if (propsArg && t.isObjectExpression(propsArg)) {
        for (const prop of propsArg.properties) {
          if (t.isSpreadElement(prop)) {
            issues.push({
              code: 'DISALLOWED_PROP_SPREAD',
              severity: 'error',
              message: `Spread props are not allowed on <${compName}>; pass explicit allowlisted props.`,
              line: prop.loc?.start.line,
            });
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
            issues.push({
              code: 'DISALLOWED_PROP',
              severity: 'error',
              message: `Dynamic computed prop key is not allowed on <${compName}>.`,
              line: prop.loc?.start.line,
            });
            continue;
          }
          if (FORBIDDEN_PROP_KEYS.has(keyName) || !allowedProps.has(keyName)) {
            issues.push({
              code: 'DISALLOWED_PROP',
              severity: 'error',
              message: `Prop "${keyName}" is not allowed on <${compName}>.`,
              line: prop.loc?.start.line,
            });
          }
        }
      }
    },
  });

  if (pushCount === 0 && nodeCallCount === 0) {
    issues.push({
      code: 'EMPTY_TREE',
      severity: 'error',
      message: 'Compiled program renders no UI primitives.',
    });
  }

  const firstError = issues.find((i) => i.severity === 'error');
  const executionMs = Number((performance.now() - started).toFixed(3));
  if (firstError) {
    return {
      ok: false,
      errorCode: firstError.code,
      message: firstError.message,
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
