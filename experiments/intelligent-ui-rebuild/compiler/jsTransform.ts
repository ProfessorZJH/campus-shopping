import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  ALLOWED_COMPONENT_SET,
  COMPONENT_ALLOWED_EVENTS,
  FORBIDDEN_PROP_KEYS,
  type AllowedComponentName,
  type AsyncResourceDescriptor,
  type CompileWarning,
} from '../shared/protocol.ts';

// Handle ESM/CJS interop cleanly across Node/Vitest/tsx
const traverse: typeof _traverse =
  typeof _traverse === 'function' ? _traverse : (_traverse as unknown as { default: typeof _traverse }).default;
const generate: typeof _generate =
  typeof _generate === 'function' ? _generate : (_generate as unknown as { default: typeof _generate }).default;

export interface TransformResult {
  code: string;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
  declaredStates: string[];
}

const COMPILER_FORBIDDEN_GLOBALS = new Set([
  'eval',
  'Function',
  'importScripts',
  'require',
  'process',
  '__proto__',
]);

const TEXT_CHILD_PROP_BY_COMPONENT: Partial<Record<AllowedComponentName, string>> = {
  Heading: 'text',
  Text: 'text',
  Button: 'label',
  Badge: 'label',
  Alert: 'text',
};

function getJsxTagName(name: t.JSXIdentifier | t.JSXMemberExpression | t.JSXNamespacedName): string {
  if (t.isJSXIdentifier(name)) return name.name;
  if (t.isJSXMemberExpression(name)) return `${getJsxTagName(name.object)}.${name.property.name}`;
  return `${name.namespace.name}:${name.name.name}`;
}

function buildTextConcatExpr(exprs: t.Expression[]): t.Expression {
  if (exprs.length === 0) return t.stringLiteral('');
  if (exprs.length === 1) {
    const first = exprs[0];
    return t.isStringLiteral(first)
      ? first
      : t.callExpression(t.identifier('__txt'), [first]);
  }
  return exprs.reduce<t.Expression>((acc, cur, idx) => {
    const curExpr = t.isStringLiteral(cur) ? cur : t.callExpression(t.identifier('__txt'), [cur]);
    if (idx === 0) return curExpr;
    return t.binaryExpression('+', acc, curExpr);
  }, t.stringLiteral(''));
}

function assertSafeAst(ast: t.File, blockId: string): void {
  traverse(ast, {
    ImportDeclaration() {
      throw new Error(`COMPILER_SECURITY_REJECT: import declarations are forbidden (${blockId})`);
    },
    ExportNamedDeclaration() {
      throw new Error(`COMPILER_SECURITY_REJECT: export declarations are forbidden (${blockId})`);
    },
    ExportDefaultDeclaration() {
      throw new Error(`COMPILER_SECURITY_REJECT: export default is forbidden (${blockId})`);
    },
    ExportAllDeclaration() {
      throw new Error(`COMPILER_SECURITY_REJECT: export all is forbidden (${blockId})`);
    },
    WithStatement() {
      throw new Error(`COMPILER_SECURITY_REJECT: with statement is forbidden (${blockId})`);
    },
    Import() {
      throw new Error(`COMPILER_SECURITY_REJECT: dynamic import() is forbidden (${blockId})`);
    },
    Identifier(path) {
      if (
        COMPILER_FORBIDDEN_GLOBALS.has(path.node.name) &&
        !path.isObjectProperty() &&
        !(path.parentPath.isMemberExpression() && path.parentPath.node.property === path.node && !path.parentPath.node.computed)
      ) {
        if (path.node.name === '__proto__') {
          throw new Error(`COMPILER_SECURITY_REJECT: __proto__ access is forbidden (${blockId})`);
        }
        if (
          path.parentPath.isCallExpression() &&
          path.parentPath.node.callee === path.node
        ) {
          throw new Error(`COMPILER_SECURITY_REJECT: calling ${path.node.name}() is forbidden (${blockId})`);
        }
        if (
          path.parentPath.isNewExpression() &&
          path.parentPath.node.callee === path.node
        ) {
          throw new Error(`COMPILER_SECURITY_REJECT: new ${path.node.name}() is forbidden (${blockId})`);
        }
      }
    },
    MemberExpression(path) {
      if (
        !path.node.computed &&
        t.isIdentifier(path.node.property) &&
        (path.node.property.name === '__proto__' || path.node.property.name === 'prototype')
      ) {
        throw new Error(`COMPILER_SECURITY_REJECT: prototype manipulation (${path.node.property.name}) is forbidden (${blockId})`);
      }
      if (
        path.node.computed &&
        t.isStringLiteral(path.node.property) &&
        FORBIDDEN_PROP_KEYS.has(path.node.property.value)
      ) {
        throw new Error(`COMPILER_SECURITY_REJECT: forbidden property key "${path.node.property.value}" (${blockId})`);
      }
    },
  });
}

function compileJsxElement(
  el: t.JSXElement | t.JSXFragment,
  blockId: string,
  pathSuffix: string,
  warnings: CompileWarning[],
  asyncResources: AsyncResourceDescriptor[],
): t.Expression {
  if (t.isJSXFragment(el)) {
    const childExprs = compileJsxChildren(el.children, blockId, pathSuffix, warnings, asyncResources).vnodes;
    return t.callExpression(t.identifier('__h'), [
      t.stringLiteral('Stack'),
      t.stringLiteral(`${blockId}:Frag:${pathSuffix}`),
      t.objectExpression([t.objectProperty(t.identifier('gap'), t.numericLiteral(8))]),
      t.arrayExpression(childExprs),
    ]);
  }

  const tagName = getJsxTagName(el.openingElement.name);
  const basePath = `${blockId}:${tagName}:${pathSuffix}`;

  if (!ALLOWED_COMPONENT_SET.has(tagName)) {
    warnings.push({
      code: 'UNKNOWN_COMPONENT_DOWNGRADED',
      message: `Component <${tagName}> is not in catalog; safely downgraded to Alert.`,
      blockId,
    });
    return t.callExpression(t.identifier('__h'), [
      t.stringLiteral('Alert'),
      t.stringLiteral(basePath),
      t.objectExpression([
        t.objectProperty(t.identifier('tone'), t.stringLiteral('warning')),
        t.objectProperty(t.identifier('title'), t.stringLiteral('Unsupported component')),
        t.objectProperty(t.identifier('text'), t.stringLiteral(`<${tagName}> is not in the allowed component catalog.`)),
      ]),
      t.arrayExpression([]),
    ]);
  }

  const component = tagName as AllowedComponentName;
  const allowedEvents = COMPONENT_ALLOWED_EVENTS[component];

  let explicitKeyExpr: t.Expression | null = null;
  const propProperties: t.ObjectProperty[] = [];
  const eventProperties: t.ObjectProperty[] = [];
  let hasExplicitTextOrLabel = false;
  const textPropName = TEXT_CHILD_PROP_BY_COMPONENT[component];

  let asyncResourceId: string | null = null;
  let asyncResourceQuery: string | null = null;

  for (const attr of el.openingElement.attributes) {
    if (t.isJSXSpreadAttribute(attr)) {
      warnings.push({
        code: 'SPREAD_ATTR_IGNORED',
        message: `JSX spread attribute ignored on <${tagName}> for strict prop auditing.`,
        blockId,
      });
      continue;
    }
    const attrName = t.isJSXIdentifier(attr.name) ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`;

    if (FORBIDDEN_PROP_KEYS.has(attrName)) {
      throw new Error(`COMPILER_SECURITY_REJECT: forbidden JSX attribute "${attrName}" on <${tagName}> (${blockId})`);
    }

    let valueExpr: t.Expression;
    if (!attr.value) {
      valueExpr = t.booleanLiteral(true);
    } else if (t.isStringLiteral(attr.value)) {
      valueExpr = attr.value;
    } else if (t.isJSXExpressionContainer(attr.value)) {
      if (t.isJSXEmptyExpression(attr.value.expression)) {
        continue;
      }
      valueExpr = attr.value.expression;
    } else {
      continue;
    }

    if (attrName === 'key') {
      explicitKeyExpr = valueExpr;
      continue;
    }
    if (attrName === 'id') {
      if (!explicitKeyExpr) explicitKeyExpr = valueExpr;
      propProperties.push(t.objectProperty(t.identifier('id'), valueExpr));
      continue;
    }

    if (component === 'AsyncResource') {
      if (attrName === 'resourceId' && t.isStringLiteral(valueExpr)) asyncResourceId = valueExpr.value;
      if (attrName === 'query' && t.isStringLiteral(valueExpr)) asyncResourceQuery = valueExpr.value;
    }

    if (attrName === textPropName) {
      hasExplicitTextOrLabel = true;
    }

    if (/^on[A-Z]/.test(attrName)) {
      if (!allowedEvents.has(attrName)) {
        warnings.push({
          code: 'DISALLOWED_EVENT_IGNORED',
          message: `Event ${attrName} is not supported on <${tagName}> and was ignored.`,
          blockId,
        });
        continue;
      }
      eventProperties.push(t.objectProperty(t.identifier(attrName), valueExpr));
    } else {
      propProperties.push(t.objectProperty(t.identifier(attrName), valueExpr));
    }
  }

  if (component === 'AsyncResource' && asyncResourceId) {
    asyncResources.push({
      resourceId: asyncResourceId,
      query: asyncResourceQuery ?? asyncResourceId,
      blockId,
    });
  }

  const nodeIdExpr: t.Expression = explicitKeyExpr
    ? t.callExpression(t.identifier('__key'), [
        t.stringLiteral(blockId),
        t.stringLiteral(tagName),
        explicitKeyExpr,
        t.stringLiteral(pathSuffix),
      ])
    : t.stringLiteral(basePath);

  const compiledChildren = compileJsxChildren(el.children, blockId, pathSuffix, warnings, asyncResources);

  // If this component accepts text/label children (e.g. <Button>Click</Button>, <Heading>Title</Heading>)
  let finalChildVnodes = compiledChildren.vnodes;
  if (textPropName && !hasExplicitTextOrLabel && compiledChildren.textExprs.length > 0) {
    propProperties.push(
      t.objectProperty(t.identifier(textPropName), buildTextConcatExpr(compiledChildren.textExprs)),
    );
    finalChildVnodes = [];
  }

  const eventsObjExpr: t.Expression =
    eventProperties.length > 0
      ? t.objectExpression(
          eventProperties.map((ep) => {
            const evtName = (ep.key as t.Identifier).name;
            return t.objectProperty(
              t.identifier(evtName),
              t.callExpression(t.identifier('__evt'), [
                nodeIdExpr,
                t.stringLiteral(evtName),
                ep.value as t.Expression,
              ]),
            );
          }),
        )
      : t.nullLiteral();

  return t.callExpression(t.identifier('__h'), [
    t.stringLiteral(tagName),
    nodeIdExpr,
    t.objectExpression(propProperties),
    t.arrayExpression(finalChildVnodes),
    eventsObjExpr,
  ]);
}

function compileJsxChildren(
  children: t.JSXElement['children'],
  blockId: string,
  parentSuffix: string,
  warnings: CompileWarning[],
  asyncResources: AsyncResourceDescriptor[],
): { vnodes: t.Expression[]; textExprs: t.Expression[] } {
  const vnodes: t.Expression[] = [];
  const textExprs: t.Expression[] = [];
  let childIdx = 0;

  for (const child of children) {
    if (t.isJSXText(child)) {
      const normalized = child.value.replace(/\s+/g, ' ');
      if (normalized.trim().length > 0) {
        textExprs.push(t.stringLiteral(normalized.trim()));
      }
      continue;
    }
    if (t.isJSXElement(child) || t.isJSXFragment(child)) {
      vnodes.push(
        compileJsxElement(child, blockId, `${parentSuffix}.${childIdx++}`, warnings, asyncResources),
      );
      continue;
    }
    if (t.isJSXExpressionContainer(child)) {
      if (t.isJSXEmptyExpression(child.expression)) continue;
      // Expression inside a text-bearing component vs container component
      const expr = child.expression;
      // Nested JSX inside expression (e.g., cond && <Alert ... /> or items.map(...)) will be transformed by outer traverse
      vnodes.push(expr);
      textExprs.push(expr);
      childIdx += 1;
    }
  }

  return { vnodes, textExprs };
}

export function compileSafeExpression(exprSource: string, blockId: string): string {
  const wrapped = `(${exprSource})`;
  const ast = parse(wrapped, {
    sourceType: 'unambiguous',
    plugins: ['jsx'],
  });
  if (
    ast.program.body.length !== 1 ||
    !t.isExpressionStatement(ast.program.body[0])
  ) {
    throw new Error(`COMPILER_SECURITY_REJECT: interpolation must be a single expression (${blockId})`);
  }
  assertSafeAst(ast, blockId);
  const out = generate(ast.program.body[0].expression, { compact: true });
  return out.code;
}

/**
 * Compiles a `:::js ... :::` logic block using Babel AST:
 * - Static security validation
 * - Rewrites `const [x, setX] = useState(init)` -> `const [x, setX] = __useState("state:x", () => (init))`
 * - Rewrites any inline JSX inside helper functions/variables if present
 */
export function compileJsLogicBlock(
  blockId: string,
  jsSource: string,
  usedStateKeys: Set<string>,
): TransformResult {
  const warnings: CompileWarning[] = [];
  const asyncResources: AsyncResourceDescriptor[] = [];
  const declaredStates: string[] = [];

  const ast = parse(jsSource, {
    sourceType: 'unambiguous',
    plugins: ['jsx'],
    allowReturnOutsideFunction: false,
  });

  assertSafeAst(ast, blockId);

  let stateIdx = 0;
  let jsxIdx = 0;

  traverse(ast, {
    CallExpression(path) {
      if (t.isIdentifier(path.node.callee, { name: 'useState' })) {
        let keyBase = `anon_${blockId}_${stateIdx++}`;
        const parent = path.parentPath.node;
        if (t.isVariableDeclarator(parent) && t.isArrayPattern(parent.id)) {
          const firstEl = parent.id.elements[0];
          if (t.isIdentifier(firstEl)) {
            keyBase = `var:${firstEl.name}`;
          }
        }
        let stateKey = keyBase;
        let suffix = 1;
        while (usedStateKeys.has(stateKey)) {
          stateKey = `${keyBase}#${suffix++}`;
        }
        usedStateKeys.add(stateKey);
        declaredStates.push(stateKey);

        const initArg = path.node.arguments[0];
        const initThunk =
          initArg && t.isExpression(initArg)
            ? t.arrowFunctionExpression([], initArg)
            : t.arrowFunctionExpression([], t.identifier('undefined'));

        path.replaceWith(
          t.callExpression(t.identifier('__useState'), [t.stringLiteral(stateKey), initThunk]),
        );
      }
    },
    JSXElement(path) {
      const compiled = compileJsxElement(path.node, blockId, `j${jsxIdx++}`, warnings, asyncResources);
      path.replaceWith(compiled);
    },
    JSXFragment(path) {
      const compiled = compileJsxElement(path.node, blockId, `f${jsxIdx++}`, warnings, asyncResources);
      path.replaceWith(compiled);
    },
  });

  const out = generate(ast, { compact: false, retainLines: false });
  return {
    code: out.code,
    warnings,
    asyncResources,
    declaredStates,
  };
}

/**
 * Compiles a top-level JSX or JSX-expression block (e.g. `<Grid>...</Grid>` or `{cond && <Alert ... />}`)
 * into `__push(...)` calls without executing anything on the server.
 */
export function compileJsxBlock(blockId: string, jsxSource: string): TransformResult {
  const warnings: CompileWarning[] = [];
  const asyncResources: AsyncResourceDescriptor[] = [];

  const trimmed = jsxSource.trim();
  if (!trimmed) {
    return { code: '', warnings, asyncResources, declaredStates: [] };
  }

  // Top-level `{expr}` unwrapped so Babel parses it as a valid expression
  const exprSource =
    trimmed.startsWith('{') && trimmed.endsWith('}')
      ? `(${trimmed.slice(1, -1)})`
      : `(${trimmed})`;

  const ast = parse(exprSource, {
    sourceType: 'script',
    plugins: ['jsx'],
  });

  assertSafeAst(ast, blockId);

  let jsxIdx = 0;
  traverse(ast, {
    JSXElement(path) {
      const compiled = compileJsxElement(path.node, blockId, `${jsxIdx++}`, warnings, asyncResources);
      path.replaceWith(compiled);
    },
    JSXFragment(path) {
      const compiled = compileJsxElement(path.node, blockId, `f${jsxIdx++}`, warnings, asyncResources);
      path.replaceWith(compiled);
    },
  });

  const out = generate(ast, { compact: false, retainLines: false });
  const exprCode = out.code.replace(/;\s*$/, '');
  return {
    code: `__push(${exprCode});`,
    warnings,
    asyncResources,
    declaredStates: [],
  };
}
