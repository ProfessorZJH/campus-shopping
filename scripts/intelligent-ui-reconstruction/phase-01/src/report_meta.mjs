/**
 * Shared provenance & metadata builder for Phase 01 machine-readable reports.
 * Ensures every report carries baseline commit, current commit/source digest,
 * locked dependency versions, exact reproduction command, timestamp, and
 * explicit unverified scope.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PHASE01_SCRIPTS_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT_DIR = path.resolve(PHASE01_SCRIPTS_DIR, '..', '..', '..');
export const PHASE01_DOCS_DIR = path.join(
  REPO_ROOT_DIR,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-01',
);
export const RESULTS_DIR = path.join(PHASE01_SCRIPTS_DIR, 'results');

export const INDEPENDENT_REVIEW_BASELINE_COMMIT = 'bddba1a3bcd0c34c4afe2c546a3bd22afc92c2bb';

export const PHASE01_UNVERIFIED_SCOPE = [
  'Phase 02 production O(delta-n) streaming incremental compiler & incremental AST patch emitter',
  'Phase 03 QuickJS-NG WASM + Web Worker isolated JS runtime execution & memory/CPU quota enforcement',
  'Phase 04 custom Reconciler runtime state preservation, focus/scroll preservation & live DOM diffing',
  'Phase 05 Vue 3 / SwiftUI / Compose native atomic UI component rendering & visual themes',
  'Phase 06-07 real LLM streaming generation & live browser early-interaction benchmarks',
  'Phase 08 isolated HTML sandbox runtime (HtmlSandbox remains statically disabled in v1.0)',
  'Phase 09-12 formal Campus Shopping Java/Python/MySQL production integration & end-to-end acceptance',
];

function safeGitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: REPO_ROOT_DIR,
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'UNKNOWN';
  }
}

export function computePhase01SourceDigest() {
  const hash = crypto.createHash('sha256');
  const roots = [
    path.join(PHASE01_DOCS_DIR, 'spec'),
    path.join(PHASE01_SCRIPTS_DIR, 'src'),
    path.join(PHASE01_SCRIPTS_DIR, 'verify_cross_language.py'),
    path.join(PHASE01_SCRIPTS_DIR, 'verify_all.py'),
  ];
  const files = [];
  const collect = (p) => {
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        collect(path.join(p, name));
      }
    } else {
      files.push(p);
    }
  };
  for (const r of roots) collect(r);
  for (const f of files) {
    const rel = path.relative(REPO_ROOT_DIR, f).replace(/\\/g, '/');
    hash.update(rel + '\n');
    hash.update(fs.readFileSync(f));
    hash.update('\n');
  }
  return {
    algorithm: 'sha256',
    fileCount: files.length,
    digest: hash.digest('hex'),
  };
}

export function loadDependencyVersions() {
  const lockPath = path.join(PHASE01_SCRIPTS_DIR, 'package-lock.json');
  const versions = { node: process.version };
  if (fs.existsSync(lockPath)) {
    const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pkgs = lock.packages || {};
    for (const name of ['acorn', 'acorn-jsx', 'ajv', 'ajv-formats']) {
      const entry = pkgs[`node_modules/${name}`];
      if (entry?.version) versions[name] = entry.version;
    }
  }
  return versions;
}

export function buildReportMeta(command) {
  return {
    specVersion: '1.0.0',
    reviewBaselineCommit: INDEPENDENT_REVIEW_BASELINE_COMMIT,
    workingTreeHeadCommit: safeGitHead(),
    sourceDigest: computePhase01SourceDigest(),
    dependencyVersions: loadDependencyVersions(),
    command,
    generatedAtUtc: new Date().toISOString(),
    unverifiedScope: PHASE01_UNVERIFIED_SCOPE,
  };
}
