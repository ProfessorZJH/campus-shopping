import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

function extractVueModuleScript(sfcSource, filename) {
  const regex = /<script(?![^>]*\bsetup\b)[^>]*>([\s\S]*?)<\/script>/i;
  const match = regex.exec(sfcSource);
  if (!match) {
    throw new Error(`No module <script> block found in ${filename}`);
  }
  return match[1];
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
      const scriptSource = extractVueModuleScript(raw, filePath);
      const transpiled = ts.transpileModule(scriptSource, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        fileName: filePath + '.ts',
      });
      return {
        format: 'module',
        shortCircuit: true,
        source: transpiled.outputText,
      };
    }
    return nextLoad(url, context);
  },
});

globalThis.window = { __CAMPUS_TEST_DEMO__: false, scrollTo() {} };
globalThis.location = { search: '', hash: '' };
globalThis.Vue = {
  reactive: (value) => value,
};

const {
  GOVERNANCE_WINDOWS,
  buildDemoGovernanceOverview,
  deriveGovernanceActionHints,
  normalizeGovernanceOverview,
  normalizeGovernanceRiskAlert,
  normalizeGovernanceWindowDays,
  resolveGovernanceHealthMeta,
  resolveGovernanceSeverityMeta,
  sanitizeGovernanceTargetRoute,
  sortGovernanceAlerts,
} = await import('../src/components/PlatformGovernancePanel.vue');

const { requestMerchantStateChange, validateMerchantSuspensionReason } =
  await import('../src/components/PlatformMerchantTable.vue');

const {
  categorySubKeywords,
  discoveryMinPriceCent,
  normalizeDiscoveryFloors,
  resolveCampusDaypart,
  resolveCategoryArt,
  resolveStorePhoto,
} = await import('../src/components/HomeDiscoveryBanner.vue');

const { clampSkuQuantity, resolveDefaultSkuId, splitPriceParts } =
  await import('../src/components/HomeProductQuickModal.vue');

test('normalizes PlatformGovernanceOverviewResponseDTO with non-negative bounds and relational invariants', () => {
  const dto = normalizeGovernanceOverview(
    {
      windowDays: 14,
      generatedAt: '2026-12-06T12:00:00Z',
      healthLevel: 'ATTENTION',
      totalMerchants: 3, // 低于 active + suspended 时自动修正为至少 5
      activeMerchants: 4,
      suspendedMerchants: 1,
      pendingApplications: 2,
      totalProducts: 10, // 低于 publishedProducts 时自动修正为至少 18
      publishedProducts: 18,
      openAfterSales: 1, // 低于 platformReviewAfterSales 时自动修正为至少 3
      platformReviewAfterSales: 3,
      failedKnowledgeDocs: -4,
      indexingKnowledgeDocs: '2',
      riskAlerts: [
        {
          code: 'LOW_CODE',
          severity: 'LOW',
          title: '普通提醒',
          count: 5,
          detail: '常规巡检',
          targetRoute: '/admin/products',
        },
        {
          code: 'HIGH_CODE',
          severity: 'HIGH',
          title: '高危积压',
          count: 3,
          detail: '立即处理',
          targetRoute: '#/admin/disputes',
        },
      ],
      actionHints: ['  第一条治理建议  ', '', '   ', '第二条治理建议'],
    },
    7,
  );

  assert.equal(dto.windowDays, 14);
  assert.equal(dto.generatedAt, '2026-12-06T12:00:00Z');
  assert.equal(dto.healthLevel, 'ATTENTION');
  assert.equal(dto.totalMerchants, 5);
  assert.equal(dto.activeMerchants, 4);
  assert.equal(dto.suspendedMerchants, 1);
  assert.equal(dto.pendingApplications, 2);
  assert.equal(dto.totalProducts, 18);
  assert.equal(dto.publishedProducts, 18);
  assert.equal(dto.openAfterSales, 3);
  assert.equal(dto.platformReviewAfterSales, 3);
  assert.equal(dto.failedKnowledgeDocs, 0);
  assert.equal(dto.indexingKnowledgeDocs, 2);
  assert.equal(dto.riskAlerts.length, 2);
  assert.equal(dto.riskAlerts[0].code, 'HIGH_CODE');
  assert.equal(dto.riskAlerts[0].targetRoute, '/admin/disputes');
  assert.deepEqual(dto.actionHints, ['第一条治理建议', '第二条治理建议']);
});

test('falls back safely on null/malformed governance payloads and derives healthLevel + Chinese actionHints', () => {
  const emptyDto = normalizeGovernanceOverview(null, 30);
  assert.equal(emptyDto.windowDays, 30);
  assert.equal(emptyDto.healthLevel, 'HEALTHY');
  assert.equal(resolveGovernanceHealthMeta(emptyDto.healthLevel).label, '健康');
  assert.equal(emptyDto.riskAlerts.length, 0);
  assert.equal(emptyDto.actionHints.length, 1);
  assert.match(emptyDto.actionHints[0], /健康水位/);

  const criticalDerived = normalizeGovernanceOverview({
    healthLevel: 'UNKNOWN_STATE',
    platformReviewAfterSales: 2,
    failedKnowledgeDocs: 1,
    pendingApplications: 1,
  });
  assert.equal(criticalDerived.healthLevel, 'CRITICAL');
  assert.equal(resolveGovernanceHealthMeta(criticalDerived.healthLevel).label, '需紧急处置');
  assert.equal(criticalDerived.actionHints.length, 3);
  assert.match(criticalDerived.actionHints[0], /2 笔争议售后/);
  assert.match(criticalDerived.actionHints[1], /1 篇文档索引失败/);

  const attentionDerived = normalizeGovernanceOverview({
    healthLevel: '',
    suspendedMerchants: 2,
  });
  assert.equal(attentionDerived.healthLevel, 'ATTENTION');
  assert.equal(resolveGovernanceHealthMeta(attentionDerived.healthLevel).label, '关注');
  assert.deepEqual(
    deriveGovernanceActionHints({
      ...attentionDerived,
    }),
    ['当前有 2 家商户处于暂停营业监管状态，可结合整改情况复核经营资格。'],
  );
});

test('sorts governance risk alerts deterministically by severity, count descending, and code ascending', () => {
  const rawList = [
    normalizeGovernanceRiskAlert({ code: 'B_MED', severity: 'MEDIUM', count: 2 }, 0),
    normalizeGovernanceRiskAlert({ code: 'Z_HIGH', severity: 'HIGH', count: 1 }, 1),
    normalizeGovernanceRiskAlert({ code: 'A_LOW', severity: 'UNKNOWN', count: 99 }, 2),
    normalizeGovernanceRiskAlert({ code: 'A_HIGH', severity: 'high', count: 4 }, 3),
    normalizeGovernanceRiskAlert({ code: 'A_MED', severity: 'MEDIUM', count: 2 }, 4),
  ];

  const sorted = sortGovernanceAlerts(rawList);
  assert.deepEqual(
    sorted.map((a) => a.code),
    ['A_HIGH', 'Z_HIGH', 'A_MED', 'B_MED', 'A_LOW'],
  );
  assert.equal(resolveGovernanceSeverityMeta('HIGH').label, '高危');
  assert.equal(resolveGovernanceSeverityMeta('MEDIUM').label, '关注');
  assert.equal(resolveGovernanceSeverityMeta('LOW').label, '提示');
  assert.equal(resolveGovernanceSeverityMeta('CUSTOM').badgeClass, 'tone-info');
});

test('sanitizes governance targetRoute strictly to allowlisted Vue /admin routes', () => {
  assert.equal(sanitizeGovernanceTargetRoute('/admin/disputes'), '/admin/disputes');
  assert.equal(sanitizeGovernanceTargetRoute('/admin/knowledge'), '/admin/knowledge');
  assert.equal(sanitizeGovernanceTargetRoute('/admin/knowledge/debug'), '/admin/knowledge/debug');
  assert.equal(sanitizeGovernanceTargetRoute('/admin/merchants'), '/admin/merchants');
  assert.equal(sanitizeGovernanceTargetRoute('#/admin/applications'), '/admin/applications');
  assert.equal(sanitizeGovernanceTargetRoute('/admin?tab=audit'), '/admin?tab=audit');
  assert.equal(sanitizeGovernanceTargetRoute('/platform'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('/knowledge'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('/admin/nonexistent'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('/account'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('/admin/../merchant'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('https://evil.example/phish'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('//evil.example/path'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('javascript:alert(1)'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute('/admin\n/injected'), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute(''), '/admin');
  assert.equal(sanitizeGovernanceTargetRoute(null), '/admin');

  assert.deepEqual(GOVERNANCE_WINDOWS, [7, 14, 30]);
  assert.equal(normalizeGovernanceWindowDays(14), 14);
  assert.equal(normalizeGovernanceWindowDays('30'), 30);
  assert.equal(normalizeGovernanceWindowDays(999), 7);

  const demo7 = buildDemoGovernanceOverview(7);
  const demo30 = buildDemoGovernanceOverview(30);
  assert.equal(demo7.windowDays, 7);
  assert.equal(demo30.windowDays, 30);
  assert.ok(demo30.openAfterSales > demo7.openAfterSales);
});

test('enforces merchant suspension reason bounds and named confirmation dialog workflow', () => {
  assert.equal(validateMerchantSuspensionReason('').valid, false);
  assert.equal(validateMerchantSuspensionReason('   ').error, '停用原因须为1~500字');
  assert.equal(validateMerchantSuspensionReason('违'.repeat(501)).valid, false);
  assert.deepEqual(validateMerchantSuspensionReason('  证照待年审  '), {
    valid: true,
    reason: '证照待年审',
    error: '',
  });

  const activeMerchant = { merchantId: 'm1', name: '林间文具铺', status: 'ACTIVE' };

  // 1. 取消输入原因：不得继续弹出 confirm
  let confirmCalls = 0;
  const cancelledPrompt = requestMerchantStateChange(activeMerchant, '', {
    prompt: (msg) => {
      assert.match(msg, /林间文具铺/);
      return null;
    },
    confirm: () => {
      confirmCalls += 1;
      return true;
    },
  });
  assert.deepEqual(cancelledPrompt, { confirmed: false });
  assert.equal(confirmCalls, 0);

  // 2. 空白原因：返回校验提示且不触发 confirm
  const emptyReason = requestMerchantStateChange(activeMerchant, '', {
    prompt: () => '   ',
    confirm: () => {
      confirmCalls += 1;
      return true;
    },
  });
  assert.deepEqual(emptyReason, { confirmed: false, validationError: '停用原因须为1~500字' });
  assert.equal(confirmCalls, 0);

  // 3. 完整停用确认：依次触发 prompt -> confirm 并携带商户名与裁剪后原因
  const seenDialogs = [];
  const suspended = requestMerchantStateChange(activeMerchant, '初始备注', {
    prompt: (msg, def) => {
      seenDialogs.push(['prompt', msg, def]);
      return '  违规超范围经营  ';
    },
    confirm: (msg) => {
      seenDialogs.push(['confirm', msg]);
      return true;
    },
  });
  assert.equal(seenDialogs.length, 2);
  assert.match(seenDialogs[0][1], /停用商户“林间文具铺”/);
  assert.equal(seenDialogs[0][2], '初始备注');
  assert.match(seenDialogs[1][1], /确定停用商户“林间文具铺”/);
  assert.deepEqual(suspended, {
    confirmed: true,
    active: false,
    reason: '违规超范围经营',
  });

  // 4. 恢复已暂停商户：不弹 prompt，直接命名确认启用
  const suspendedMerchant = { merchantId: 'm2', name: '鲜果小站', status: 'SUSPENDED' };
  let promptTriggered = false;
  const reactivated = requestMerchantStateChange(suspendedMerchant, '', {
    prompt: () => {
      promptTriggered = true;
      return 'unused';
    },
    confirm: (msg) => {
      assert.match(msg, /确定启用商户“鲜果小站”/);
      return true;
    },
  });
  assert.equal(promptTriggered, false);
  assert.deepEqual(reactivated, {
    confirmed: true,
    active: true,
    reason: '平台管理操作',
  });
});

test('resolves campus dayparts, discovery floors, and safe minimum price fallbacks', () => {
  assert.equal(resolveCampusDaypart(8).code, 'MORNING');
  assert.equal(resolveCampusDaypart(12).code, 'NOON');
  assert.equal(resolveCampusDaypart(16).code, 'AFTERNOON');
  assert.equal(resolveCampusDaypart(22).code, 'NIGHT');
  assert.equal(resolveCampusDaypart(2).code, 'NIGHT');
  assert.equal(resolveCampusDaypart(new Date('2026-12-06T09:30:00')).code, 'MORNING');
  assert.equal(resolveCampusDaypart(-3).code, 'NIGHT'); // -3 mod 24 => 21:00

  assert.equal(
    discoveryMinPriceCent({
      skus: [
        { skuId: 's1', status: 'INACTIVE', available: 10, priceCent: 100 },
        { skuId: 's2', status: 'ACTIVE', available: 0, priceCent: 200 },
        { skuId: 's3', status: 'ACTIVE', available: 5, priceCent: 850 },
        { skuId: 's4', status: 'ACTIVE', available: 3, priceCent: 650 },
      ],
    }),
    650,
  );
  // 全部缺货时回退到最低 ACTIVE 规格价，绝不产生 Infinity
  assert.equal(
    discoveryMinPriceCent({
      skus: [{ skuId: 's1', status: 'ACTIVE', available: 0, priceCent: 1200 }],
    }),
    1200,
  );
  assert.equal(discoveryMinPriceCent({ skus: [] }), 0);
  assert.equal(discoveryMinPriceCent(null), 0);

  const floors = normalizeDiscoveryFloors({
    recommendedProducts: [{ productId: 'p-rec', title: '猜你喜欢商品' }, null, { title: '无ID' }],
    hotProducts: [],
  });
  assert.equal(floors.length, 1);
  assert.equal(floors[0].title, '猜你喜欢');
  assert.equal(floors[0].items.length, 1);
  assert.deepEqual(normalizeDiscoveryFloors(undefined), []);

  assert.equal(categorySubKeywords({ code: 'fruit' }), '草莓杯 · 脐橙');
  assert.equal(categorySubKeywords({ code: 'unknown' }), '现货 · 极速自提');
  assert.equal(resolveCategoryArt({ code: 'drink' }), './images/category-drinks.webp');
  assert.equal(resolveStorePhoto(null, -5).startsWith('./images/store-'), true);
});

test('splits prices, picks default sellable SKU, and clamps modal quantities', () => {
  assert.deepEqual(splitPriceParts(1200), { int: '12', dec: '' });
  assert.deepEqual(splitPriceParts(987), { int: '9', dec: '.87' });
  assert.deepEqual(splitPriceParts(50), { int: '0', dec: '.50' });

  assert.equal(
    resolveDefaultSkuId({
      skus: [
        { skuId: 'inactive-1', specKey: '旧款', priceCent: 500, status: 'INACTIVE', available: 10 },
        { skuId: 'empty-1', specKey: '缺货款', priceCent: 600, status: 'ACTIVE', available: 0 },
        { skuId: 'ok-1', specKey: '现货款', priceCent: 800, status: 'ACTIVE', available: 4 },
      ],
    }),
    'ok-1',
  );
  assert.equal(resolveDefaultSkuId({ skus: [] }), '');

  assert.equal(clampSkuQuantity(5, 3), 3);
  assert.equal(clampSkuQuantity(120, 500), 99);
  assert.equal(clampSkuQuantity(0, 10), 1);
  assert.equal(clampSkuQuantity(3, 0), 1);
});
