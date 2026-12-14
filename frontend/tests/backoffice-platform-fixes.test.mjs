import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerSfcTestHooks } from './sfc-loader.mjs';

registerSfcTestHooks();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_SRC = path.resolve(__dirname, '../src');

globalThis.window = {
  __CAMPUS_TEST_DEMO__: false,
  scrollTo() {},
  location: { pathname: '/', search: '', hash: '' },
  history: { replaceState() {} },
};
globalThis.location = globalThis.window.location;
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
  default: PlatformComp,
  formatCategoryLabel,
  summarizeGmvMetrics,
  resolvePlatformPendingAppCount,
  resolvePlatformDisputedCount,
} = await import('../src/pages/Platform.vue');

const {
  default: MerchantOpsComp,
  summarizeMerchantGmvMetrics,
  resolveMerchantPendingAfterSaleCount,
  resolveMerchantFulfillmentCounts,
} = await import('../src/pages/MerchantOps.vue');

const {
  default: KnowledgeDebugComp,
  formatRetrievalScore,
  formatScoreTypeLabel,
  stripMarkdownPreview,
  canAccessKnowledgeDebug,
} = await import('../src/pages/KnowledgeDebug.vue');

const { default: BackofficeShellComp } = await import('../src/components/BackofficeShell.vue');

test('Platform overview KPI helpers use real paged totals and never fall back disputes to refundedOrders', () => {
  assert.equal(
    resolvePlatformPendingAppCount({
      route: '/admin',
      preview: false,
      applications: [],
      pendingAppTotal: 2,
    }),
    2,
  );

  assert.equal(
    resolvePlatformDisputedCount({
      route: '/admin',
      preview: false,
      aftersales: [],
      disputedTotal: 0,
    }),
    0,
  );
  assert.equal(
    resolvePlatformDisputedCount({
      route: '/admin/disputes',
      preview: false,
      aftersales: [{ id: 'a1', status: 'DISPUTED' }],
      disputedTotal: 15,
    }),
    15,
  );

  const gmv = summarizeGmvMetrics({
    completedAmountCent: 0,
    paidOrders: 3,
    refundedOrders: 1,
    statuses: [
      { status: 'PAID', orderCount: 3, amountCent: 3750 },
      { status: 'COMPLETED', orderCount: 0, amountCent: 0 },
    ],
  });
  assert.equal(gmv.completedAmountCent, 0);
  assert.equal(gmv.completedOrders, 0);
  assert.equal(gmv.paidOrders, 3);
  assert.equal(gmv.paidTotalAmountCent, 3750);
  assert.equal(gmv.hasPendingPaid, true);
});

test('Merchant overview KPI helpers avoid size=5 truncation and never fall back pending aftersales to refundedOrders', () => {
  assert.equal(
    resolveMerchantPendingAfterSaleCount({
      route: '/merchant',
      preview: false,
      afterSales: [],
      overviewPendingAfterSaleTotal: 0,
    }),
    0,
  );
  assert.equal(
    resolveMerchantPendingAfterSaleCount({
      route: '/merchant',
      preview: false,
      afterSales: [],
      overviewPendingAfterSaleTotal: 2,
    }),
    2,
  );

  const fulfillment = resolveMerchantFulfillmentCounts({
    route: '/merchant',
    preview: false,
    hasOverviewCounts: true,
    orders: [
      { status: 'PAID', pickup: { status: 'WAIT_PREP' } },
      { status: 'PAID', pickup: { status: 'READY' } },
    ],
    overviewPaidTotal: 14,
    overviewReadyPickupTotal: 6,
    overviewPendingPaymentTotal: 3,
  });
  assert.deepEqual(fulfillment, {
    pendingPrepCount: 8,
    pendingPickupCount: 6,
    pendingPaymentCount: 3,
  });

  const gmv = summarizeMerchantGmvMetrics({
    completedAmountCent: 1200,
    paidOrders: 4,
    statuses: [
      { status: 'COMPLETED', orderCount: 1, amountCent: 1200 },
      { status: 'PAID', orderCount: 3, amountCent: 3750 },
    ],
  });
  assert.equal(gmv.completedAmountCent, 1200);
  assert.equal(gmv.paidTotalAmountCent, 4950);
  assert.equal(gmv.hasPendingPaid, true);
});

test('KnowledgeDebug formats raw RRF floats to 4 decimals, strips Markdown headings, and enforces RBAC guard', () => {
  assert.equal(formatRetrievalScore(0.01639344262295082), '0.0164');
  assert.equal(formatRetrievalScore('0.5'), '0.5000');
  assert.equal(formatRetrievalScore(null), '0.0000');
  assert.equal(formatRetrievalScore(undefined), '—');
  assert.equal(formatRetrievalScore('not-a-number'), '—');

  assert.equal(formatScoreTypeLabel('RRF'), 'RRF 融合');
  assert.equal(formatScoreTypeLabel('COSINE'), '向量余弦');
  assert.equal(formatScoreTypeLabel('custom_rank'), 'custom_rank');

  assert.equal(
    stripMarkdownPreview('# 校园自提说明\n## 营业时间\n每日 08:00 - 22:00\n### 退款规则 ###'),
    '校园自提说明\n营业时间\n每日 08:00 - 22:00\n退款规则',
  );

  assert.equal(
    canAccessKnowledgeDebug({
      role: 'merchant',
      isPreview: false,
      platformAdmin: false,
      hasKnowledgeRead: false,
    }),
    false,
  );
  assert.equal(
    canAccessKnowledgeDebug({
      role: 'merchant',
      isPreview: false,
      platformAdmin: false,
      hasKnowledgeRead: true,
    }),
    true,
  );
  assert.equal(
    canAccessKnowledgeDebug({
      role: 'admin',
      isPreview: false,
      platformAdmin: false,
      hasKnowledgeRead: true,
    }),
    false,
  );
  assert.equal(
    canAccessKnowledgeDebug({
      role: 'admin',
      isPreview: false,
      platformAdmin: true,
      hasKnowledgeRead: false,
    }),
    true,
  );
});

test('Category code helper maps raw codes cleanly to Chinese display names', () => {
  assert.equal(formatCategoryLabel('food'), '零食食品');
  assert.equal(formatCategoryLabel('fruit'), '生鲜水果');
  assert.equal(formatCategoryLabel('daily'), '日用百货');
  assert.equal(formatCategoryLabel('digital'), '数码配件');
  assert.equal(formatCategoryLabel('stationery'), '学习文具');
  assert.equal(formatCategoryLabel('food', [{ code: 'food', name: '零食' }]), '零食');
  assert.equal(formatCategoryLabel(''), '—');
});

test('MerchantOps has zero leaked 千牛 copy and gates aftersale review strictly on aftersale.review', () => {
  const merchantOpsSource = readFileSync(path.join(FRONTEND_SRC, 'pages/MerchantOps.vue'), 'utf8');
  assert.equal(
    merchantOpsSource.includes('千牛'),
    false,
    'MerchantOps.vue must not contain leaked 千牛 brand copy',
  );
  assert.match(
    MerchantOpsComp.template,
    /v-if="can\('aftersale\.review'\)"/,
    'After-sale decision form must be gated on aftersale.review',
  );
  assert.match(
    MerchantOpsComp.template.replace(/\s+/g, ' '),
    /当前角色仅具备售后查看权限（aftersale\.read），审批退款需要 aftersale\.review 权限/,
    'Read-only aftersale notice must be shown when user lacks aftersale.review',
  );
});

test('Platform, BackofficeShell, KnowledgeDebug, Merchant, AuditLogPanel, and CSS preserve backoffice hardening contracts', () => {
  const platformSource = readFileSync(path.join(FRONTEND_SRC, 'pages/Platform.vue'), 'utf8');
  const merchantSource = readFileSync(path.join(FRONTEND_SRC, 'pages/Merchant.vue'), 'utf8');
  const editPanelSource = readFileSync(
    path.join(FRONTEND_SRC, 'components/MerchantProductEditPanel.vue'),
    'utf8',
  );
  const backofficeCss = readFileSync(path.join(FRONTEND_SRC, 'styles/backoffice.css'), 'utf8');

  assert.match(
    platformSource,
    /size:\s*50/,
    'Platform overview must load 50 merchants for AuditLogPanel',
  );
  assert.match(
    platformSource,
    /history\.replaceState/,
    'Platform overview must sync ?tab= into URL hash',
  );
  assert.equal(
    PlatformComp.template.includes('@change="page = 1; load();"'),
    false,
    'Disputes state select must not fire duplicate @change load',
  );

  assert.match(
    BackofficeShellComp.template,
    /hasAuthorizedMerchant/,
    'BackofficeShell must hide merchant topbar controls when user has 0 authorized merchants',
  );
  assert.match(
    BackofficeShellComp.template,
    /visibleAdminNav/,
    'BackofficeShell must gate admin navigation on platformAdmin',
  );
  assert.match(
    KnowledgeDebugComp.template,
    /v-else-if="!canRead"/,
    'KnowledgeDebug must render access-denied card when unauthorized',
  );

  assert.match(
    merchantSource,
    /上架商品/,
    'Merchant product table must surface quick publish action',
  );
  assert.match(
    editPanelSource,
    /inspector-quick-publish/,
    'Product inspector header must surface quick publish action',
  );
  assert.match(
    backofficeCss,
    /\.gov-kpi-grid\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/,
  );
  assert.match(backofficeCss, /\.ops-toolbar\s+\.audit-scope-select/);
  assert.match(backofficeCss, /\.kb-doc-actions\s+button\s*\{\s*width:\s*36px;\s*height:\s*36px;/);
});
