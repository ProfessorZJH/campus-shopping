/**
 * Privacy-Safe Environment, Git Baseline & Dependency Version Collector for Phase 04 Reports.
 *
 * Strictly redacts host user directories, credentials, tokens, and private environment variables
 * per Phase 04 Section 20.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PHASE04_SCRIPTS_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(PHASE04_SCRIPTS_DIR, '../../..');
export const PHASE03_ACCEPTED_BASE_SHA = '8776c8a3bec64c4ed232c452892ac7507ae22fa9';

function safeReadPkgVersion(relPkgJsonPath) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPkgJsonPath), 'utf8'));
    return raw.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function safeReadDepVersion(relPkgJsonPath, depName) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPkgJsonPath), 'utf8'));
    return raw.dependencies?.[depName] ?? raw.devDependencies?.[depName] ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function safeGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

export function sanitizeReportString(input) {
  if (typeof input !== 'string') return '';
  let out = input
    .replaceAll(REPO_ROOT, '<REPO_ROOT>')
    .replaceAll(REPO_ROOT.replaceAll('\\', '/'), '<REPO_ROOT>');
  const home = os.homedir();
  if (home) {
    out = out
      .replaceAll(home, '<USER_HOME>')
      .replaceAll(home.replaceAll('\\', '/'), '<USER_HOME>');
  }
  out = out.replace(/(?:sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._~+/-]+=*)/g, '[REDACTED]');
  return out;
}

export function collectPhase04EnvironmentMetadata(extra = {}) {
  const cpus = os.cpus();
  const cpuModel = cpus[0]?.model ? cpus[0].model.trim() : 'unknown';
  const headSha = safeGit(['rev-parse', 'HEAD']);
  const branch = safeGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const mergeBaseWithPhase03 = safeGit(['merge-base', 'HEAD', PHASE03_ACCEPTED_BASE_SHA]);

  return Object.freeze({
    phase: 'Phase 04 — Custom Reconciler, Platform-Neutral UI Patch Protocol & Streaming Interaction State Preservation',
    baselinePhase03Sha: PHASE03_ACCEPTED_BASE_SHA,
    headSha,
    branch,
    phase03AncestorVerified: mergeBaseWithPhase03 === PHASE03_ACCEPTED_BASE_SHA,
    os: {
      platform: process.platform,
      release: os.release(),
      arch: os.arch(),
    },
    cpu: {
      model: cpuModel,
      logicalCores: cpus.length,
    },
    memoryTotalGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
    runtimeVersions: {
      node: process.version,
      v8: process.versions.v8,
      compilerPackage: safeReadPkgVersion('packages/intelligent-ui-compiler/package.json'),
      runtimePackage: safeReadPkgVersion('packages/intelligent-ui-runtime/package.json'),
      reconcilerPackage: safeReadPkgVersion('packages/intelligent-ui-reconciler/package.json'),
      typescript: safeReadDepVersion('packages/intelligent-ui-reconciler/package.json', 'typescript'),
      playwright: safeReadDepVersion('packages/intelligent-ui-runtime/package.json', 'playwright'),
      quickjsNgWasm: safeReadDepVersion(
        'packages/intelligent-ui-runtime/package.json',
        '@jitl/quickjs-ng-wasmfile-release-sync',
      ),
      vue: safeReadDepVersion('frontend/package.json', 'vue'),
    },
    ...extra,
  });
}
