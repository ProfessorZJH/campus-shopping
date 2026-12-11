import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const {
  AUTH_PROMPTS,
  clearPendingAuthAction,
  hasPendingAuthAction,
  normalizeAuthPrompt,
  runPendingAuthAction,
  setPendingAuthAction,
} = await import('../src/services/auth-prompt.ts');

test('normalizeAuthPrompt handles empty, string, and structured Return-to-Action options', () => {
  assert.deepEqual(normalizeAuthPrompt(), { reason: '', onSuccess: null, onCancel: null });
  assert.deepEqual(normalizeAuthPrompt('  登录后继续  '), {
    reason: '登录后继续',
    onSuccess: null,
    onCancel: null,
  });

  const onSuccess = () => true;
  const onCancel = () => {};
  const normalized = normalizeAuthPrompt({
    reason: AUTH_PROMPTS.aiChat,
    onSuccess,
    onCancel,
  });
  assert.equal(normalized.reason, AUTH_PROMPTS.aiChat);
  assert.equal(normalized.onSuccess, onSuccess);
  assert.equal(normalized.onCancel, onCancel);
});

test('pending auth action executes once on success and invokes onCancel on dialog dismissal', async () => {
  clearPendingAuthAction();
  assert.equal(hasPendingAuthAction(), false);

  let receivedUser = null;
  setPendingAuthAction(async (user) => {
    receivedUser = user;
    return true;
  });
  assert.equal(hasPendingAuthAction(), true);

  const handled = await runPendingAuthAction({ userId: 'u-100' });
  assert.equal(handled, true);
  assert.deepEqual(receivedUser, { userId: 'u-100' });
  assert.equal(hasPendingAuthAction(), false);
  // 消费一次后再次执行不会重复触发
  assert.equal(await runPendingAuthAction({ userId: 'u-100' }), false);

  let cancelled = false;
  setPendingAuthAction(
    () => {
      throw new Error('should not run after cancel');
    },
    () => {
      cancelled = true;
    },
  );
  clearPendingAuthAction(true);
  assert.equal(cancelled, true);
  assert.equal(hasPendingAuthAction(), false);
});
