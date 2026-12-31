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
      conversationId: options.conversationId ?? `conv_${sessionId}`,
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
      const shouldCheckSchema =
        validators &&
        (!highFreqSampling || idx < 64 || idx % 512 === 0 || idx >= chunks.length - 16);
      if (shouldCheckSchema && !validators.validateEnvelope(delta.envelope)) {
        schemaErrors.push(
          `Envelope seq=${delta.envelope.sequence} failed schema: ${JSON.stringify(validators.validateEnvelope.errors)}`,
        );
      }
      envelopes.push(delta.envelope);
      consumer.applyEnvelope(delta.envelope);
    }
  }

  if (streamTermination !== 'STREAMING') {
    const fin = session.finish(streamTermination);
    if (fin.envelope) {
      if (validators && !validators.validateEnvelope(fin.envelope)) {
        schemaErrors.push(
          `Terminal envelope seq=${fin.envelope.sequence} failed schema: ${JSON.stringify(validators.validateEnvelope.errors)}`,
        );
      }
      envelopes.push(fin.envelope);
      consumer.applyEnvelope(fin.envelope);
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
