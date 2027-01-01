/**
 * Non-Executing ESTree + Lexical-Scope-Aware Runtime ABI Conformance Verifier (`P02-R2-04`).
 *
 * Guarantees:
 * - Single authoritative ABI contract loaded & validated against `schemas/runtime-abi.schema.json`.
 * - Zero JavaScript execution (`eval`, `new Function`, `vm` strictly absent).
 * - Resolves runtime bridge (`params[0]`), document scope (`params[1]`), and block scope (`params[2]`)
 *   by actual ESTree wrapper parameter bindings and lexical scope chains—NOT by string searching `"__rt"`,
 *   so compiler symbol hygiene (`__rt$iui0`, `__scope$iui0`, etc.) and inner user variable/parameter
 *   shadowing (`function helper(__rt, batch) { ... }`) are handled with full lexical accuracy.
 * - Rejects unknown ABI interfaces (e.g., `__scope.defineState`, `__rt.defineState`), arity mismatches,
 *   spread arguments on fixed-arity ABI methods, disallowed evaluation contexts, invalid enum literals on
 *   `withReadOnlyBarrier` / `createEventTransaction` / `bindResourceSlot`, dynamic computed property
 *   reflection (`__rt[k]`), unbound method extraction (`const f = __rt.ensureStateSlot`), and raw bridge
 *   object escapes.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as acorn from 'acorn';

import type { EvaluationContext } from '../types/ast.js';
import type { HostBridgeContract, ProgramFragment, ProgramManifest } from '../types/program.js';

export const RUNTIME_ABI_VERSION = 'iui-runtime-abi/1.0' as const;

export type RuntimeAbiOwnerObject =
  | 'runtime_bridge'
  | 'doc_scope'
  | 'block_scope'
  | 'catalog_namespace';

export type RuntimeAbiInterfaceKind = 'method' | 'property' | 'namespace_object';

export type RuntimeAbiAsyncSemantics =
  | 'synchronous'
  | 'synchronous_handle_with_async_host_backfill';

export type RuntimeAbiIsolationBoundary =
  | 'scope_block'
  | 'expression_unit'
  | 'event_transaction'
  | 'resource_slot';

export type RuntimeAbiHostAuthorityScope =
  | 'none'
  | 'readonly_catalog_snapshot'
  | 'readonly_resource_prefetch'
  | 'commerce_draft_intent';

export interface RuntimeAbiParameterSpec {
  readonly name: string;
  readonly type: string;
  readonly description: string;
}

export interface RuntimeAbiInterfaceContract {
  readonly name: string;
  readonly ownerObject: RuntimeAbiOwnerObject;
  readonly abiVersion: typeof RUNTIME_ABI_VERSION;
  readonly kind: RuntimeAbiInterfaceKind;
  readonly targetNamespaceOwner?: 'catalog_namespace';
  readonly arity: { readonly min: number; readonly max: number } | null;
  readonly parameterTypes: readonly RuntimeAbiParameterSpec[];
  readonly returnType: string;
  readonly asyncSemantics: RuntimeAbiAsyncSemantics;
  readonly allowedContexts: readonly EvaluationContext[];
  readonly allowsStateWrite: boolean;
  readonly requiresTransaction: boolean;
  readonly errorHandling: {
    readonly onError: string;
    readonly isolationBoundary: RuntimeAbiIsolationBoundary;
    readonly rollbackState: boolean;
  };
  readonly lifecycle: {
    readonly createdWhen: string;
    readonly retainedAcrossPatches: boolean;
    readonly disposedWhen: string;
  };
  readonly hostAuthorityScope: RuntimeAbiHostAuthorityScope;
}

export interface RuntimeAbiSpec {
  readonly abiVersion: typeof RUNTIME_ABI_VERSION;
  readonly manifestVersion: 'iui-program/1.0';
  readonly protocolIdentifier: 'iui-lang/1.0';
  readonly languageVersion: '1.0.0';
  readonly wrapperSignatures: {
    readonly parameterCount: 3;
    readonly parameters: readonly {
      readonly index: 0 | 1 | 2;
      readonly ownerObject: 'runtime_bridge' | 'doc_scope' | 'block_scope';
      readonly canonicalSymbols: readonly string[];
      readonly description: string;
    }[];
  };
  readonly hostBridgeContract: HostBridgeContract;
  readonly ownerObjects: readonly RuntimeAbiOwnerObject[];
  readonly interfaces: readonly RuntimeAbiInterfaceContract[];
}

export type RuntimeAbiViolationCode =
  | 'ABI_SCHEMA_INVALID'
  | 'ABI_MANIFEST_VERSION_MISMATCH'
  | 'ABI_HOST_AUTHORITY_VIOLATION'
  | 'ABI_ES2022_SYNTAX_ERROR'
  | 'ABI_INVALID_WRAPPER_SIGNATURE'
  | 'ABI_UNKNOWN_INTERFACE'
  | 'ABI_ARITY_MISMATCH'
  | 'ABI_SPREAD_ARGS_FORBIDDEN'
  | 'ABI_DISALLOWED_CONTEXT'
  | 'ABI_INVALID_ARGUMENT_CONTRACT'
  | 'ABI_NON_CALLABLE_INTERFACE'
  | 'ABI_UNBOUND_METHOD_REFERENCE'
  | 'ABI_COMPUTED_MEMBER_FORBIDDEN'
  | 'ABI_READONLY_MUTATION_FORBIDDEN'
  | 'ABI_BRIDGE_OBJECT_ESCAPE';

export interface RuntimeAbiViolation {
  readonly code: RuntimeAbiViolationCode;
  readonly fragmentId: string | null;
  readonly ownerObject?: RuntimeAbiOwnerObject;
  readonly memberName?: string;
  readonly message: string;
}

export interface RuntimeAbiObservedUsage {
  readonly fragmentId: string;
  readonly ownerObject: RuntimeAbiOwnerObject;
  readonly name: string;
  readonly kind: RuntimeAbiInterfaceKind;
  readonly viaBindingName: string;
  readonly argumentCount: number | null;
  readonly hostAuthorityScope: RuntimeAbiHostAuthorityScope;
}

export interface FragmentAbiVerificationResult {
  readonly valid: boolean;
  readonly fragmentId: string;
  readonly wrapperParameterNames: readonly [string, string, string] | null;
  readonly usages: readonly RuntimeAbiObservedUsage[];
  readonly violations: readonly RuntimeAbiViolation[];
}

export interface ManifestAbiVerificationResult {
  readonly valid: boolean;
  readonly abiVersion: string;
  readonly fragmentCount: number;
  readonly totalAbiUsages: number;
  readonly usageCountsByInterface: Readonly<Record<string, number>>;
  readonly fragmentResults: readonly FragmentAbiVerificationResult[];
  readonly violations: readonly RuntimeAbiViolation[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const requireCjs = createRequire(import.meta.url);

export function resolveCompilerSchemasDir(): string {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'schemas'),
    path.resolve(__dirname, '..', '..', '..', 'schemas'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'runtime-abi.json'))) {
      return dir;
    }
  }
  throw new Error(`Cannot locate compiler schemas directory from ${__dirname}`);
}

let cachedAbiSpec: RuntimeAbiSpec | null = null;

export function validateRuntimeAbiSpecSchema(rawSpec: unknown): {
  readonly valid: boolean;
  readonly errors: readonly string[];
} {
  const schemasDir = resolveCompilerSchemasDir();
  const schemaJson = JSON.parse(
    fs.readFileSync(path.join(schemasDir, 'runtime-abi.schema.json'), 'utf8'),
  ) as Record<string, unknown>;
  const Ajv2020 = requireCjs('ajv/dist/2020.js') as new (opts: {
    allErrors: boolean;
    strict: boolean;
  }) => {
    compile: (schema: Record<string, unknown>) => ((data: unknown) => boolean) & {
      errors?: ReadonlyArray<{ instancePath?: string; message?: string }> | null;
    };
  };
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validate = ajv.compile(schemaJson);
  const ok = validate(rawSpec);
  if (ok) {
    return { valid: true, errors: [] };
  }
  const errors = (validate.errors ?? []).map(
    (e) => `${e.instancePath || '/'}: ${e.message ?? 'schema validation error'}`,
  );
  return { valid: false, errors };
}

export function loadFrozenRuntimeAbi(customPath?: string): RuntimeAbiSpec {
  if (!customPath && cachedAbiSpec) {
    return cachedAbiSpec;
  }
  const targetPath = customPath ?? path.join(resolveCompilerSchemasDir(), 'runtime-abi.json');
  const raw = JSON.parse(fs.readFileSync(targetPath, 'utf8')) as unknown;
  const check = validateRuntimeAbiSpecSchema(raw);
  if (!check.valid) {
    throw new Error(`INVALID_RUNTIME_ABI_SPEC: ${check.errors.join('; ')}`);
  }
  const spec = Object.freeze(raw as RuntimeAbiSpec);
  if (!customPath) {
    cachedAbiSpec = spec;
  }
  return spec;
}

type EstreeNode = {
  readonly type: string;
  readonly [key: string]: unknown;
};

type LexicalBinding =
  | {
      readonly role: 'abi_object';
      readonly ownerObject: RuntimeAbiOwnerObject;
      readonly bindingName: string;
    }
  | {
      readonly role: 'abi_method_alias';
      readonly contract: RuntimeAbiInterfaceContract;
      readonly bindingName: string;
    }
  | {
      readonly role: 'user_symbol';
    };

class LexicalScope {
  private readonly bindings = new Map<string, LexicalBinding>();

  constructor(private readonly parent: LexicalScope | null) {}

  set(name: string, binding: LexicalBinding): void {
    this.bindings.set(name, binding);
  }

  resolve(name: string): LexicalBinding | null {
    const local = this.bindings.get(name);
    if (local) return local;
    return this.parent ? this.parent.resolve(name) : null;
  }
}

const ALLOWED_RESOURCE_KINDS = new Set([
  'catalog.sku',
  'catalog.snapshot',
  'media.product_image',
  'merchant.hours',
]);

const ALLOWED_BARRIER_CONTEXTS = new Set(['PURE_DERIVED', 'PURE_RENDER', 'PURE_PROP']);
const ALLOWED_EVENT_DELIVERY_MODES = new Set(['continuous_coalesceable', 'discrete_barrier']);

function collectPatternIdentifiers(pattern: EstreeNode | null | undefined, out: string[]): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name as string);
      break;
    case 'AssignmentPattern':
      collectPatternIdentifiers(pattern.left as EstreeNode, out);
      break;
    case 'RestElement':
      collectPatternIdentifiers(pattern.argument as EstreeNode, out);
      break;
    case 'ArrayPattern': {
      const elements = (pattern.elements as Array<EstreeNode | null>) ?? [];
      for (const el of elements) {
        if (el) collectPatternIdentifiers(el, out);
      }
      break;
    }
    case 'ObjectPattern': {
      const props = (pattern.properties as EstreeNode[]) ?? [];
      for (const prop of props) {
        if (prop.type === 'RestElement') {
          collectPatternIdentifiers(prop.argument as EstreeNode, out);
        } else {
          collectPatternIdentifiers(prop.value as EstreeNode, out);
        }
      }
      break;
    }
    default:
      break;
  }
}

function collectHoistedVarIds(node: EstreeNode | null | undefined, out: string[]): void {
  if (!node) return;
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return;
  }
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const decl of (node.declarations as EstreeNode[]) ?? []) {
      collectPatternIdentifiers(decl.id as EstreeNode, out);
    }
  }
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && 'type' in item) {
          collectHoistedVarIds(item as EstreeNode, out);
        }
      }
    } else if (val && typeof val === 'object' && 'type' in val) {
      collectHoistedVarIds(val as EstreeNode, out);
    }
  }
}

function buildInterfaceMap(
  spec: RuntimeAbiSpec,
): ReadonlyMap<string, RuntimeAbiInterfaceContract> {
  const map = new Map<string, RuntimeAbiInterfaceContract>();
  for (const item of spec.interfaces) {
    map.set(`${item.ownerObject}::${item.name}`, item);
  }
  return map;
}

export function verifyProgramFragmentAbi(
  fragment: ProgramFragment,
  abiSpec: RuntimeAbiSpec = loadFrozenRuntimeAbi(),
): FragmentAbiVerificationResult {
  const violations: RuntimeAbiViolation[] = [];
  const usages: RuntimeAbiObservedUsage[] = [];
  const interfaceMap = buildInterfaceMap(abiSpec);

  let parsed: EstreeNode;
  try {
    parsed = acorn.parse(fragment.code, {
      ecmaVersion: 2022,
      sourceType: 'script',
    }) as unknown as EstreeNode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      fragmentId: fragment.fragmentId,
      wrapperParameterNames: null,
      usages: [],
      violations: [
        {
          code: 'ABI_ES2022_SYNTAX_ERROR',
          fragmentId: fragment.fragmentId,
          message: `Generated fragment failed pure ES2022 parse: ${msg}`,
        },
      ],
    };
  }

  const body = (parsed.body as EstreeNode[]) ?? [];
  const firstStmt = body[0];
  const wrapperExpr =
    body.length === 1 && firstStmt?.type === 'ExpressionStatement'
      ? (firstStmt.expression as EstreeNode)
      : null;
  if (!wrapperExpr || wrapperExpr.type !== 'FunctionExpression') {
    return {
      valid: false,
      fragmentId: fragment.fragmentId,
      wrapperParameterNames: null,
      usages: [],
      violations: [
        {
          code: 'ABI_INVALID_WRAPPER_SIGNATURE',
          fragmentId: fragment.fragmentId,
          message:
            'ProgramFragment must be a single parenthesized ES2022 FunctionExpression wrapper.',
        },
      ],
    };
  }

  const params = (wrapperExpr.params as EstreeNode[]) ?? [];
  if (
    params.length !== 3 ||
    params[0]?.type !== 'Identifier' ||
    params[1]?.type !== 'Identifier' ||
    params[2]?.type !== 'Identifier'
  ) {
    return {
      valid: false,
      fragmentId: fragment.fragmentId,
      wrapperParameterNames: null,
      usages: [],
      violations: [
        {
          code: 'ABI_INVALID_WRAPPER_SIGNATURE',
          fragmentId: fragment.fragmentId,
          message: `Wrapper FunctionExpression must accept exactly 3 Identifier parameters (runtime_bridge, doc_scope, block_scope); found ${params.length}.`,
        },
      ],
    };
  }

  const rtParamName = params[0].name as string;
  const docParamName = params[1].name as string;
  const blockParamName = params[2].name as string;
  const wrapperParamNames: readonly [string, string, string] = [
    rtParamName,
    docParamName,
    blockParamName,
  ];

  const rootScope = new LexicalScope(null);
  if (wrapperExpr.id && (wrapperExpr.id as EstreeNode).type === 'Identifier') {
    rootScope.set((wrapperExpr.id as EstreeNode).name as string, { role: 'user_symbol' });
  }
  rootScope.set(rtParamName, {
    role: 'abi_object',
    ownerObject: 'runtime_bridge',
    bindingName: rtParamName,
  });
  rootScope.set(docParamName, {
    role: 'abi_object',
    ownerObject: 'doc_scope',
    bindingName: docParamName,
  });
  rootScope.set(blockParamName, {
    role: 'abi_object',
    ownerObject: 'block_scope',
    bindingName: blockParamName,
  });

  const validateMethodArguments = (
    contract: RuntimeAbiInterfaceContract,
    args: readonly EstreeNode[],
  ): void => {
    for (const arg of args) {
      if (arg.type === 'SpreadElement') {
        violations.push({
          code: 'ABI_SPREAD_ARGS_FORBIDDEN',
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          memberName: contract.name,
          message: `Spread arguments are forbidden on Runtime ABI call ${contract.ownerObject}.${contract.name}().`,
        });
        return;
      }
    }
    if (
      contract.arity &&
      (args.length < contract.arity.min || args.length > contract.arity.max)
    ) {
      violations.push({
        code: 'ABI_ARITY_MISMATCH',
        fragmentId: fragment.fragmentId,
        ownerObject: contract.ownerObject,
        memberName: contract.name,
        message: `ABI arity mismatch on ${contract.ownerObject}.${contract.name}(): expected ${contract.arity.min}..${contract.arity.max} arg(s), got ${args.length}.`,
      });
      return;
    }
    if (!contract.allowedContexts.includes(fragment.executionContext)) {
      violations.push({
        code: 'ABI_DISALLOWED_CONTEXT',
        fragmentId: fragment.fragmentId,
        ownerObject: contract.ownerObject,
        memberName: contract.name,
        message: `ABI interface ${contract.ownerObject}.${contract.name} is not permitted in fragment executionContext "${fragment.executionContext}".`,
      });
    }

    // Specific contractual argument structure checks
    if (contract.ownerObject === 'runtime_bridge' && contract.name === 'ensureStateSlot') {
      const [idArg, thunkArg, optArg] = args;
      const hasInitOnceTrue =
        optArg?.type === 'ObjectExpression' &&
        ((optArg.properties as EstreeNode[]) ?? []).some(
          (p) =>
            p.type === 'Property' &&
            !p.computed &&
            (p.key as EstreeNode)?.type === 'Identifier' &&
            (p.key as EstreeNode).name === 'initOnce' &&
            (p.value as EstreeNode)?.type === 'Literal' &&
            (p.value as EstreeNode).value === true,
        );
      if (
        idArg?.type !== 'Literal' ||
        typeof idArg.value !== 'string' ||
        (thunkArg?.type !== 'ArrowFunctionExpression' && thunkArg?.type !== 'FunctionExpression') ||
        !hasInitOnceTrue
      ) {
        violations.push({
          code: 'ABI_INVALID_ARGUMENT_CONTRACT',
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          memberName: contract.name,
          message:
            'ensureStateSlot requires (stringLiteralId, initFunctionThunk, { initOnce: true }).',
        });
      }
    } else if (
      contract.ownerObject === 'runtime_bridge' &&
      contract.name === 'withReadOnlyBarrier'
    ) {
      const [ctxArg, thunkArg] = args;
      if (
        ctxArg?.type !== 'Literal' ||
        typeof ctxArg.value !== 'string' ||
        !ALLOWED_BARRIER_CONTEXTS.has(ctxArg.value) ||
        (thunkArg?.type !== 'ArrowFunctionExpression' && thunkArg?.type !== 'FunctionExpression')
      ) {
        violations.push({
          code: 'ABI_INVALID_ARGUMENT_CONTRACT',
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          memberName: contract.name,
          message:
            'withReadOnlyBarrier requires ("PURE_DERIVED" | "PURE_RENDER" | "PURE_PROP", thunkFn).',
        });
      }
    } else if (
      contract.ownerObject === 'runtime_bridge' &&
      contract.name === 'createEventTransaction'
    ) {
      const [modeArg] = args;
      if (
        modeArg?.type !== 'Literal' ||
        typeof modeArg.value !== 'string' ||
        !ALLOWED_EVENT_DELIVERY_MODES.has(modeArg.value)
      ) {
        violations.push({
          code: 'ABI_INVALID_ARGUMENT_CONTRACT',
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          memberName: contract.name,
          message:
            'createEventTransaction requires ("continuous_coalesceable" | "discrete_barrier", handlerFn).',
        });
      }
    } else if (contract.ownerObject === 'runtime_bridge' && contract.name === 'bindResourceSlot') {
      const [idArg, kindArg, paramsArg] = args;
      if (
        idArg?.type !== 'Literal' ||
        typeof idArg.value !== 'string' ||
        kindArg?.type !== 'Literal' ||
        typeof kindArg.value !== 'string' ||
        !ALLOWED_RESOURCE_KINDS.has(kindArg.value) ||
        paramsArg?.type !== 'ObjectExpression'
      ) {
        violations.push({
          code: 'ABI_INVALID_ARGUMENT_CONTRACT',
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          memberName: contract.name,
          message:
            'bindResourceSlot requires (stringResourceId, allowlistedResourceKind, objectLiteralParams).',
        });
      }
    }
  };

  const walkPatternDefaults = (pattern: EstreeNode | null | undefined, scope: LexicalScope): void => {
    if (!pattern) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        walkPatternDefaults(pattern.left as EstreeNode, scope);
        walkExpression(pattern.right as EstreeNode, scope);
        break;
      case 'ArrayPattern':
        for (const el of (pattern.elements as Array<EstreeNode | null>) ?? []) {
          if (el) walkPatternDefaults(el, scope);
        }
        break;
      case 'ObjectPattern':
        for (const prop of (pattern.properties as EstreeNode[]) ?? []) {
          if (prop.type === 'RestElement') {
            walkPatternDefaults(prop.argument as EstreeNode, scope);
          } else {
            if (prop.computed) {
              walkExpression(prop.key as EstreeNode, scope);
            }
            walkPatternDefaults(prop.value as EstreeNode, scope);
          }
        }
        break;
      case 'RestElement':
        walkPatternDefaults(pattern.argument as EstreeNode, scope);
        break;
      default:
        break;
    }
  };

  const walkFunction = (fnNode: EstreeNode, parentScope: LexicalScope): void => {
    const fnScope = new LexicalScope(parentScope);
    if (fnNode.id && (fnNode.id as EstreeNode).type === 'Identifier') {
      fnScope.set((fnNode.id as EstreeNode).name as string, { role: 'user_symbol' });
    }
    const paramIds: string[] = [];
    for (const p of (fnNode.params as EstreeNode[]) ?? []) {
      collectPatternIdentifiers(p, paramIds);
    }
    for (const name of paramIds) {
      fnScope.set(name, { role: 'user_symbol' });
    }
    const fnBody = fnNode.body as EstreeNode;
    if (fnBody.type === 'BlockStatement') {
      const hoistedVars: string[] = [];
      for (const stmt of (fnBody.body as EstreeNode[]) ?? []) {
        collectHoistedVarIds(stmt, hoistedVars);
      }
      for (const v of hoistedVars) {
        fnScope.set(v, { role: 'user_symbol' });
      }
    }
    for (const p of (fnNode.params as EstreeNode[]) ?? []) {
      walkPatternDefaults(p, fnScope);
    }
    if (fnBody.type === 'BlockStatement') {
      walkBlockStatements((fnBody.body as EstreeNode[]) ?? [], fnScope);
    } else {
      walkExpression(fnBody, fnScope);
    }
  };

  const resolveAbiObjectExpr = (
    expr: EstreeNode | null | undefined,
    scope: LexicalScope,
  ): { readonly ownerObject: RuntimeAbiOwnerObject; readonly bindingName: string } | null => {
    if (!expr || expr.type !== 'Identifier') return null;
    const resolved = scope.resolve(expr.name as string);
    if (resolved && resolved.role === 'abi_object') {
      return { ownerObject: resolved.ownerObject, bindingName: resolved.bindingName };
    }
    return null;
  };

  const prebindBlockDeclarations = (stmts: readonly EstreeNode[], blockScope: LexicalScope): void => {
    for (const stmt of stmts) {
      if (stmt.type === 'FunctionDeclaration' && stmt.id) {
        blockScope.set((stmt.id as EstreeNode).name as string, { role: 'user_symbol' });
      } else if (
        stmt.type === 'VariableDeclaration' &&
        (stmt.kind === 'const' || stmt.kind === 'let')
      ) {
        for (const decl of (stmt.declarations as EstreeNode[]) ?? []) {
          const id = decl.id as EstreeNode;
          const init = decl.init as EstreeNode | null;
          const abiObj = resolveAbiObjectExpr(init, blockScope);
          if (abiObj && id.type === 'ObjectPattern') {
            for (const prop of (id.properties as EstreeNode[]) ?? []) {
              if (
                prop.type === 'Property' &&
                !prop.computed &&
                (prop.key as EstreeNode).type === 'Identifier' &&
                (prop.value as EstreeNode).type === 'Identifier'
              ) {
                const origName = (prop.key as EstreeNode).name as string;
                const localName = (prop.value as EstreeNode).name as string;
                const contract = interfaceMap.get(`${abiObj.ownerObject}::${origName}`);
                if (contract) {
                  if (contract.kind === 'method') {
                    blockScope.set(localName, {
                      role: 'abi_method_alias',
                      contract,
                      bindingName: localName,
                    });
                  } else if (
                    contract.kind === 'namespace_object' &&
                    contract.targetNamespaceOwner
                  ) {
                    blockScope.set(localName, {
                      role: 'abi_object',
                      ownerObject: contract.targetNamespaceOwner,
                      bindingName: localName,
                    });
                  } else {
                    blockScope.set(localName, { role: 'user_symbol' });
                  }
                } else {
                  blockScope.set(localName, { role: 'user_symbol' });
                }
              }
            }
          } else {
            const ids: string[] = [];
            collectPatternIdentifiers(id, ids);
            for (const name of ids) {
              blockScope.set(name, { role: 'user_symbol' });
            }
          }
        }
      }
    }
  };

  const walkBlockStatements = (stmts: readonly EstreeNode[], blockScope: LexicalScope): void => {
    prebindBlockDeclarations(stmts, blockScope);
    for (const stmt of stmts) {
      walkStatement(stmt, blockScope);
    }
  };

  const checkMutationTarget = (target: EstreeNode, scope: LexicalScope): void => {
    if (target.type === 'Identifier') {
      const b = scope.resolve(target.name as string);
      if (b && (b.role === 'abi_object' || b.role === 'abi_method_alias')) {
        violations.push({
          code: 'ABI_READONLY_MUTATION_FORBIDDEN',
          fragmentId: fragment.fragmentId,
          message: `Mutating Runtime ABI binding "${target.name as string}" is forbidden.`,
        });
      }
      return;
    }
    if (target.type === 'MemberExpression') {
      const objAbi = resolveAbiObjectExpr(target.object as EstreeNode, scope);
      if (objAbi) {
        violations.push({
          code: 'ABI_READONLY_MUTATION_FORBIDDEN',
          fragmentId: fragment.fragmentId,
          ownerObject: objAbi.ownerObject,
          message: `Mutating properties on Runtime ABI object "${objAbi.ownerObject}" is forbidden.`,
        });
        return;
      }
      const nestedObj = target.object as EstreeNode;
      if (nestedObj.type === 'MemberExpression') {
        const parentAbi = resolveAbiObjectExpr(nestedObj.object as EstreeNode, scope);
        if (parentAbi) {
          violations.push({
            code: 'ABI_READONLY_MUTATION_FORBIDDEN',
            fragmentId: fragment.fragmentId,
            ownerObject: parentAbi.ownerObject,
            message: `Mutating nested Runtime ABI dictionary on "${parentAbi.ownerObject}" is forbidden.`,
          });
        }
      }
    }
  };

  const walkMemberAccess = (
    memberNode: EstreeNode,
    scope: LexicalScope,
    asCalleeArgs: readonly EstreeNode[] | null,
  ): void => {
    const obj = memberNode.object as EstreeNode;
    const prop = memberNode.property as EstreeNode;
    const computed = Boolean(memberNode.computed);
    const abiObj = resolveAbiObjectExpr(obj, scope);

    if (abiObj) {
      if (computed || prop.type !== 'Identifier') {
        violations.push({
          code: 'ABI_COMPUTED_MEMBER_FORBIDDEN',
          fragmentId: fragment.fragmentId,
          ownerObject: abiObj.ownerObject,
          message: `Dynamic/computed property access on Runtime ABI object "${abiObj.ownerObject}" is forbidden.`,
        });
        if (computed) walkExpression(prop, scope);
        return;
      }
      const memberName = prop.name as string;
      const contract = interfaceMap.get(`${abiObj.ownerObject}::${memberName}`);
      if (!contract) {
        violations.push({
          code: 'ABI_UNKNOWN_INTERFACE',
          fragmentId: fragment.fragmentId,
          ownerObject: abiObj.ownerObject,
          memberName,
          message: `Unknown Runtime ABI interface "${abiObj.ownerObject}.${memberName}" (not declared in ${abiSpec.abiVersion}).`,
        });
        return;
      }

      if (contract.kind === 'method') {
        if (asCalleeArgs === null) {
          violations.push({
            code: 'ABI_UNBOUND_METHOD_REFERENCE',
            fragmentId: fragment.fragmentId,
            ownerObject: contract.ownerObject,
            memberName,
            message: `Runtime ABI method "${contract.ownerObject}.${memberName}" must be invoked directly and cannot be extracted as an unbound function value.`,
          });
          return;
        }
        usages.push({
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          name: contract.name,
          kind: contract.kind,
          viaBindingName: `${abiObj.bindingName}.${memberName}`,
          argumentCount: asCalleeArgs.length,
          hostAuthorityScope: contract.hostAuthorityScope,
        });
        validateMethodArguments(contract, asCalleeArgs);
      } else {
        if (asCalleeArgs !== null) {
          violations.push({
            code: 'ABI_NON_CALLABLE_INTERFACE',
            fragmentId: fragment.fragmentId,
            ownerObject: contract.ownerObject,
            memberName,
            message: `Runtime ABI ${contract.kind} "${contract.ownerObject}.${memberName}" is not callable.`,
          });
          return;
        }
        if (!contract.allowedContexts.includes(fragment.executionContext)) {
          violations.push({
            code: 'ABI_DISALLOWED_CONTEXT',
            fragmentId: fragment.fragmentId,
            ownerObject: contract.ownerObject,
            memberName,
            message: `ABI interface ${contract.ownerObject}.${memberName} is not permitted in "${fragment.executionContext}".`,
          });
        }
        usages.push({
          fragmentId: fragment.fragmentId,
          ownerObject: contract.ownerObject,
          name: contract.name,
          kind: contract.kind,
          viaBindingName: `${abiObj.bindingName}.${memberName}`,
          argumentCount: null,
          hostAuthorityScope: contract.hostAuthorityScope,
        });
      }
      return;
    }

    walkExpression(obj, scope);
    if (computed) {
      walkExpression(prop, scope);
    }
  };

  function walkExpression(expr: EstreeNode | null | undefined, scope: LexicalScope): void {
    if (!expr) return;
    switch (expr.type) {
      case 'Identifier': {
        const b = scope.resolve(expr.name as string);
        if (b && b.role === 'abi_object') {
          violations.push({
            code: 'ABI_BRIDGE_OBJECT_ESCAPE',
            fragmentId: fragment.fragmentId,
            ownerObject: b.ownerObject,
            message: `Raw Runtime ABI object "${expr.name as string}" (${b.ownerObject}) must not escape as a bare expression value.`,
          });
        } else if (b && b.role === 'abi_method_alias') {
          violations.push({
            code: 'ABI_UNBOUND_METHOD_REFERENCE',
            fragmentId: fragment.fragmentId,
            ownerObject: b.contract.ownerObject,
            memberName: b.contract.name,
            message: `Destructured Runtime ABI method "${expr.name as string}" must be called directly and cannot escape as a function value.`,
          });
        }
        break;
      }
      case 'Literal':
      case 'ThisExpression':
      case 'Super':
        break;
      case 'MemberExpression':
        walkMemberAccess(expr, scope, null);
        break;
      case 'ChainExpression':
        walkExpression(expr.expression as EstreeNode, scope);
        break;
      case 'CallExpression':
      case 'NewExpression': {
        const callee = expr.callee as EstreeNode;
        const args = (expr.arguments as EstreeNode[]) ?? [];
        if (expr.type === 'CallExpression' && callee.type === 'MemberExpression') {
          walkMemberAccess(callee, scope, args);
        } else if (expr.type === 'CallExpression' && callee.type === 'Identifier') {
          const b = scope.resolve(callee.name as string);
          if (b && b.role === 'abi_method_alias') {
            usages.push({
              fragmentId: fragment.fragmentId,
              ownerObject: b.contract.ownerObject,
              name: b.contract.name,
              kind: b.contract.kind,
              viaBindingName: b.bindingName,
              argumentCount: args.length,
              hostAuthorityScope: b.contract.hostAuthorityScope,
            });
            validateMethodArguments(b.contract, args);
          } else if (b && b.role === 'abi_object') {
            violations.push({
              code: 'ABI_NON_CALLABLE_INTERFACE',
              fragmentId: fragment.fragmentId,
              ownerObject: b.ownerObject,
              message: `Runtime ABI object "${callee.name as string}" (${b.ownerObject}) is not directly callable.`,
            });
          } else {
            walkExpression(callee, scope);
          }
        } else {
          walkExpression(callee, scope);
        }
        for (const arg of args) {
          walkExpression(arg.type === 'SpreadElement' ? (arg.argument as EstreeNode) : arg, scope);
        }
        break;
      }
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
        walkFunction(expr, scope);
        break;
      case 'ArrayExpression':
        for (const el of (expr.elements as Array<EstreeNode | null>) ?? []) {
          if (!el) continue;
          walkExpression(el.type === 'SpreadElement' ? (el.argument as EstreeNode) : el, scope);
        }
        break;
      case 'ObjectExpression':
        for (const prop of (expr.properties as EstreeNode[]) ?? []) {
          if (prop.type === 'SpreadElement') {
            walkExpression(prop.argument as EstreeNode, scope);
          } else {
            if (prop.computed) {
              walkExpression(prop.key as EstreeNode, scope);
            }
            walkExpression(prop.value as EstreeNode, scope);
          }
        }
        break;
      case 'TemplateLiteral':
        for (const sub of (expr.expressions as EstreeNode[]) ?? []) {
          walkExpression(sub, scope);
        }
        break;
      case 'TaggedTemplateExpression':
        walkExpression(expr.tag as EstreeNode, scope);
        walkExpression(expr.quasi as EstreeNode, scope);
        break;
      case 'UnaryExpression':
        if (expr.operator === 'delete') {
          checkMutationTarget(expr.argument as EstreeNode, scope);
        }
        walkExpression(expr.argument as EstreeNode, scope);
        break;
      case 'UpdateExpression':
        checkMutationTarget(expr.argument as EstreeNode, scope);
        walkExpression(expr.argument as EstreeNode, scope);
        break;
      case 'BinaryExpression':
      case 'LogicalExpression':
        walkExpression(expr.left as EstreeNode, scope);
        walkExpression(expr.right as EstreeNode, scope);
        break;
      case 'AssignmentExpression':
        checkMutationTarget(expr.left as EstreeNode, scope);
        if ((expr.left as EstreeNode).type === 'MemberExpression') {
          walkExpression(expr.left as EstreeNode, scope);
        } else {
          walkPatternDefaults(expr.left as EstreeNode, scope);
        }
        walkExpression(expr.right as EstreeNode, scope);
        break;
      case 'ConditionalExpression':
        walkExpression(expr.test as EstreeNode, scope);
        walkExpression(expr.consequent as EstreeNode, scope);
        walkExpression(expr.alternate as EstreeNode, scope);
        break;
      case 'SequenceExpression':
        for (const sub of (expr.expressions as EstreeNode[]) ?? []) {
          walkExpression(sub, scope);
        }
        break;
      default:
        break;
    }
  }

  function walkStatement(stmt: EstreeNode | null | undefined, scope: LexicalScope): void {
    if (!stmt) return;
    switch (stmt.type) {
      case 'EmptyStatement':
      case 'DebuggerStatement':
      case 'BreakStatement':
      case 'ContinueStatement':
        break;
      case 'BlockStatement': {
        const childScope = new LexicalScope(scope);
        walkBlockStatements((stmt.body as EstreeNode[]) ?? [], childScope);
        break;
      }
      case 'ExpressionStatement':
        walkExpression(stmt.expression as EstreeNode, scope);
        break;
      case 'VariableDeclaration':
        for (const decl of (stmt.declarations as EstreeNode[]) ?? []) {
          const id = decl.id as EstreeNode;
          const init = decl.init as EstreeNode | null;
          const abiObj = resolveAbiObjectExpr(init, scope);
          if (abiObj) {
            if (id.type !== 'ObjectPattern') {
              violations.push({
                code: 'ABI_BRIDGE_OBJECT_ESCAPE',
                fragmentId: fragment.fragmentId,
                ownerObject: abiObj.ownerObject,
                message: `Runtime ABI object "${abiObj.bindingName}" (${abiObj.ownerObject}) cannot be aliased to a plain variable.`,
              });
            } else {
              for (const prop of (id.properties as EstreeNode[]) ?? []) {
                if (prop.type === 'RestElement') {
                  violations.push({
                    code: 'ABI_BRIDGE_OBJECT_ESCAPE',
                    fragmentId: fragment.fragmentId,
                    ownerObject: abiObj.ownerObject,
                    message: `Object rest destructuring on Runtime ABI object "${abiObj.ownerObject}" is forbidden.`,
                  });
                } else if (prop.computed || (prop.key as EstreeNode).type !== 'Identifier') {
                  violations.push({
                    code: 'ABI_COMPUTED_MEMBER_FORBIDDEN',
                    fragmentId: fragment.fragmentId,
                    ownerObject: abiObj.ownerObject,
                    message: `Computed destructuring on Runtime ABI object "${abiObj.ownerObject}" is forbidden.`,
                  });
                } else {
                  const origName = (prop.key as EstreeNode).name as string;
                  const contract = interfaceMap.get(`${abiObj.ownerObject}::${origName}`);
                  if (!contract) {
                    violations.push({
                      code: 'ABI_UNKNOWN_INTERFACE',
                      fragmentId: fragment.fragmentId,
                      ownerObject: abiObj.ownerObject,
                      memberName: origName,
                      message: `Unknown destructured Runtime ABI member "${abiObj.ownerObject}.${origName}".`,
                    });
                  } else if ((prop.value as EstreeNode).type !== 'Identifier') {
                    violations.push({
                      code: 'ABI_BRIDGE_OBJECT_ESCAPE',
                      fragmentId: fragment.fragmentId,
                      ownerObject: abiObj.ownerObject,
                      memberName: origName,
                      message: `Nested destructuring of Runtime ABI member "${abiObj.ownerObject}.${origName}" is forbidden.`,
                    });
                  } else {
                    usages.push({
                      fragmentId: fragment.fragmentId,
                      ownerObject: contract.ownerObject,
                      name: contract.name,
                      kind: contract.kind,
                      viaBindingName: `${abiObj.bindingName}.${origName}`,
                      argumentCount: null,
                      hostAuthorityScope: contract.hostAuthorityScope,
                    });
                  }
                }
              }
            }
          } else {
            walkPatternDefaults(id, scope);
            if (init) walkExpression(init, scope);
          }
        }
        break;
      case 'FunctionDeclaration':
        walkFunction(stmt, scope);
        break;
      case 'ReturnStatement':
      case 'ThrowStatement':
        walkExpression(stmt.argument as EstreeNode | null, scope);
        break;
      case 'IfStatement':
        walkExpression(stmt.test as EstreeNode, scope);
        walkStatement(stmt.consequent as EstreeNode, scope);
        if (stmt.alternate) walkStatement(stmt.alternate as EstreeNode, scope);
        break;
      case 'SwitchStatement': {
        walkExpression(stmt.discriminant as EstreeNode, scope);
        const switchScope = new LexicalScope(scope);
        for (const sc of (stmt.cases as EstreeNode[]) ?? []) {
          prebindBlockDeclarations((sc.consequent as EstreeNode[]) ?? [], switchScope);
        }
        for (const sc of (stmt.cases as EstreeNode[]) ?? []) {
          if (sc.test) walkExpression(sc.test as EstreeNode, switchScope);
          for (const cons of (sc.consequent as EstreeNode[]) ?? []) {
            walkStatement(cons, switchScope);
          }
        }
        break;
      }
      case 'WhileStatement':
      case 'DoWhileStatement':
        walkExpression(stmt.test as EstreeNode, scope);
        walkStatement(stmt.body as EstreeNode, scope);
        break;
      case 'ForStatement': {
        const forScope = new LexicalScope(scope);
        const init = stmt.init as EstreeNode | null;
        if (init && init.type === 'VariableDeclaration') {
          prebindBlockDeclarations([init], forScope);
          walkStatement(init, forScope);
        } else if (init) {
          walkExpression(init, forScope);
        }
        if (stmt.test) walkExpression(stmt.test as EstreeNode, forScope);
        if (stmt.update) walkExpression(stmt.update as EstreeNode, forScope);
        walkStatement(stmt.body as EstreeNode, forScope);
        break;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const forScope = new LexicalScope(scope);
        const left = stmt.left as EstreeNode;
        if (left.type === 'VariableDeclaration') {
          prebindBlockDeclarations([left], forScope);
          walkStatement(left, forScope);
        } else {
          checkMutationTarget(left, forScope);
          walkPatternDefaults(left, forScope);
        }
        walkExpression(stmt.right as EstreeNode, forScope);
        walkStatement(stmt.body as EstreeNode, forScope);
        break;
      }
      case 'TryStatement':
        walkStatement(stmt.block as EstreeNode, scope);
        if (stmt.handler) {
          const handler = stmt.handler as EstreeNode;
          const catchScope = new LexicalScope(scope);
          if (handler.param) {
            const ids: string[] = [];
            collectPatternIdentifiers(handler.param as EstreeNode, ids);
            for (const name of ids) {
              catchScope.set(name, { role: 'user_symbol' });
            }
            walkPatternDefaults(handler.param as EstreeNode, catchScope);
          }
          const catchBody = handler.body as EstreeNode;
          walkBlockStatements((catchBody.body as EstreeNode[]) ?? [], catchScope);
        }
        if (stmt.finalizer) walkStatement(stmt.finalizer as EstreeNode, scope);
        break;
      case 'LabeledStatement':
        walkStatement(stmt.body as EstreeNode, scope);
        break;
      default:
        break;
    }
  }

  const wrapperBody = wrapperExpr.body as EstreeNode;
  const hoistedTopVars: string[] = [];
  for (const stmt of (wrapperBody.body as EstreeNode[]) ?? []) {
    collectHoistedVarIds(stmt, hoistedTopVars);
  }
  for (const v of hoistedTopVars) {
    if (!rootScope.resolve(v)) {
      rootScope.set(v, { role: 'user_symbol' });
    }
  }
  walkBlockStatements((wrapperBody.body as EstreeNode[]) ?? [], rootScope);

  return {
    valid: violations.length === 0,
    fragmentId: fragment.fragmentId,
    wrapperParameterNames: wrapperParamNames,
    usages,
    violations,
  };
}

export function verifyProgramManifestAbi(
  manifest: ProgramManifest,
  abiSpec: RuntimeAbiSpec = loadFrozenRuntimeAbi(),
): ManifestAbiVerificationResult {
  const violations: RuntimeAbiViolation[] = [];
  if (
    manifest.manifestVersion !== abiSpec.manifestVersion ||
    manifest.protocolIdentifier !== abiSpec.protocolIdentifier ||
    manifest.languageVersion !== abiSpec.languageVersion
  ) {
    violations.push({
      code: 'ABI_MANIFEST_VERSION_MISMATCH',
      fragmentId: null,
      message: `Manifest version tuple (${manifest.manifestVersion}, ${manifest.protocolIdentifier}, ${manifest.languageVersion}) does not match ABI spec (${abiSpec.manifestVersion}, ${abiSpec.protocolIdentifier}, ${abiSpec.languageVersion}).`,
    });
  }

  const hb = manifest.hostBridgeContract;
  const expectedCaps = abiSpec.hostBridgeContract.allowedCapabilities;
  const capsMatch =
    Array.isArray(hb?.allowedCapabilities) &&
    hb.allowedCapabilities.length === expectedCaps.length &&
    hb.allowedCapabilities.every((c, idx) => c === expectedCaps[idx]);
  if (
    !hb ||
    !capsMatch ||
    hb.directNetworkEgressAllowed !== false ||
    hb.domAccessAllowed !== false ||
    hb.directTransactionWriteAllowed !== false
  ) {
    violations.push({
      code: 'ABI_HOST_AUTHORITY_VIOLATION',
      fragmentId: null,
      message:
        'ProgramManifest.hostBridgeContract violates frozen HostBridgeContract authority boundaries.',
    });
  }

  const usageCounts: Record<string, number> = {};
  const fragmentResults: FragmentAbiVerificationResult[] = [];
  let totalAbiUsages = 0;

  for (const fragment of manifest.fragments) {
    const res = verifyProgramFragmentAbi(fragment, abiSpec);
    fragmentResults.push(res);
    for (const u of res.usages) {
      const key = `${u.ownerObject}.${u.name}`;
      usageCounts[key] = (usageCounts[key] ?? 0) + 1;
      totalAbiUsages += 1;
    }
    for (const v of res.violations) {
      violations.push(v);
    }
  }

  return {
    valid: violations.length === 0,
    abiVersion: abiSpec.abiVersion,
    fragmentCount: manifest.fragments.length,
    totalAbiUsages,
    usageCountsByInterface: usageCounts,
    fragmentResults,
    violations,
  };
}
