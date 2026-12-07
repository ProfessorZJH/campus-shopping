import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function extractVueModuleScript(sfcSource) {
  const regex = /<script(?![^>]*\bsetup\b)[^>]*>([\s\S]*?)<\/script>/i;
  const match = regex.exec(sfcSource);
  return match ? match[1] : '';
}

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.ts')) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, 'utf8');
      const transpiled = ts.transpileModule(raw, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: filePath,
      });
      return {
        format: 'module',
        shortCircuit: true,
        source: transpiled.outputText,
      };
    }
    if (url.endsWith('.vue')) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, 'utf8');
      const scriptSource = extractVueModuleScript(raw);
      const transpiled = ts.transpileModule(scriptSource, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: filePath + '.ts',
      });
      const hasDefault = /\bexport\s+default\b/.test(transpiled.outputText);
      return {
        format: 'module',
        shortCircuit: true,
        source: hasDefault
          ? transpiled.outputText
          : `${transpiled.outputText}\nexport default {};\n`,
      };
    }
    return nextLoad(url, context);
  },
});

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
  ref: (value) => ({ value }),
  computed: (fn) => ({
    get value() {
      return fn();
    },
  }),
  watch: () => {},
  onMounted: () => {},
  onUnmounted: () => {},
  onBeforeUnmount: () => {},
  nextTick: async () => {},
};

const {
  computeOrderActionVisibility,
  formatOrderCountdown,
  isOrderCtaUrgent,
  resolveOrderCardActionText,
  resolveOrderCardStatusText,
  resolveOrderSnapshotImage,
  resolveOrderStatusTone,
  shortOrderId,
  stepOrderReviewRating,
  toggleOrderReviewTag,
  validateOrderRefundReason,
  validateOrderReviewDraft,
} = await import('../src/components/OrderDetailCard.vue');

const {
  canPublishKnowledgeDoc,
  canWithdrawKnowledgeDoc,
  createEmptyKnowledgeUploadDraft,
  createVersionKnowledgeUploadDraft,
  resolveKnowledgeDocStatusTone,
  resolveKnowledgeIndexStatusTone,
  validateKnowledgeUploadFile,
  validateKnowledgeUploadTarget,
} = await import('../src/components/KnowledgeDocumentList.vue');

const {
  canAcceptInvitation,
  computeWorkspaceEntryLinks,
  countActionableInvitations,
  createEmptySecurityDraft,
  resolveAccountProfileSummary,
  shouldClearAccountStateOnIdentitySwitch,
  validatePasswordChangeDraft,
} = await import('../src/components/AccountSecurityPanel.vue');

const {
  activeSkuCount,
  buildReplenishIdempotencyState,
  createEmptyMerchantContextState,
  isMerchantRequestCurrent,
  publishReason,
  shouldResetMerchantContext,
  skuStatusReason,
  yuanToCent,
} = await import('../src/pages/Merchant.js');

test('OrderDetailCard preserves snapshot-image immutability and computes order status/action visibility', () => {
  // Snapshot image only reads order line item imageUrl and never falls back to live catalog.
  assert.equal(resolveOrderSnapshotImage({ imageUrl: ' /media/snap-1.png ' }), '/media/snap-1.png');
  assert.equal(resolveOrderSnapshotImage({ imageUrl: '   ' }), '');
  assert.equal(resolveOrderSnapshotImage({ imageUrl: null }), '');
  assert.equal(resolveOrderSnapshotImage(undefined), '');

  const fallback = (s) => `LABEL:${s}`;
  assert.equal(
    resolveOrderCardStatusText({ status: 'PAID', pickup: { status: 'READY' } }, fallback),
    '待自提',
  );
  assert.equal(
    resolveOrderCardStatusText({ status: 'PAID', pickup: { status: 'PREPARING' } }, fallback),
    '备餐中',
  );
  assert.equal(
    resolveOrderCardStatusText({ status: 'COMPLETED', pickup: null }, fallback),
    'LABEL:COMPLETED',
  );

  assert.equal(resolveOrderCardActionText({ status: 'PENDING_PAYMENT' }), '去付款');
  assert.equal(
    resolveOrderCardActionText({ status: 'PAID', pickup: { status: 'READY' } }),
    '看取件码',
  );
  assert.equal(
    resolveOrderCardActionText({ status: 'PAID', pickup: { status: 'PREPARING' } }),
    '看进度',
  );
  assert.equal(resolveOrderCardActionText({ status: 'COMPLETED', reviewed: false }), '写评价');
  assert.equal(resolveOrderCardActionText({ status: 'COMPLETED', reviewed: true }), '查看详情');

  assert.equal(isOrderCtaUrgent({ status: 'PENDING_PAYMENT' }), true);
  assert.equal(isOrderCtaUrgent({ status: 'PAID', pickup: { status: 'READY' } }), true);
  assert.equal(isOrderCtaUrgent({ status: 'COMPLETED' }), false);

  assert.equal(resolveOrderStatusTone('PAID'), 'ok');
  assert.equal(resolveOrderStatusTone('REFUNDED'), 'muted');
  assert.equal(resolveOrderStatusTone('PENDING_PAYMENT'), 'warn');
  assert.equal(shortOrderId('cs202610280001999'), 'CS202610');
  assert.equal(shortOrderId('order-1'), 'order-1');
  assert.equal(
    formatOrderCountdown('2026-11-06T10:05:30Z', Date.parse('2026-11-06T10:00:00Z')),
    '05:30',
  );
  assert.equal(
    formatOrderCountdown('2026-11-06T09:59:00Z', Date.parse('2026-11-06T10:00:00Z')),
    '00:00',
  );

  assert.deepEqual(
    computeOrderActionVisibility({ status: 'PENDING_PAYMENT', afterSale: null, reviewed: false }),
    {
      showCashier: true,
      showPostPayActions: false,
      canRequestRefund: false,
      canAppeal: false,
      canWriteReview: false,
      showReviewedPill: false,
      controlsDisabled: false,
    },
  );
  assert.deepEqual(
    computeOrderActionVisibility({ status: 'PAID', afterSale: null, reviewed: false }),
    {
      showCashier: false,
      showPostPayActions: true,
      canRequestRefund: true,
      canAppeal: false,
      canWriteReview: false,
      showReviewedPill: false,
      controlsDisabled: false,
    },
  );
  assert.deepEqual(
    computeOrderActionVisibility({
      status: 'PAID',
      afterSale: { status: 'REJECTED' },
      reviewed: false,
    }),
    {
      showCashier: false,
      showPostPayActions: true,
      canRequestRefund: false,
      canAppeal: true,
      canWriteReview: false,
      showReviewedPill: false,
      controlsDisabled: false,
    },
  );
  assert.deepEqual(
    computeOrderActionVisibility(
      { status: 'COMPLETED', afterSale: null, reviewed: true },
      { busy: true },
    ),
    {
      showCashier: false,
      showPostPayActions: true,
      canRequestRefund: false,
      canAppeal: false,
      canWriteReview: false,
      showReviewedPill: true,
      controlsDisabled: true,
    },
  );
  assert.equal(
    computeOrderActionVisibility({ status: 'PENDING_PAYMENT' }, { preview: true }).showCashier,
    false,
  );
});

test('OrderDetailCard validates refund/review drafts and steps star rating via keyboard', () => {
  assert.equal(stepOrderReviewRating(3, 'ArrowRight'), 4);
  assert.equal(stepOrderReviewRating(5, 'ArrowUp'), 5);
  assert.equal(stepOrderReviewRating(1, 'ArrowLeft'), 1);
  assert.equal(stepOrderReviewRating(3, 'Home'), 1);
  assert.equal(stepOrderReviewRating(3, 'End'), 5);
  assert.equal(stepOrderReviewRating(3, 'Tab'), null);

  assert.deepEqual(toggleOrderReviewTag(['出餐快'], '包装好'), ['出餐快', '包装好']);
  assert.deepEqual(toggleOrderReviewTag(['出餐快', '包装好'], '出餐快'), ['包装好']);

  assert.equal(validateOrderRefundReason('   ').valid, false);
  assert.equal(validateOrderRefundReason('x'.repeat(501)).valid, false);
  assert.deepEqual(validateOrderRefundReason(' 临时有课 '), {
    valid: true,
    reason: '临时有课',
    error: '',
  });

  assert.equal(validateOrderReviewDraft('  ', 5, ['出餐快']).valid, false);
  assert.deepEqual(validateOrderReviewDraft(' 很满意 ', 6, ['出餐快', '']), {
    valid: true,
    payload: { rating: 5, tags: '出餐快', content: '很满意' },
    error: '',
  });
});

test('KnowledgeDocumentList preserves rootId version-chain rules, file limits, and status tones', () => {
  assert.equal(resolveKnowledgeDocStatusTone('PUBLISHED'), 'published');
  assert.equal(resolveKnowledgeDocStatusTone('WITHDRAWN'), 'unpublished');
  assert.equal(resolveKnowledgeDocStatusTone('DRAFT'), 'draft');

  assert.equal(resolveKnowledgeIndexStatusTone('READY'), 'published');
  assert.equal(resolveKnowledgeIndexStatusTone('FAILED'), 'unpublished');
  assert.equal(resolveKnowledgeIndexStatusTone('PENDING'), 'draft');

  assert.equal(canPublishKnowledgeDoc({ status: 'DRAFT', indexStatus: 'READY' }), true);
  assert.equal(canPublishKnowledgeDoc({ status: 'PUBLISHED', indexStatus: 'READY' }), false);
  assert.equal(canPublishKnowledgeDoc({ status: 'DRAFT', indexStatus: 'FAILED' }), false);
  assert.equal(canWithdrawKnowledgeDoc({ status: 'PUBLISHED' }), true);
  assert.equal(canWithdrawKnowledgeDoc({ status: 'DRAFT' }), false);

  assert.deepEqual(createEmptyKnowledgeUploadDraft(), {
    uploading: false,
    versionRoot: null,
    versionBase: '',
    title: '',
  });
  assert.deepEqual(
    createVersionKnowledgeUploadDraft(
      { baseId: 'kb-1', rootId: 'root-1', title: '校园规范' },
      'kb-1',
    ),
    {
      uploading: true,
      versionRoot: 'root-1',
      versionBase: 'kb-1',
      title: '校园规范',
    },
  );
  assert.equal(
    createVersionKnowledgeUploadDraft({ baseId: 'kb-2', rootId: 'root-2', title: '其他' }, 'kb-1'),
    null,
  );

  assert.equal(validateKnowledgeUploadFile({ name: 'ok.md', size: 1024 }).valid, true);
  assert.equal(validateKnowledgeUploadFile({ name: 'big.md', size: 2_000_001 }).valid, false);
  assert.equal(
    validateKnowledgeUploadFile({ name: 'a'.repeat(118) + '.md', size: 10 }).valid,
    false,
  );
  assert.equal(validateKnowledgeUploadFile({ name: 'evil.exe', size: 10 }).valid, false);

  const docs = [{ rootId: 'root-1', baseId: 'kb-1' }];
  assert.deepEqual(
    validateKnowledgeUploadTarget({
      activeBaseId: 'kb-1',
      versionRoot: 'root-1',
      versionBase: 'kb-1',
      title: '',
      file: { name: 'manual.pdf', type: '' },
      docs,
    }),
    {
      valid: true,
      error: '',
      title: 'manual.pdf',
      contentType: 'application/pdf',
      rootId: 'root-1',
    },
  );
  // Base switch invalidates version upload target.
  assert.equal(
    validateKnowledgeUploadTarget({
      activeBaseId: 'kb-2',
      versionRoot: 'root-1',
      versionBase: 'kb-1',
      title: '校园规范',
      file: { name: 'new.md', type: 'text/markdown' },
      docs,
    }).valid,
    false,
  );
});

test('AccountSecurityPanel validates passwords, workspace links, invitations, and identity resets', () => {
  assert.deepEqual(createEmptySecurityDraft(), {
    open: false,
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
    error: '',
  });

  assert.equal(resolveAccountProfileSummary(null, false).showLoginAction, true);
  assert.equal(
    resolveAccountProfileSummary({ userId: 'u1', displayName: '同学A', status: 'ACTIVE' }, false)
      .canChangePassword,
    true,
  );
  assert.equal(
    resolveAccountProfileSummary({ userId: 'u1', status: 'DISABLED' }, true).canChangePassword,
    false,
  );

  assert.equal(
    validatePasswordChangeDraft({
      currentPassword: '',
      newPassword: 'newpassword1',
      confirmPassword: 'newpassword1',
    }).valid,
    false,
  );
  assert.equal(
    validatePasswordChangeDraft({
      currentPassword: 'oldpassword',
      newPassword: 'short',
      confirmPassword: 'short',
    }).valid,
    false,
  );
  // 25 CJK chars = 75 UTF-8 bytes > 72 byte bcrypt cap
  assert.equal(
    validatePasswordChangeDraft({
      currentPassword: 'oldpassword',
      newPassword: '密'.repeat(25),
      confirmPassword: '密'.repeat(25),
    }).valid,
    false,
  );
  assert.equal(
    validatePasswordChangeDraft({
      currentPassword: 'samepassword',
      newPassword: 'samepassword',
      confirmPassword: 'samepassword',
    }).valid,
    false,
  );
  assert.equal(
    validatePasswordChangeDraft({
      currentPassword: 'oldpassword',
      newPassword: 'newpassword1',
      confirmPassword: 'newpassword2',
    }).valid,
    false,
  );
  assert.deepEqual(
    validatePasswordChangeDraft({
      currentPassword: 'oldpassword',
      newPassword: 'newpassword1',
      confirmPassword: 'newpassword1',
    }),
    { valid: true, error: '' },
  );

  assert.deepEqual(computeWorkspaceEntryLinks({ platformAdmin: false, merchants: [] }, false), []);
  assert.deepEqual(
    computeWorkspaceEntryLinks(
      { platformAdmin: true, merchants: [{ merchantId: 'm1', name: '林间文具铺' }] },
      false,
    ).map((x) => x.path),
    ['/merchant', '/admin'],
  );

  const now = Date.parse('2026-11-06T10:00:00Z');
  const invites = [
    { id: 'i1', merchantId: 'm1', status: 'PENDING', expiresAt: '2026-11-07T10:00:00Z' },
    { id: 'i2', merchantId: 'm2', status: 'PENDING', expiresAt: '2026-11-05T10:00:00Z' },
    { id: 'i3', merchantId: 'm3', status: 'ACCEPTED', expiresAt: '2026-11-07T10:00:00Z' },
  ];
  assert.equal(canAcceptInvitation(invites[0], {}, now), true);
  assert.equal(canAcceptInvitation(invites[0], { busy: true }, now), false);
  assert.equal(canAcceptInvitation(invites[1], {}, now), false);
  assert.equal(countActionableInvitations(invites, now), 1);

  assert.equal(shouldClearAccountStateOnIdentitySwitch('u1', 'u1', 1, 1), false);
  assert.equal(shouldClearAccountStateOnIdentitySwitch('u1', 'u2', 1, 1), true);
  assert.equal(shouldClearAccountStateOnIdentitySwitch('u1', 'u1', 1, 2), true);
});

test('Merchant page race guards prevent duplicate hydration GETs and stale cross-context writes', () => {
  assert.equal(yuanToCent('12.50'), 1250);
  assert.throws(() => yuanToCent('0'));
  assert.throws(() => yuanToCent('1000000.01'));

  const publishedOneSku = { status: 'PUBLISHED', skus: [{ skuId: 's1', status: 'ACTIVE' }] };
  assert.equal(activeSkuCount(publishedOneSku), 1);
  assert.ok(skuStatusReason(publishedOneSku, publishedOneSku.skus[0]));
  assert.ok(publishReason({ status: 'DRAFT', skus: [{ skuId: 's1', status: 'INACTIVE' }] }));

  const clean = createEmptyMerchantContextState('stationery');
  assert.equal(clean.selectedId, '');
  assert.equal(clean.modal, '');
  assert.equal(clean.info.categoryCode, 'stationery');
  assert.equal(clean.pendingReplenishKey, '');

  // Initial merchant hydration ('' -> 'm1') must NOT trigger a duplicate reset/refresh.
  assert.equal(
    shouldResetMerchantContext(
      { identityVersion: 1, merchantId: '', actorId: 'u1' },
      { identityVersion: 1, merchantId: 'm1', actorId: 'u1' },
    ),
    false,
  );
  // Real merchant switch ('m1' -> 'm2') or identity switch MUST reset stale state.
  assert.equal(
    shouldResetMerchantContext(
      { identityVersion: 1, merchantId: 'm1', actorId: 'u1' },
      { identityVersion: 1, merchantId: 'm2', actorId: 'u1' },
    ),
    true,
  );
  assert.equal(
    shouldResetMerchantContext(
      { identityVersion: 1, merchantId: 'm1', actorId: 'u1' },
      { identityVersion: 2, merchantId: 'm1', actorId: 'u1' },
    ),
    true,
  );
  assert.equal(
    shouldResetMerchantContext(
      { identityVersion: 1, merchantId: 'm1', actorId: 'u1' },
      { identityVersion: 1, merchantId: 'm1', actorId: 'u2' },
    ),
    true,
  );

  // Monotonic epoch + scope guard blocks stale responses.
  assert.equal(
    isMerchantRequestCurrent(
      { alive: true, epoch: 3, merchantId: 'm1', actorId: 'u1' },
      { epoch: 3, merchantId: 'm1', actorId: 'u1' },
    ),
    true,
  );
  assert.equal(
    isMerchantRequestCurrent(
      { alive: true, epoch: 2, merchantId: 'm1', actorId: 'u1' },
      { epoch: 3, merchantId: 'm1', actorId: 'u1' },
    ),
    false,
  );
  assert.equal(
    isMerchantRequestCurrent(
      { alive: false, epoch: 3, merchantId: 'm1', actorId: 'u1' },
      { epoch: 3, merchantId: 'm1', actorId: 'u1' },
    ),
    false,
  );
  assert.equal(
    isMerchantRequestCurrent(
      { alive: true, epoch: 3, merchantId: 'm1', actorId: 'u1' },
      { epoch: 3, merchantId: 'm2', actorId: 'u1' },
    ),
    false,
  );

  // Replenish idempotency key is scoped by actor + merchant + sku + quantity.
  let seq = 0;
  const gen = () => `idem-${++seq}`;
  const first = buildReplenishIdempotencyState({
    actorId: 'u1',
    merchantId: 'm1',
    skuId: 'sku1',
    quantity: 5,
    nextIdempotencyKey: gen,
  });
  assert.equal(first.key, 'idem-1');
  const retrySame = buildReplenishIdempotencyState({
    actorId: 'u1',
    merchantId: 'm1',
    skuId: 'sku1',
    quantity: 5,
    prevKey: first.key,
    prevPayload: first.payload,
    nextIdempotencyKey: gen,
  });
  assert.equal(retrySame.key, 'idem-1');
  const switchedMerchant = buildReplenishIdempotencyState({
    actorId: 'u1',
    merchantId: 'm2',
    skuId: 'sku1',
    quantity: 5,
    prevKey: first.key,
    prevPayload: first.payload,
    nextIdempotencyKey: gen,
  });
  assert.equal(switchedMerchant.key, 'idem-2');
});

test('frontend/src contains zero v-html directives', () => {
  const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  const offenders = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (/\.(js|ts|vue|mjs)$/.test(entry)) {
        const text = readFileSync(full, 'utf8');
        if (text.includes('v-html')) offenders.push(full);
      }
    }
  }
  walk(srcRoot);
  assert.deepEqual(offenders, []);
});
