import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import _generate from '@babel/generator';
import * as t from '@babel/types';
import {
  COMPONENT_ALLOWED_EVENTS,
  FORBIDDEN_PROP_KEYS,
  resolvePrimitiveTagName,
  type AllowedComponentName,
  type AsyncResourceDescriptor,
  type CompileWarning,
} from '../../protocol/index.ts';

const traverse: typeof _traverse =
  typeof _traverse === 'function' ? _traverse : (_traverse as unknown as { default: typeof _traverse }).default;
const generate: typeof _generate =
  typeof _generate === 'function' ? _generate : (_generate as unknown as { default: typeof _generate }).default;

export interface TransformResult {
  code: string;
  warnings: CompileWarning[];
  asyncResources: AsyncResourceDescriptor[];
  declaredStates: string[];
  declaredLocalComponents: string[];
}

const COMPILER_FORBIDDEN_GLOBALS = new Set([
  'eval',
  'Function',
  'importScripts',
  'require',
  'process',
  '__proto__',
]);

const CONTAINER_COMPONENTS: ReadonlySet<AllowedComponentName> = new Set([
  'Box',
  'Prose',
  'Stack',
  'Row',
  'Grid',
  'Svg',
  'G',
]);

const TEXT_CHILD_PROP_BY_COMPONENT: Partial<Record<AllowedComponentName, string>> = {
  Heading: 'text',
  Text: 'text',
  Button: 'label',
  Badge: 'label',
  Pill: 'label',
  SvgText: 'text',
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
    return t.isStringLiteral(first) ? first : t.callExpression(t.identifier('__txt'), [first]);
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
        if (path.parentPath.isCallExpression() && path.parentPath.node.callee === path.node) {
          throw new Error(`COMPILER_SECURITY_REJECT: calling ${path.node.name}() is forbidden (${blockId})`);
        }
        if (path.parentPath.isNewExpression() && path.parentPath.node.callee === path.node) {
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

function buildNodeIdExpr(
  blockId: string,
  tagName: string,
  explicitKeyExpr: t.Expression | null,
  inheritedKeyExpr: t.Expression | null,
  pathSuffix: string,
): t.Expression {
  const effectiveKey = explicitKeyExpr
    ? inheritedKeyExpr
      ? t.binaryExpression(
          '+',
          t.binaryExpression('+', t.callExpression(t.identifier('__txt'), [inheritedKeyExpr]), t.stringLiteral(':')),
          t.callExpression(t.identifier('__txt'), [explicitKeyExpr]),
        )
      : explicitKeyExpr
    : inheritedKeyExpr;

  if (effectiveKey) {
    return t.callExpression(t.identifier('__key'), [
      t.stringLiteral(blockId),
      t.stringLiteral(tagName),
      effectiveKey,
      t.stringLiteral(pathSuffix),
    ]);
  }
  return t.callExpression(t.identifier('__key'), [
    t.stringLiteral(blockId),
    t.stringLiteral(tagName),
    t.nullLiteral(),
    t.stringLiteral(pathSuffix),
  ]);
}

function collectLocalComponents(ast: t.File): string[] {
  const found: string[] = [];
  for (const stmt of ast.program.body) {
    if (t.isFunctionDeclaration(stmt) && stmt.id && /^[A-Z][A-Za-z0-9]*$/.test(stmt.id.name)) {
      found.push(stmt.id.name);
    } else if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        if (
          t.isIdentifier(decl.id) &&
          /^[A-Z][A-Za-z0-9]*$/.test(decl.id.name) &&
          (t.isArrowFunctionExpression(decl.init) || t.isFunctionExpression(decl.init))
        ) {
          found.push(decl.id.name);
        }
      }
    }
  }
  return found;
}

function compileJsxElement(
  el: t.JSXElement | t.JSXFragment,
  blockId: string,
  pathSuffix: string,
  inheritedKeyExpr: t.Expression | null,
  localComponents: ReadonlySet<string>,
  warnings: CompileWarning[],
  asyncResources: AsyncResourceDescriptor[],
): t.Expression {
  if (t.isJSXFragment(el)) {
    const childExprs = compileJsxChildren(
      el.children,
      blockId,
      pathSuffix,
      inheritedKeyExpr,
      localComponents,
      warnings,
      asyncResources,
    ).vnodes;
    const nodeIdExpr = buildNodeIdExpr(blockId, 'Frag', null, inheritedKeyExpr, pathSuffix);
    const wrappedChildren =
      childExprs.length > 0
        ? t.callExpression(t.identifier('__withContainer'), [
            t.stringLiteral(`f:${pathSuffix}`),
            t.booleanLiteral(false),
            t.arrowFunctionExpression([], t.arrayExpression(childExprs)),
          ])
        : t.arrayExpression([]);
    return t.callExpression(t.identifier('__h'), [
      t.stringLiteral('Stack'),
      nodeIdExpr,
      t.objectExpression([t.objectProperty(t.identifier('gap'), t.numericLiteral(8))]),
      wrappedChildren,
    ]);
  }

  const rawTagName = getJsxTagName(el.openingElement.name);
  const resolvedPrimitive = resolvePrimitiveTagName(rawTagName);

  // Support model-authored nested function components (executed safely inside QuickJS sandbox)
  if (!resolvedPrimitive && localComponents.has(rawTagName)) {
    let explicitKeyExpr: t.Expression | null = null;
    const propProperties: t.ObjectProperty[] = [];
    for (const attr of el.openingElement.attributes) {
      if (t.isJSXSpreadAttribute(attr)) {
        warnings.push({
          code: 'SPREAD_ATTR_IGNORED',
          message: `JSX spread attribute ignored on <${rawTagName}> for strict prop auditing.`,
          blockId,
        });
        continue;
      }
      const attrName = t.isJSXIdentifier(attr.name) ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`;
      if (FORBIDDEN_PROP_KEYS.has(attrName)) {
        throw new Error(`COMPILER_SECURITY_REJECT: forbidden JSX attribute "${attrName}" on <${rawTagName}> (${blockId})`);
      }
      let valueExpr: t.Expression;
      if (!attr.value) {
        valueExpr = t.booleanLiteral(true);
      } else if (t.isStringLiteral(attr.value)) {
        valueExpr = attr.value;
      } else if (t.isJSXExpressionContainer(attr.value)) {
        if (t.isJSXEmptyExpression(attr.value.expression)) continue;
        valueExpr = attr.value.expression;
      } else {
        continue;
      }
      if (attrName === 'key') {
        explicitKeyExpr = valueExpr;
        continue;
      }
      propProperties.push(t.objectProperty(t.identifier(attrName), valueExpr));
    }

    // Anchor local component instances to (parent container stack + enclosing component
    // scope + semantic key or AST path). Keys only need to be unique among siblings of
    // the same parent; identical keys under different native/local parents NEVER collide.
    const effectiveCallKey = explicitKeyExpr
      ? inheritedKeyExpr
        ? t.binaryExpression(
            '+',
            t.binaryExpression('+', t.callExpression(t.identifier('__txt'), [inheritedKeyExpr]), t.stringLiteral(':')),
            t.callExpression(t.identifier('__txt'), [explicitKeyExpr]),
          )
        : explicitKeyExpr
      : inheritedKeyExpr
        ? t.binaryExpression(
            '+',
            t.binaryExpression('+', t.callExpression(t.identifier('__txt'), [inheritedKeyExpr]), t.stringLiteral('@')),
            t.stringLiteral(pathSuffix),
          )
        : t.stringLiteral(pathSuffix);
    const callSiteId = t.callExpression(t.identifier('__scopeKey'), [
      t.stringLiteral(blockId),
      t.stringLiteral(rawTagName),
      effectiveCallKey,
    ]);
    const compiledChildren = compileJsxChildren(
      el.children,
      blockId,
      pathSuffix,
      explicitKeyExpr ?? inheritedKeyExpr,
      localComponents,
      warnings,
      asyncResources,
    );
    if (compiledChildren.vnodes.length > 0) {
      propProperties.push(t.objectProperty(t.identifier('children'), t.arrayExpression(compiledChildren.vnodes)));
    }

    return t.callExpression(t.identifier('__withScope'), [
      callSiteId,
      t.arrowFunctionExpression(
        [],
        t.callExpression(t.identifier(rawTagName), [t.objectExpression(propProperties)]),
      ),
    ]);
  }

  if (!resolvedPrimitive) {
    warnings.push({
      code: 'UNKNOWN_COMPONENT_DOWNGRADED',
      message: `Component <${rawTagName}> is not in catalog; safely downgraded to Alert.`,
      blockId,
    });
    const nodeIdExpr = buildNodeIdExpr(blockId, rawTagName, null, inheritedKeyExpr, pathSuffix);
    return t.callExpression(t.identifier('__h'), [
      t.stringLiteral('Alert'),
      nodeIdExpr,
      t.objectExpression([
        t.objectProperty(t.identifier('tone'), t.stringLiteral('warning')),
        t.objectProperty(t.identifier('title'), t.stringLiteral('Unsupported component')),
        t.objectProperty(t.identifier('text'), t.stringLiteral(`<${rawTagName}> is not in the allowed component catalog.`)),
      ]),
      t.arrayExpression([]),
    ]);
  }

  const component = resolvedPrimitive;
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
        message: `JSX spread attribute ignored on <${rawTagName}> for strict prop auditing.`,
        blockId,
      });
      continue;
    }
    const attrName = t.isJSXIdentifier(attr.name) ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`;

    if (FORBIDDEN_PROP_KEYS.has(attrName)) {
      throw new Error(`COMPILER_SECURITY_REJECT: forbidden JSX attribute "${attrName}" on <${rawTagName}> (${blockId})`);
    }

    let valueExpr: t.Expression;
    if (!attr.value) {
      valueExpr = t.booleanLiteral(true);
    } else if (t.isStringLiteral(attr.value)) {
      valueExpr = attr.value;
    } else if (t.isJSXExpressionContainer(attr.value)) {
      if (t.isJSXEmptyExpression(attr.value.expression)) continue;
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
          message: `Event ${attrName} is not supported on <${component}> and was ignored.`,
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

  const nextInheritedKey = explicitKeyExpr
    ? inheritedKeyExpr
      ? t.binaryExpression(
          '+',
          t.binaryExpression('+', t.callExpression(t.identifier('__txt'), [inheritedKeyExpr]), t.stringLiteral(':')),
          t.callExpression(t.identifier('__txt'), [explicitKeyExpr]),
        )
      : explicitKeyExpr
    : inheritedKeyExpr;

  const nodeIdExpr = buildNodeIdExpr(blockId, component, explicitKeyExpr, inheritedKeyExpr, pathSuffix);

  const compiledChildren = compileJsxChildren(
    el.children,
    blockId,
    pathSuffix,
    nextInheritedKey,
    localComponents,
    warnings,
    asyncResources,
    component === 'Prose',
  );

  let finalChildVnodes = compiledChildren.vnodes;
  if (
    textPropName &&
    !hasExplicitTextOrLabel &&
    compiledChildren.textExprs.length > 0 &&
    !compiledChildren.hasElementChildren
  ) {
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

  const childrenArg =
    finalChildVnodes.length > 0 && CONTAINER_COMPONENTS.has(component)
      ? t.callExpression(t.identifier('__withContainer'), [
          explicitKeyExpr ?? t.stringLiteral(pathSuffix),
          t.booleanLiteral(explicitKeyExpr !== null),
          t.arrowFunctionExpression([], t.arrayExpression(finalChildVnodes)),
        ])
      : t.arrayExpression(finalChildVnodes);

  return t.callExpression(t.identifier('__h'), [
    t.stringLiteral(component),
    nodeIdExpr,
    t.objectExpression(propProperties),
    childrenArg,
    eventsObjExpr,
  ]);
}

function compileJsxChildren(
  children: t.JSXElement['children'],
  blockId: string,
  parentSuffix: string,
  inheritedKeyExpr: t.Expression | null,
  localComponents: ReadonlySet<string>,
  warnings: CompileWarning[],
  asyncResources: AsyncResourceDescriptor[],
  preserveTextNodes = false,
): { vnodes: t.Expression[]; textExprs: t.Expression[]; hasElementChildren: boolean } {
  const vnodes: t.Expression[] = [];
  const textExprs: t.Expression[] = [];
  let hasElementChildren = false;
  let childIdx = 0;

  const meaningful = children.filter((child) => {
    if (t.isJSXText(child)) return child.value.replace(/\s+/g, ' ').trim().length > 0;
    if (t.isJSXExpressionContainer(child)) return !t.isJSXEmptyExpression(child.expression);
    return true;
  });

  for (let i = 0; i < meaningful.length; i++) {
    const child = meaningful[i];
    if (t.isJSXText(child)) {
      let normalized = child.value.replace(/\s+/g, ' ');
      if (i === 0) normalized = normalized.trimStart();
      if (i === meaningful.length - 1) normalized = normalized.trimEnd();
      if (normalized.length > 0) {
        const lit = t.stringLiteral(normalized);
        textExprs.push(lit);
        if (preserveTextNodes) {
          vnodes.push(lit);
          childIdx += 1;
        }
      }
      continue;
    }
    if (t.isJSXElement(child) || t.isJSXFragment(child)) {
      hasElementChildren = true;
      vnodes.push(
        compileJsxElement(child, blockId, `${parentSuffix}.${childIdx++}`, inheritedKeyExpr, localComponents, warnings, asyncResources),
      );
      continue;
    }
    if (t.isJSXExpressionContainer(child)) {
      if (t.isJSXEmptyExpression(child.expression)) continue;
      const expr = child.expression;
      vnodes.push(expr);
      textExprs.push(expr);
      childIdx += 1;
    }
  }

  return { vnodes, textExprs, hasElementChildren };
}

export function compileSafeExpression(exprSource: string, blockId: string): string {
  const wrapped = `(${exprSource})`;
  const ast = parse(wrapped, {
    sourceType: 'unambiguous',
    plugins: ['jsx'],
  });
  if (ast.program.body.length !== 1 || !t.isExpressionStatement(ast.program.body[0])) {
    throw new Error(`COMPILER_SECURITY_REJECT: interpolation must be a single expression (${blockId})`);
  }
  assertSafeAst(ast, blockId);
  const out = generate(ast.program.body[0].expression, { compact: true });
  return out.code;
}

export function compileJsLogicBlock(
  blockId: string,
  jsSource: string,
  usedStateKeys: Set<string>,
  knownLocalComponents: Set<string>,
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

  const declaredLocalComponents = collectLocalComponents(ast);
  for (const name of declaredLocalComponents) {
    knownLocalComponents.add(name);
  }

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
        const isLazyFn =
          initArg &&
          ((t.isArrowFunctionExpression(initArg) && initArg.params.length === 0) ||
            (t.isFunctionExpression(initArg) && initArg.params.length === 0));
        const initThunk =
          isLazyFn && t.isExpression(initArg)
            ? initArg
            : initArg && t.isExpression(initArg)
              ? t.arrowFunctionExpression([], initArg)
              : t.arrowFunctionExpression([], t.identifier('undefined'));

        path.replaceWith(
          t.callExpression(t.identifier('__useState'), [t.stringLiteral(stateKey), initThunk]),
        );
      }
    },
    JSXElement(path) {
      const compiled = compileJsxElement(
        path.node,
        blockId,
        `j${jsxIdx++}`,
        null,
        knownLocalComponents,
        warnings,
        asyncResources,
      );
      path.replaceWith(compiled);
    },
    JSXFragment(path) {
      const compiled = compileJsxElement(
        path.node,
        blockId,
        `f${jsxIdx++}`,
        null,
        knownLocalComponents,
        warnings,
        asyncResources,
      );
      path.replaceWith(compiled);
    },
  });

  const out = generate(ast, { compact: false, retainLines: false });
  return {
    code: out.code,
    warnings,
    asyncResources,
    declaredStates,
    declaredLocalComponents,
  };
}

export function compileJsxBlock(
  blockId: string,
  jsxSource: string,
  knownLocalComponents: ReadonlySet<string>,
): TransformResult {
  const warnings: CompileWarning[] = [];
  const asyncResources: AsyncResourceDescriptor[] = [];

  const trimmed = jsxSource.trim();
  if (!trimmed) {
    return { code: '', warnings, asyncResources, declaredStates: [], declaredLocalComponents: [] };
  }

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
      const compiled = compileJsxElement(
        path.node,
        blockId,
        `${jsxIdx++}`,
        null,
        knownLocalComponents,
        warnings,
        asyncResources,
      );
      path.replaceWith(compiled);
    },
    JSXFragment(path) {
      const compiled = compileJsxElement(
        path.node,
        blockId,
        `f${jsxIdx++}`,
        null,
        knownLocalComponents,
        warnings,
        asyncResources,
      );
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
    declaredLocalComponents: [],
  };
}
