/**
 * Shared Environment Metadata, Schema Validators & Semantic Normalization Utilities
 * for Phase 02 Independent Verification Suites.
 */

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BlockPatchConsumer,
  createCompilerSession,
  loadFrozenComponentRegistry,
  loadFrozenRuntimeAbi,
  verifyProgramManifestAbi,
  verifyPureEs2022Syntax,
} from '../../../../packages/intelligent-ui-compiler/dist/src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PHASE02_SCRIPTS_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT_DIR = path.resolve(PHASE02_SCRIPTS_DIR, '..', '..', '..');
export const COMPILER_PKG_DIR = path.join(REPO_ROOT_DIR, 'packages', 'intelligent-ui-compiler');
export const PHASE01_DOCS_DIR = path.join(
  REPO_ROOT_DIR,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-01',
);
export const PHASE02_DOCS_DIR = path.join(
  REPO_ROOT_DIR,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-02',
);
export const PHASE02_RESULTS_DIR = path.join(PHASE02_SCRIPTS_DIR, 'results');

export const APPROVED_PHASE01_BASE_SHA = 'fe95887eeef174129641e46cd8d4a50bcbd5853c';

const requireFromCompilerPkg = createRequire(
  path.join(COMPILER_PKG_DIR, 'package.json'),
);
const Ajv2020 = requireFromCompilerPkg('ajv/dist/2020.js');
const addFormats = requireFromCompilerPkg('ajv-formats');

let cachedValidators = null;

export function getPhase02Validators() {
  if (cachedValidators) return cachedValidators;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);

  const diagSchema = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'spec', 'diagnostic.schema.json'), 'utf8'),
  );
  const astSchema = JSON.parse(
    fs.readFileSync(path.join(PHASE01_DOCS_DIR, 'spec', 'ast.schema.json'), 'utf8'),
  );
  const envelopeSchema = JSON.parse(
    fs.readFileSync(
      path.join(COMPILER_PKG_DIR, 'schemas', 'block-patch-envelope.schema.json'),
      'utf8',
    ),
  );
  const manifestSchema = JSON.parse(
    fs.readFileSync(
      path.join(COMPILER_PKG_DIR, 'schemas', 'program-manifest.schema.json'),
      'utf8',
    ),
  );

  ajv.addSchema(diagSchema);
  cachedValidators = {
    validateAst: ajv.compile(astSchema),
    validateEnvelope: ajv.compile(envelopeSchema),
    validateManifest: ajv.compile(manifestSchema),
  };
  return cachedValidators;
}

export function computeCompilerSourceDigest() {
  const hash = crypto.createHash('sha256');
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && (ent.name.endsWith('.ts') || ent.name.endsWith('.json'))) {
        const rel = path.relative(COMPILER_PKG_DIR, full).replace(/\\/g, '/');
        hash.update(`${rel}\0`);
        hash.update(fs.readFileSync(full));
        hash.update('\0');
      }
    }
  };
  walk(path.join(COMPILER_PKG_DIR, 'src'));
  walk(path.join(COMPILER_PKG_DIR, 'schemas'));
  return hash.digest('hex');
}

export function collectEnvironmentMeta(command) {
  const cpus = os.cpus();
  let gitHead = 'unknown';
  let pythonVersion = 'unknown';
  try {
    gitHead = execSync('git rev-parse HEAD', { cwd: REPO_ROOT_DIR, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
  } catch {
    // ignore
  }
  try {
    pythonVersion = execSync('python --version', { cwd: REPO_ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString('utf8')
      .trim();
  } catch {
    // ignore
  }
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(COMPILER_PKG_DIR, 'package.json'), 'utf8'),
  );
  return {
    generatedAt: new Date().toISOString(),
    command,
    gitHeadSha: gitHead,
    phase01ApprovedBaseSha: APPROVED_PHASE01_BASE_SHA,
    compilerSourceSha256: computeCompilerSourceDigest(),
    environment: {
      cpuModel: cpus[0]?.model?.trim() ?? 'unknown',
      cpuLogicalCores: cpus.length,
      osPlatform: os.platform(),
      osRelease: os.release(),
      osArch: os.arch(),
      totalMemoryBytes: os.totalmem(),
      nodeVersion: process.version,
      pythonVersion,
      dependencies: pkgJson.dependencies,
      devDependencies: pkgJson.devDependencies,
    },
  };
}

const utf8Enc = new TextEncoder();

export function toUint8Chunks(input) {
  if (typeof input === 'string') {
    return [utf8Enc.encode(input)];
  }
  if (input instanceof Uint8Array) {
    return [input];
  }
  if (Array.isArray(input)) {
    return input.map((c) => (typeof c === 'string' ? utf8Enc.encode(c) : c));
  }
  throw new TypeError(`Unsupported chunk input: ${typeof input}`);
}

/**
 * Compiles `chunks` incrementally via Phase 02 `CompilerSession`, replays every emitted
 * `BlockPatchEnvelope` into an independent `BlockPatchConsumer`, and optionally validates
 * JSON Schemas & ES2022 fragment syntax.
 */
export function compileIncrementalWithReplay(chunksInput, options = {}) {
  const registry = options.registry ?? loadFrozenComponentRegistry();
  const streamTermination = options.streamTermination ?? 'EOF_NORMAL';
  const sessionId = options.sessionId ?? 'sess_verify';
  const messageId = options.messageId ?? 'msg_verify';
  const validateSchemas = options.validateSchemas ?? true;
  const validators = validateSchemas ? getPhase02Validators() : null;

  const session = createCompilerSession(
    {
      sessionId,
      messageId,
      conversationId: options.conversationId ?? `conv_${messageId}`,
      tenantId: options.tenantId ?? null,
      resourceLimits: options.resourceLimits,
      minCoalesceBytes: options.minCoalesceBytes ?? 0,
    },
    registry,
  );

  const consumer = new BlockPatchConsumer({
    expectedSessionId: sessionId,
    expectedMessageId: messageId,
  });

  const chunks = toUint8Chunks(chunksInput);
  const envelopes = [];
  const schemaErrors = [];
  const highFreqSampling = chunks.length > 2000;

  for (let idx = 0; idx < chunks.length; idx += 1) {
    const chunk = chunks[idx];
    const delta = session.pushBytes(chunk);
    if (delta.envelope) {
      const received = JSON.parse(JSON.stringify(delta.envelope));
      const shouldCheckSchema =
        validators &&
        (!highFreqSampling || idx < 64 || idx % 512 === 0 || idx >= chunks.length - 16);
      if (shouldCheckSchema && !validators.validateEnvelope(received)) {
        schemaErrors.push(
          `Envelope seq=${received.sequence} failed schema: ${JSON.stringify(validators.validateEnvelope.errors)}`,
        );
      }
      envelopes.push(received);
      consumer.applyEnvelope(received);
    }
  }

  if (streamTermination !== 'STREAMING') {
    const fin = session.finish(streamTermination);
    if (fin.envelope) {
      const received = JSON.parse(JSON.stringify(fin.envelope));
      if (validators && !validators.validateEnvelope(received)) {
        schemaErrors.push(
          `Terminal envelope seq=${received.sequence} failed schema: ${JSON.stringify(validators.validateEnvelope.errors)}`,
        );
      }
      envelopes.push(received);
      consumer.applyEnvelope(received);
    }
  }

  const serverAst = session.exportAstSnapshot();
  const serverManifest = session.exportProgramSnapshot();
  const consumerAst = envelopes.length > 0 ? consumer.exportCanonicalAst() : serverAst;
  const consumerManifest =
    envelopes.length > 0 ? consumer.exportProgramManifest() : serverManifest;
  const metrics = session.getMetrics();
  session.dispose();

  if (validators) {
    if (!validators.validateAst(serverAst)) {
      schemaErrors.push(
        `Server AST failed ast.schema.json: ${JSON.stringify(validators.validateAst.errors)}`,
      );
    }
    if (!validators.validateAst(consumerAst)) {
      schemaErrors.push(
        `Consumer AST failed ast.schema.json: ${JSON.stringify(validators.validateAst.errors)}`,
      );
    }
    if (!validators.validateManifest(serverManifest)) {
      schemaErrors.push(
        `Server ProgramManifest failed schema: ${JSON.stringify(validators.validateManifest.errors)}`,
      );
    }
    if (!validators.validateManifest(consumerManifest)) {
      schemaErrors.push(
        `Consumer ProgramManifest failed schema: ${JSON.stringify(validators.validateManifest.errors)}`,
      );
    }
    for (const frag of consumerManifest.fragments) {
      try {
        verifyPureEs2022Syntax(frag.code);
      } catch (e) {
        schemaErrors.push(`Fragment "${frag.fragmentId}" invalid ES2022 syntax: ${e.message}`);
      }
    }
    const abiResult = verifyProgramManifestAbi(consumerManifest, loadFrozenRuntimeAbi());
    if (!abiResult.valid) {
      schemaErrors.push(
        `Consumer ProgramManifest failed Runtime ABI check: ${JSON.stringify(abiResult.violations)}`,
      );
    }
  }

  return {
    serverAst,
    consumerAst,
    serverManifest,
    consumerManifest,
    envelopes,
    metrics,
    schemaErrors,
  };
}

/**
 * Normalizes ONLY explicitly documented non-semantic differences between Phase 01's 2-pass batch
 * Oracle and Phase 02's 1-pass streaming compiler (Phase 02 Spec Section 20):
 *
 * Allowed non-semantic normalizations (explicitly enumerated):
 * 1. Human-prose `diagnostic.message` string wording (all structural diagnostic fields:
 *    `code`, `severity`, `category`, `sourceSpan`, `recoveryAction`, `affectedBlock`, `recoverable`
 *    are STRICTLY preserved and compared!).
 * 2. Diagnostic array order between 2-pass batch (lex-all then semantic-all) vs 1-pass streaming
 *    (block-1-lex+semantic then block-2-lex+semantic): `diagnosticRefs` on every AST node are
 *    resolved directly to their sorted semantic diagnostic tuples, and `Document.diagnostics` is
 *    sorted canonically by `(startByte, endByte, code, severity, category, recoveryAction, affectedBlock)`.
 *
 * ZERO semantic AST fields (`type`, `sourceSpan`, `completionStatus`, `executionEligibility`,
 * `synthetic`, `syntheticAutoClosed`, `scope`, `identity`, `commitBoundary`, `resourcePrefetchPlan`,
 * `attributes`, `events`, `children`, `stateDeclarations`, `derivedDeclarations`, `resourceReferences`)
 * are ever stripped or weakened!
 */
export function normalizeAstForOracleComparison(doc) {
  const toSemanticDiagTuple = (d) => ({
    code: d.code,
    severity: d.severity,
    category: d.category,
    sourceSpan: d.sourceSpan,
    recoveryAction: d.recoveryAction,
    affectedBlock: d.affectedBlock ?? null,
    recoverable: d.recoverable,
  });

  const diagKey = (t) =>
    `${String(t.sourceSpan.startByte).padStart(8, '0')}:${String(t.sourceSpan.endByte).padStart(8, '0')}:${t.code}:${t.severity}:${t.category}:${t.recoveryAction}:${t.affectedBlock ?? ''}:${t.recoverable}`;

  const rawDiags = (doc.diagnostics || []).map(toSemanticDiagTuple);

  const resolveNodeDiags = (refs) =>
    (refs || [])
      .map((idx) => rawDiags[idx])
      .filter(Boolean)
      .sort((a, b) => diagKey(a).localeCompare(diagKey(b)));

  const visitNode = (n) => {
    if (!n || typeof n !== 'object') return n;
    const copy = {};
    for (const key of Object.keys(n).sort()) {
      if (key === 'diagnosticRefs') {
        copy.resolvedDiagnostics = resolveNodeDiags(n.diagnosticRefs);
      } else if (key === 'diagnostics') {
        copy.diagnostics = [...rawDiags].sort((a, b) => diagKey(a).localeCompare(diagKey(b)));
      } else if (Array.isArray(n[key])) {
        if (
          key === 'children' ||
          key === 'attributes' ||
          key === 'events' ||
          key === 'nestedJsxElements' ||
          key === 'stateDeclarations' ||
          key === 'derivedDeclarations' ||
          key === 'resourceReferences'
        ) {
          copy[key] = n[key].map(visitNode);
        } else {
          copy[key] = [...n[key]];
        }
      } else if (key === 'expression' && n[key]) {
        copy[key] = visitNode(n[key]);
      } else if (n[key] !== null && typeof n[key] === 'object') {
        const sub = {};
        for (const sk of Object.keys(n[key]).sort()) {
          sub[sk] = n[key][sk];
        }
        copy[key] = sub;
      } else {
        copy[key] = n[key];
      }
    }
    return copy;
  };

  const normalized = visitNode(doc);
  // Document root resolvedDiagnostics mirrors sorted Document.diagnostics
  normalized.resolvedDiagnostics = normalized.diagnostics;
  return normalized;
}

export function diffFirstMismatchPath(a, b, curPath = '$') {
  if (Object.is(a, b)) return null;
  if (a === null || b === null || typeof a !== typeof b) {
    return `${curPath}: phase02=${JSON.stringify(a)} vs oracle=${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      return `${curPath}: array mismatch phase02=${JSON.stringify(a)} vs oracle=${JSON.stringify(b)}`;
    }
    if (a.length !== b.length) {
      return `${curPath}.length: phase02=${a.length} (${JSON.stringify(a)}) vs oracle=${b.length} (${JSON.stringify(b)})`;
    }
    for (let i = 0; i < a.length; i += 1) {
      const sub = diffFirstMismatchPath(a[i], b[i], `${curPath}[${i}]`);
      if (sub) return sub;
    }
    return null;
  }
  if (typeof a === 'object') {
    const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).sort();
    for (const k of keys) {
      if (!(k in a)) return `${curPath}.${k}: missing in phase02 (oracle=${JSON.stringify(b[k])})`;
      if (!(k in b)) return `${curPath}.${k}: extra in phase02 (${JSON.stringify(a[k])})`;
      const sub = diffFirstMismatchPath(a[k], b[k], `${curPath}.${k}`);
      if (sub) return sub;
    }
    return null;
  }
  return `${curPath}: phase02=${JSON.stringify(a)} vs oracle=${JSON.stringify(b)}`;
}

/**
 * Explicitly enumerated non-semantic normalization for comparing two `ProgramManifest` snapshots
 * produced by DIFFERENT chunking granularity runs (`whole`, `single_byte`, `unicode_char`, `7B`, `31B`, etc.)
 * of the identical input document:
 *
 * Allowed normalized fields (exhaustive list):
 * 1. `sessionId` (distinct per chunking test session `sess_<id>_<chunkMode>`).
 * 2. `revision` & `resources[*].revision` (patch sequence counter at emission time, which depends on chunk count).
 *
 * STRICTLY PRESERVED & COMPARED (never normalized away):
 * `manifestVersion`, `protocolIdentifier`, `languageVersion`, `messageId`, `stateIdentity`, `scopes`,
 * `fragments` (`code`, `codeHash`, `sourceSpan`, `executionContext`, `requiredScopeIds`, `requiredFragmentIds`),
 * `stateDeclarations`, `derivedDeclarations`, `eventHandlers`, `componentInstructions` (including `childNodeIds` order,
 * `props`, `events`, `completionStatus`, `executionEligibility`, `sourceSpan`), `dependencies`,
 * `resources` (`resourceId`, `declarationId`, `targetComponentNodeIds`, `normalizedParameters`, `sourceSpan`),
 * `runtimeValidations`, `sourceMappings` (`sourceSpan` & `openingTagSpan`), and `hostBridgeContract`.
 */
export function normalizeManifestForChunkComparison(manifest) {
  const copy = JSON.parse(JSON.stringify(manifest));
  delete copy.sessionId;
  delete copy.revision;
  if (Array.isArray(copy.resources)) {
    copy.resources = copy.resources.map((r) => {
      const rc = { ...r };
      delete rc.revision;
      return rc;
    });
  }
  return copy;
}

/**
 * Deep semantic & referential integrity validator for `ProgramManifest` (Sections 6, 7, 9).
 * Verifies zero missing source mappings, zero duplicate records, zero dangling references,
 * bidirectional resource target consistency, runtime prop validation completeness, span equality
 * between descriptors and `sourceMappings`, and Runtime ABI conformance.
 */
export function verifyProgramManifestSemanticIntegrity(manifest, abiSpec = loadFrozenRuntimeAbi()) {
  const errors = [];

  const spansEqual = (a, b) =>
    Boolean(a && b) &&
    a.startByte === b.startByte &&
    a.endByte === b.endByte &&
    a.startLine === b.startLine &&
    a.startColumn === b.startColumn &&
    a.endLine === b.endLine &&
    a.endColumn === b.endColumn;

  const validSpan = (s) =>
    Boolean(s) &&
    Number.isInteger(s.startByte) &&
    Number.isInteger(s.endByte) &&
    s.startByte >= 0 &&
    s.endByte >= s.startByte;

  const scopeSet = new Set(['doc']);
  for (const scId of manifest.blockScopeIds ?? []) {
    if (scopeSet.has(scId)) {
      errors.push({ code: 'DUPLICATE_SCOPE_ID', message: `Duplicate blockScopeId "${scId}"` });
    }
    scopeSet.add(scId);
  }

  const fragMap = new Map();
  for (const f of manifest.fragments ?? []) {
    if (fragMap.has(f.fragmentId)) {
      errors.push({ code: 'DUPLICATE_FRAGMENT_ID', message: `Duplicate fragmentId "${f.fragmentId}"` });
    }
    fragMap.set(f.fragmentId, f);
    if (!scopeSet.has(f.scopeId) || !scopeSet.has(f.blockId)) {
      errors.push({
        code: 'UNKNOWN_FRAGMENT_SCOPE_OR_BLOCK',
        message: `Fragment "${f.fragmentId}" references undeclared scopeId="${f.scopeId}" or blockId="${f.blockId}"`,
      });
    }
  }

  for (const f of manifest.fragments ?? []) {
    for (const reqFrag of f.requiredFragmentIds ?? []) {
      if (!fragMap.has(reqFrag)) {
        errors.push({
          code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
          message: `Fragment "${f.fragmentId}" requires missing fragment "${reqFrag}"`,
        });
      }
    }
    for (const reqScope of f.requiredScopeIds ?? []) {
      if (!scopeSet.has(reqScope)) {
        errors.push({
          code: 'UNKNOWN_FRAGMENT_SCOPE_OR_BLOCK',
          message: `Fragment "${f.fragmentId}" requires missing scope "${reqScope}"`,
        });
      }
    }
  }

  const stateMap = new Map();
  for (const s of manifest.stateDeclarations ?? []) {
    if (stateMap.has(s.stateDeclarationId)) {
      errors.push({ code: 'DUPLICATE_STATE_DECLARATION', message: `Duplicate stateDeclarationId "${s.stateDeclarationId}"` });
    }
    stateMap.set(s.stateDeclarationId, s);
    if (!fragMap.has(s.fragmentId)) {
      errors.push({
        code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
        message: `State "${s.stateDeclarationId}" points to missing fragment "${s.fragmentId}"`,
      });
    }
  }

  const derivedMap = new Map();
  for (const d of manifest.derivedDeclarations ?? []) {
    if (derivedMap.has(d.derivedDeclarationId)) {
      errors.push({ code: 'DUPLICATE_DERIVED_DECLARATION', message: `Duplicate derivedDeclarationId "${d.derivedDeclarationId}"` });
    }
    derivedMap.set(d.derivedDeclarationId, d);
    if (!fragMap.has(d.fragmentId)) {
      errors.push({
        code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
        message: `Derived "${d.derivedDeclarationId}" points to missing fragment "${d.fragmentId}"`,
      });
    }
  }

  const eventMap = new Map();
  for (const ev of manifest.eventHandlers ?? []) {
    if (eventMap.has(ev.eventId)) {
      errors.push({ code: 'DUPLICATE_EVENT_DESCRIPTOR', message: `Duplicate eventId "${ev.eventId}"` });
    }
    eventMap.set(ev.eventId, ev);
    if (!fragMap.has(ev.fragmentId)) {
      errors.push({
        code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
        message: `Event "${ev.eventId}" points to missing fragment "${ev.fragmentId}"`,
      });
    }
    for (const rId of ev.readyWhenFragmentIds ?? []) {
      if (!fragMap.has(rId)) {
        errors.push({
          code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
          message: `Event "${ev.eventId}" readyWhenFragmentIds references missing "${rId}"`,
        });
      }
    }
  }

  const resMap = new Map();
  for (const r of manifest.resources ?? []) {
    if (resMap.has(r.resourceId)) {
      errors.push({ code: 'DUPLICATE_RESOURCE_DESCRIPTOR', message: `Duplicate resourceId "${r.resourceId}"` });
    }
    resMap.set(r.resourceId, r);
    const seenTargets = new Set();
    for (const tid of r.targetComponentNodeIds ?? []) {
      if (seenTargets.has(tid)) {
        errors.push({
          code: 'DUPLICATE_RESOURCE_TARGET_NODE_ID',
          message: `Resource "${r.resourceId}" contains duplicate targetComponentNodeId "${tid}"`,
        });
      }
      seenTargets.add(tid);
    }
  }

  const compMap = new Map();
  for (const c of manifest.componentInstructions ?? []) {
    if (compMap.has(c.nodeId)) {
      errors.push({ code: 'DUPLICATE_COMPONENT_INSTRUCTION', message: `Duplicate component nodeId "${c.nodeId}"` });
    }
    compMap.set(c.nodeId, c);
  }

  const validationMap = new Map();
  for (const rv of manifest.runtimeValidations ?? []) {
    const k = `${rv.nodeId}::${rv.propName}`;
    if (validationMap.has(k)) {
      errors.push({ code: 'DUPLICATE_RUNTIME_VALIDATION', message: `Duplicate runtimeValidation "${k}"` });
    }
    validationMap.set(k, rv);
    if (!fragMap.has(rv.fragmentId)) {
      errors.push({
        code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
        message: `runtimeValidation "${k}" references missing fragment "${rv.fragmentId}"`,
      });
    }
  }

  const fragReadsResources = new Map();
  for (const dep of manifest.dependencies ?? []) {
    if (dep.kind === 'reads_resource' && fragMap.has(dep.fromId) && resMap.has(dep.toId)) {
      if (!fragReadsResources.has(dep.fromId)) fragReadsResources.set(dep.fromId, new Set());
      fragReadsResources.get(dep.fromId).add(dep.toId);
    }
  }

  const expectedResTargets = new Map();
  for (const r of resMap.keys()) expectedResTargets.set(r, new Set());

  for (const c of manifest.componentInstructions ?? []) {
    if (c.expressionFragmentId && !fragMap.has(c.expressionFragmentId)) {
      errors.push({
        code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
        message: `Expression component "${c.nodeId}" references missing fragment "${c.expressionFragmentId}"`,
      });
    }
    for (const cid of c.childNodeIds ?? []) {
      if (!compMap.has(cid)) {
        errors.push({
          code: 'DANGLING_CHILD_COMPONENT_ID',
          message: `Component "${c.nodeId}" references missing child "${cid}"`,
        });
      }
    }
    for (const p of c.props ?? []) {
      if (p.kind === 'state_bind' && !stateMap.has(p.stateDeclarationId)) {
        errors.push({
          code: 'DANGLING_STATE_DECLARATION_REFERENCE',
          message: `Component "${c.nodeId}" prop "${p.propName}" binds missing state "${p.stateDeclarationId}"`,
        });
      }
      if (p.kind === 'resource_bind') {
        const res = resMap.get(p.resourceId);
        if (!res) {
          errors.push({
            code: 'DANGLING_RESOURCE_REFERENCE',
            message: `Component "${c.nodeId}" prop "${p.propName}" binds missing resource "${p.resourceId}"`,
          });
        } else if (c.completionStatus !== 'REJECTED' && c.executionEligibility !== 'BLOCKED_INVALID') {
          expectedResTargets.get(p.resourceId).add(c.nodeId);
          if (!res.targetComponentNodeIds.includes(c.nodeId)) {
            errors.push({
              code: 'MISSING_RESOURCE_TARGET_BACKLINK',
              message: `Resource "${p.resourceId}" is missing active consumer component "${c.nodeId}" in targetComponentNodeIds`,
            });
          }
        }
      }
      if (p.kind === 'expression_thunk') {
        if (!fragMap.has(p.fragmentId)) {
          errors.push({
            code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
            message: `Component "${c.nodeId}" prop "${p.propName}" references missing fragment "${p.fragmentId}"`,
          });
        } else if (c.completionStatus !== 'REJECTED' && c.executionEligibility !== 'BLOCKED_INVALID') {
          for (const rId of fragReadsResources.get(p.fragmentId) ?? []) {
            expectedResTargets.get(rId).add(c.nodeId);
            const res = resMap.get(rId);
            if (res && !res.targetComponentNodeIds.includes(c.nodeId)) {
              errors.push({
                code: 'MISSING_RESOURCE_TARGET_BACKLINK',
                message: `Resource "${rId}" is missing expression-prop consumer component "${c.nodeId}" in targetComponentNodeIds`,
              });
            }
          }
        }
        if (p.staticTypeStatus === 'RUNTIME_VALIDATION_REQUIRED') {
          const rv = validationMap.get(`${c.nodeId}::${p.propName}`);
          if (!rv || rv.fragmentId !== p.fragmentId) {
            errors.push({
              code: 'MISSING_OR_MISMATCHED_RUNTIME_PROP_VALIDATION',
              message: `Dynamic prop "${c.nodeId}.${p.propName}" requires runtimeValidation entry matching "${p.fragmentId}"`,
            });
          }
        }
      }
    }
    for (const evRef of c.events ?? []) {
      const evDesc = eventMap.get(evRef.eventId);
      if (!evDesc) {
        errors.push({
          code: 'DANGLING_COMPONENT_EVENT_DESCRIPTOR',
          message: `Component "${c.nodeId}" event "${evRef.eventName}" references missing EventFunctionDescriptor "${evRef.eventId}"`,
        });
      }
      if (!fragMap.has(evRef.fragmentId)) {
        errors.push({
          code: 'DANGLING_PROGRAM_FRAGMENT_REFERENCE',
          message: `Component "${c.nodeId}" event "${evRef.eventName}" references missing fragment "${evRef.fragmentId}"`,
        });
      }
    }
  }

  for (const [rId, res] of resMap.entries()) {
    const expectedSet = expectedResTargets.get(rId) ?? new Set();
    for (const tid of res.targetComponentNodeIds ?? []) {
      if (!expectedSet.has(tid)) {
        errors.push({
          code: 'SPURIOUS_OR_MISMATCHED_RESOURCE_TARGET',
          message: `Resource "${rId}" lists "${tid}" in targetComponentNodeIds, which does not actively bind "${rId}"`,
        });
      }
    }
  }

  const depKeys = new Set();
  for (const dep of manifest.dependencies ?? []) {
    const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
    if (depKeys.has(dk)) {
      errors.push({ code: 'DUPLICATE_PROGRAM_DEPENDENCY', message: `Duplicate dependency "${dk}"` });
    }
    depKeys.add(dk);
    if (dep.kind === 'reads_state' && !stateMap.has(dep.toId)) {
      errors.push({
        code: 'DANGLING_STATE_DECLARATION_REFERENCE',
        message: `Dependency "${dk}" points to missing state "${dep.toId}"`,
      });
    }
  }

  for (const d of manifest.derivedDeclarations ?? []) {
    for (const upstreamId of d.dependencies ?? []) {
      const expectedKind = stateMap.has(upstreamId)
        ? 'reads_state'
        : derivedMap.has(upstreamId)
          ? 'reads_derived'
          : null;
      if (
        expectedKind &&
        !depKeys.has(`${d.derivedDeclarationId}::${upstreamId}::${expectedKind}`)
      ) {
        errors.push({
          code: 'MISSING_REQUIRED_PROGRAM_DEPENDENCY',
          message: `Derived "${d.derivedDeclarationId}" is missing "${expectedKind}" dependency edge to "${upstreamId}"`,
        });
      }
    }
  }

  const mappingByKey = new Map();
  for (const m of manifest.sourceMappings ?? []) {
    const mk = `${m.targetKind}::${m.targetId}`;
    if (mappingByKey.has(mk)) {
      errors.push({ code: 'DUPLICATE_SOURCE_MAPPING', message: `Duplicate SourceMapping "${mk}"` });
    }
    mappingByKey.set(mk, m);
    if (!validSpan(m.sourceSpan)) {
      errors.push({ code: 'INVALID_SOURCE_MAPPING_SPAN', message: `Invalid sourceSpan on "${mk}"` });
    }
    let targetSpan = null;
    if (m.targetKind === 'fragment') targetSpan = fragMap.get(m.targetId)?.sourceSpan ?? null;
    else if (m.targetKind === 'state') targetSpan = stateMap.get(m.targetId)?.sourceSpan ?? null;
    else if (m.targetKind === 'derived') targetSpan = derivedMap.get(m.targetId)?.sourceSpan ?? null;
    else if (m.targetKind === 'event') targetSpan = eventMap.get(m.targetId)?.sourceSpan ?? null;
    else if (m.targetKind === 'resource') targetSpan = resMap.get(m.targetId)?.sourceSpan ?? null;
    else if (m.targetKind === 'component') targetSpan = compMap.get(m.targetId)?.sourceSpan ?? null;

    if (!targetSpan) {
      errors.push({
        code: 'DANGLING_SOURCE_MAPPING_TARGET',
        message: `SourceMapping "${mk}" points to non-existent ${m.targetKind}`,
      });
    } else if (!spansEqual(m.sourceSpan, targetSpan)) {
      errors.push({
        code:
          m.targetKind === 'component'
            ? 'STALE_PREVIEW_COMPONENT_SOURCE_MAPPING'
            : 'SPAN_MISMATCH_WITH_TARGET_DESCRIPTOR',
        message: `SourceMapping "${mk}" span [${m.sourceSpan.startByte}, ${m.sourceSpan.endByte}) != target descriptor span [${targetSpan.startByte}, ${targetSpan.endByte})`,
      });
    }
  }

  for (const f of fragMap.values()) {
    if (!mappingByKey.has(`fragment::${f.fragmentId}`)) {
      errors.push({
        code: 'MISSING_FRAGMENT_SOURCE_MAPPING',
        message: `Fragment "${f.fragmentId}" (${f.kind}) has no SourceMapping`,
      });
    }
  }
  for (const s of stateMap.values()) {
    if (!mappingByKey.has(`state::${s.stateDeclarationId}`)) {
      errors.push({
        code: 'MISSING_STATE_SOURCE_MAPPING',
        message: `State "${s.stateDeclarationId}" has no SourceMapping`,
      });
    }
  }
  for (const d of derivedMap.values()) {
    if (!mappingByKey.has(`derived::${d.derivedDeclarationId}`)) {
      errors.push({
        code: 'MISSING_DERIVED_SOURCE_MAPPING',
        message: `Derived "${d.derivedDeclarationId}" has no SourceMapping`,
      });
    }
  }
  for (const ev of eventMap.values()) {
    if (!mappingByKey.has(`event::${ev.eventId}`)) {
      errors.push({
        code: 'MISSING_EVENT_SOURCE_MAPPING',
        message: `Event "${ev.eventId}" has no SourceMapping`,
      });
    }
  }
  for (const r of resMap.values()) {
    if (!mappingByKey.has(`resource::${r.resourceId}`)) {
      errors.push({
        code: 'MISSING_RESOURCE_SOURCE_MAPPING',
        message: `Resource "${r.resourceId}" has no SourceMapping`,
      });
    }
  }
  for (const c of compMap.values()) {
    if (
      (c.instructionKind === 'element' || c.instructionKind === 'fragment') &&
      !mappingByKey.has(`component::${c.nodeId}`)
    ) {
      errors.push({
        code: 'MISSING_COMPONENT_SOURCE_MAPPING',
        message: `Component "${c.nodeId}" has no SourceMapping`,
      });
    }
  }

  const abiCheck = verifyProgramManifestAbi(manifest, abiSpec);
  if (!abiCheck.valid) {
    for (const v of abiCheck.violations) {
      errors.push({ code: v.code, message: v.message });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}
