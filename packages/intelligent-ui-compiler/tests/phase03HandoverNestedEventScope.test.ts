import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createCompilerSession,
  loadFrozenComponentRegistry,
  verifyProgramManifestAbi,
} from '../src/index.js';

const utf8Enc = new TextEncoder();

test('Phase 03 handover contract fix: nested JSX event callbacks destructure scope helpers and record calls_helper edges', () => {
  const registry = loadFrozenComponentRegistry();
  const source = [
    ':::js',
    'const count = state(0);',
    'function bump(delta) {',
    '  count.value = count.value + delta;',
    '}',
    ':::',
    '<Stack>',
    '  {[1].map((step) => (',
    '    <Button key={String(step)} onClick={() => bump(step)}>加一({count.value})</Button>',
    '  ))}',
    '</Stack>',
  ].join('\n');

  const session = createCompilerSession(
    { sessionId: 'sess_nested_evt_fix', messageId: 'msg_nested_evt_fix' },
    registry,
  );
  session.pushBytes(utf8Enc.encode(source));
  session.finish('EOF_NORMAL');

  const manifest = session.exportProgramSnapshot();
  session.dispose();

  const abiCheck = verifyProgramManifestAbi(manifest);
  assert.equal(abiCheck.valid, true, JSON.stringify(abiCheck.violations));

  const renderFrag = manifest.fragments.find((f) => f.kind === 'render_expression');
  assert.ok(renderFrag, 'render_expression fragment must exist');
  assert.match(
    renderFrag.code,
    /const \{\s*count,\s*bump\s*\} = __blockScope\.symbols;/,
    `Expected render_expression to destructure both count and bump, got:\n${renderFrag.code}`,
  );
  assert.equal(
    renderFrag.code.includes('step} = __blockScope.symbols'),
    false,
    'Local .map((step) => ...) parameter must never be mistaken for a block symbol',
  );

  const helperDep = manifest.dependencies.find(
    (d) =>
      d.fromId === renderFrag.fragmentId &&
      d.toId === 'fn::block:ui-1::bump' &&
      d.kind === 'calls_helper',
  );
  assert.ok(helperDep, 'ProgramManifest.dependencies must record calls_helper edge for nested JSX event helper');
});
