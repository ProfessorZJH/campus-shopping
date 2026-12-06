package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.cases.merchant.IMerchantInsightsCase;
import cn.bugstack.ai.cases.merchant.impl.MerchantInsightsCaseImpl;
import cn.bugstack.ai.cases.merchant.model.MerchantInsightsSnapshot;
import cn.bugstack.ai.domain.catalog.model.aggregate.ProductAggregate;
import cn.bugstack.ai.domain.catalog.model.entity.ProductSkuEntity;
import cn.bugstack.ai.domain.catalog.service.ICatalogReadService;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.OperationsStatisticsVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.trigger.http.ApiProtocolExceptionResolver;
import cn.bugstack.ai.trigger.http.MerchantInsightsController;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * 覆盖商户经营洞察只读用例与 HTTP 契约：
 * 1. 真实 AccessServiceImpl 的 RBAC 实时隔离（平台管理员/店主/持 dashboard.read 定制店员放行，无权限店员/已撤销/跨商户拒绝）；
 * 2. 参数窗口边界（days 1..30）校验；
 * 3. 健康状态（ACTION_REQUIRED / WATCH / HEALTHY）、补货紧急度与 Top 10 排序确定性计算；
 * 4. 空门店零订单零 SKU 边界无 NPE；
 * 5. Controller JSON 响应字段与 api_response_rules.py 契约完全一致。
 */
class MerchantInsightsCaseTest {

    private static final Instant FIXED_NOW = Instant.parse("2026-11-15T10:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);

    private static MerchantVO activeMerchant(String id, String name) {
        return new MerchantVO(id, "app-1", name, "drink", "ACTIVE", "store-1", name + "一店", "图书馆东门", "校园饮品店", "08:00-22:00", "");
    }

    private static OperationsStatisticsVO emptyStats(Instant start, Instant end) {
        return new OperationsStatisticsVO(start, end, "Asia/Shanghai", end, 0, 0, 0, 0, List.of(), List.of(), List.of());
    }

    private static ProductAggregate publishedProduct(String productId, String merchantId, String title, List<ProductSkuEntity> skus) {
        return new ProductAggregate(productId, merchantId, "store-1", title, "校园自提商品", "drink", "", "PUBLISHED", 0, skus);
    }

    private static OrderAggregate order(String id, String merchantId, String status, Instant createdAt, List<OrderItemEntity> items) {
        return new OrderAggregate(id, "buyer-1", merchantId, "store-1", items, status, createdAt.plusSeconds(900), createdAt);
    }

    private static void stubEmptyStoreData(
        String merchantId,
        IMerchantService merchants,
        ICatalogReadService catalog,
        IInventoryService inventory,
        IOrderQueryService orders,
        IAfterSaleQueryService afterSales
    ) {
        when(merchants.find(merchantId)).thenReturn(activeMerchant(merchantId, "轻舟校园便利店"));
        when(orders.operationsStatistics(eq(merchantId), any(), any(), any(), eq("Asia/Shanghai"))).thenAnswer(inv ->
            emptyStats(inv.getArgument(1), inv.getArgument(2))
        );
        when(orders.countOrdersByPickupState(isNull(), eq(merchantId), eq("PAID"), eq(""), anyString())).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), eq(merchantId), anyString())).thenReturn(0L);
        when(catalog.searchManaged(eq(merchantId), eq(""), isNull(), eq("PUBLISHED"), eq(1), eq(100))).thenReturn(List.of());
        when(inventory.stocks(anyList())).thenReturn(List.of());
    }

    @Test
    void enforcesRealRbacIsolationAcrossRolesRevokedAndCrossMerchantCallers() {
        IAccessRepository accessRepo = mock(IAccessRepository.class);
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAccessService realAccess = new AccessServiceImpl(accessRepo, roleRepo, accounts, FIXED_CLOCK);

        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);

        stubEmptyStoreData("m-target", merchants, catalog, inventory, orders, afterSales);

        // 1. 平台管理员（激活）
        when(accessRepo.isAdmin("admin-1")).thenReturn(true);
        // 2. 平台管理员（已停用）
        when(accessRepo.isAdmin("admin-disabled")).thenReturn(true);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("admin-disabled");
        // 3. 目标商户 Owner
        when(accessRepo.member("owner-1", "m-target", false)).thenReturn(new MembershipVO("m-target", "owner-1", "OWNER", "ACTIVE"));
        // 4. 拥有 dashboard.read 的定制角色店员
        when(accessRepo.member("analyst-clerk", "m-target", false)).thenReturn(new MembershipVO("m-target", "analyst-clerk", "ANALYST", "ACTIVE"));
        when(roleRepo.customPermissions("m-target", "ANALYST")).thenReturn(Set.of("order.read", "dashboard.read"));
        // 5. 默认 CLERK（不具备 dashboard.read）
        when(accessRepo.member("plain-clerk", "m-target", false)).thenReturn(new MembershipVO("m-target", "plain-clerk", "CLERK", "ACTIVE"));
        // 5b. 定制角色店员（仅有 order.read，无 dashboard.read）
        when(accessRepo.member("order-only-clerk", "m-target", false)).thenReturn(new MembershipVO("m-target", "order-only-clerk", "ORDER_ONLY", "ACTIVE"));
        when(roleRepo.customPermissions("m-target", "ORDER_ONLY")).thenReturn(Set.of("order.read", "product.read"));
        // 6. 已撤销店员
        when(accessRepo.member("revoked-clerk", "m-target", false)).thenReturn(new MembershipVO("m-target", "revoked-clerk", "OWNER", "REVOKED"));
        // 7. 跨商户店主（仅在 m-other 有效，在 m-target 无成员关系）
        when(accessRepo.member("other-owner", "m-other", false)).thenReturn(new MembershipVO("m-other", "other-owner", "OWNER", "ACTIVE"));
        when(accessRepo.member("other-owner", "m-target", false)).thenReturn(null);

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(realAccess, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);

        // 允许：平台管理员 / 店主 / 具备 dashboard.read 权限的定制店员
        assertEquals("m-target", useCase.insights("admin-1", "m-target", 7).merchantId());
        assertEquals("m-target", useCase.insights("owner-1", "m-target", 7).merchantId());
        assertEquals("m-target", useCase.insights("analyst-clerk", "m-target", 7).merchantId());

        // 空/空白调用方 -> AUTH_UNAUTHENTICATED (A0004)，且不触发任何仓储读取
        clearInvocations(accessRepo, merchants, catalog, inventory, orders, afterSales);
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> useCase.insights(null, "m-target", 7)).getCode());
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), assertThrows(AppException.class, () -> useCase.insights("   ", "m-target", 7)).getCode());
        verifyNoInteractions(accessRepo, merchants, catalog, inventory, orders, afterSales);

        // 停用管理员 -> A0003
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> useCase.insights("admin-disabled", "m-target", 7)).getCode()
        );

        // 拒绝：无 dashboard.read 的默认店员 / 无 dashboard.read 定制店员 / 已撤销成员 / 跨商户用户 / 非成员 -> AUTH_FORBIDDEN (A0006)
        for (String deniedActor : List.of("plain-clerk", "order-only-clerk", "revoked-clerk", "other-owner", "stranger-u")) {
            clearInvocations(merchants, catalog, inventory, orders, afterSales);
            AppException ex = assertThrows(AppException.class, () -> useCase.insights(deniedActor, "m-target", 7), "应拒绝未授权调用方：" + deniedActor);
            assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), ex.getCode(), "错误码应为 AUTH_FORBIDDEN(A0006)：" + deniedActor);
            // 即使同时携带非法 days 参数，也必须先返回权限拒绝而非参数错误
            AppException invalidDaysEx = assertThrows(AppException.class, () -> useCase.insights(deniedActor, "m-target", 999));
            assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), invalidDaysEx.getCode());
            verifyNoInteractions(merchants, catalog, inventory, orders, afterSales);
        }
    }

    @Test
    void rejectsInvalidWindowDaysAndBlankMerchantIdWithIllegalParameter() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        stubEmptyStoreData("m-1", merchants, catalog, inventory, orders, afterSales);

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);

        assertEquals("0002", assertThrows(AppException.class, () -> useCase.insights("owner-1", "m-1", 0)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> useCase.insights("owner-1", "m-1", -5)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> useCase.insights("owner-1", "m-1", 31)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> useCase.insights("owner-1", "   ", 7)).getCode());

        // 合法上下界 1 和 30 均可正常计算
        assertEquals(1, useCase.insights("owner-1", "m-1", 1).windowDays());
        assertEquals(30, useCase.insights("owner-1", "m-1", 30).windowDays());
    }

    @Test
    void computesExactRestockUrgencyDaysOfCoverAndActionRequiredStatus() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);

        when(merchants.find("m-1")).thenReturn(activeMerchant("m-1", "一食堂咖啡吧"));
        Instant windowStart = FIXED_NOW.atZone(java.time.ZoneId.of("Asia/Shanghai")).minusDays(7).toInstant();
        when(orders.operationsStatistics("m-1", windowStart, FIXED_NOW, FIXED_NOW, "Asia/Shanghai")).thenReturn(
            new OperationsStatisticsVO(
                windowStart,
                FIXED_NOW,
                "Asia/Shanghai",
                FIXED_NOW,
                14,
                11,
                2,
                25800,
                List.of(),
                List.of(
                    new OperationsStatisticsVO.Status("COMPLETED", 8, 25800),
                    new OperationsStatisticsVO.Status("PAID", 1, 1800),
                    new OperationsStatisticsVO.Status("REFUNDED", 2, 3600),
                    new OperationsStatisticsVO.Status("CANCELED", 3, 5400)
                ),
                List.of()
            )
        );
        when(orders.countOrdersByPickupState(null, "m-1", "PAID", "", "WAIT_PREP")).thenReturn(2L);
        when(orders.countOrdersByPickupState(null, "m-1", "PAID", "", "PREPARING")).thenReturn(1L);
        when(orders.countOrdersByPickupState(null, "m-1", "PAID", "", "READY")).thenReturn(4L);
        when(afterSales.countAfterSales(null, "m-1", "REQUESTED")).thenReturn(2L);
        when(afterSales.countAfterSales(null, "m-1", "DISPUTED")).thenReturn(1L);

        ProductAggregate coffee = publishedProduct(
            "p-1",
            "m-1",
            "生椰拿铁",
            List.of(
                new ProductSkuEntity("sku-zero-hot", "冰大杯", 1500, "ACTIVE", 0),
                new ProductSkuEntity("sku-zero-cold", "热大杯", 1500, "ACTIVE", 0),
                new ProductSkuEntity("sku-low-cover", "燕麦奶", 1800, "ACTIVE", 0),
                new ProductSkuEntity("sku-healthy", "挂耳礼盒", 4900, "ACTIVE", 0),
                new ProductSkuEntity("sku-inactive", "停售限定", 2000, "INACTIVE", 0)
            )
        );
        when(catalog.searchManaged("m-1", "", null, "PUBLISHED", 1, 100)).thenReturn(List.of(coffee));
        when(inventory.stocks(anyList())).thenReturn(
            List.of(
                new StockVO("m-1", "store-1", "sku-zero-hot", 3, 3, 1), // available = 0
                new StockVO("m-1", "store-1", "sku-zero-cold", 0, 0, 1), // available = 0, sold = 0
                new StockVO("m-1", "store-1", "sku-low-cover", 14, 0, 1), // available = 14, sold = 35 in 7d -> 2.8d cover -> LOW
                new StockVO("m-1", "store-1", "sku-healthy", 80, 5, 1) // available = 75 -> healthy, no alert
            )
        );

        Instant withinWindow = FIXED_NOW.minusSeconds(3600);
        when(orders.orders(null, "m-1", null, 1, 100, "", windowStart)).thenReturn(
            List.of(
                order(
                    "o-1",
                    "m-1",
                    "COMPLETED",
                    withinWindow,
                    List.of(
                        new OrderItemEntity("sku-zero-hot", "生椰拿铁", "冰大杯", 1500, 21),
                        new OrderItemEntity("sku-low-cover", "生椰拿铁", "燕麦奶", 1800, 35)
                    )
                ),
                // 已退款与已取消订单不应计入有效补货需求销量
                order("o-refunded", "m-1", "REFUNDED", withinWindow, List.of(new OrderItemEntity("sku-zero-cold", "生椰拿铁", "热大杯", 1500, 50))),
                order("o-canceled", "m-1", "CANCELED", withinWindow, List.of(new OrderItemEntity("sku-zero-cold", "生椰拿铁", "热大杯", 1500, 50)))
            )
        );

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);
        MerchantInsightsSnapshot snap = useCase.insights("owner-1", "m-1", 7);

        assertEquals("m-1", snap.merchantId());
        assertEquals("一食堂咖啡吧", snap.merchantName());
        assertEquals(7, snap.windowDays());
        assertEquals(FIXED_NOW, snap.generatedAt());
        assertEquals("ACTION_REQUIRED", snap.healthStatus());
        assertEquals(14L, snap.totalOrders());
        assertEquals(11L, snap.paidOrders());
        assertEquals(8L, snap.completedOrders());
        assertEquals(2L, snap.refundedOrders());
        assertEquals(0.1818, snap.refundRate(), 1e-6);
        assertEquals(25800L, snap.completedAmountCent());
        assertEquals(3L, snap.pendingPickupCount());
        assertEquals(4L, snap.readyPickupCount());
        assertEquals(3L, snap.openAfterSaleCount());
        assertEquals(4, snap.activeSkuCount()); // 不含 INACTIVE 规格
        assertEquals(2, snap.zeroStockSkuCount());
        assertEquals(0, snap.lowStockSkuCount());

        // 告警排序：CRITICAL(sku-zero-hot 0天可售) -> CRITICAL(sku-zero-cold 无近期销量) -> LOW(sku-low-cover 2.8天)
        assertEquals(3, snap.restockAlerts().size());
        MerchantInsightsSnapshot.RestockAlert first = snap.restockAlerts().get(0);
        assertEquals("sku-zero-hot", first.skuId());
        assertEquals(0L, first.available());
        assertEquals(21L, first.recentSoldQuantity());
        assertEquals(0.0, first.estimatedDaysOfCover(), 1e-6);
        assertEquals(21L, first.suggestedRestockQuantity());
        assertEquals("CRITICAL", first.urgency());

        MerchantInsightsSnapshot.RestockAlert second = snap.restockAlerts().get(1);
        assertEquals("sku-zero-cold", second.skuId());
        assertEquals(0L, second.available());
        assertEquals(0L, second.recentSoldQuantity());
        assertNull(second.estimatedDaysOfCover());
        assertEquals(10L, second.suggestedRestockQuantity()); // 零库存无销量时最低补货 10 件
        assertEquals("CRITICAL", second.urgency());

        MerchantInsightsSnapshot.RestockAlert third = snap.restockAlerts().get(2);
        assertEquals("sku-low-cover", third.skuId());
        assertEquals(14L, third.available());
        assertEquals(35L, third.recentSoldQuantity());
        assertEquals(2.8, third.estimatedDaysOfCover(), 1e-6);
        assertEquals(21L, third.suggestedRestockQuantity()); // 目标 7 天 = 35，减当前 14 = 21
        assertEquals("LOW", third.urgency());

        assertTrue(
            snap
                .actionHints()
                .stream()
                .anyMatch(h -> h.contains("有 2 个在售规格已售罄"))
        );
        assertTrue(
            snap
                .actionHints()
                .stream()
                .anyMatch(h -> h.contains("近 7 日退款率 18.2%"))
        );
        assertTrue(
            snap
                .actionHints()
                .stream()
                .anyMatch(h -> h.contains("3 笔待处理或争议售后单"))
        );
    }

    @Test
    void classifiesWatchAndHealthyAndCapsRestockAlertsAtTopTen() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);

        when(merchants.find("m-watch")).thenReturn(activeMerchant("m-watch", "文具驿站"));
        when(orders.operationsStatistics(eq("m-watch"), any(), any(), any(), eq("Asia/Shanghai"))).thenAnswer(inv ->
            new OperationsStatisticsVO(
                inv.getArgument(1),
                inv.getArgument(2),
                "Asia/Shanghai",
                inv.getArgument(2),
                10,
                10,
                1,
                9000,
                List.of(),
                List.of(),
                List.of()
            )
        );
        when(orders.countOrdersByPickupState(isNull(), eq("m-watch"), eq("PAID"), eq(""), anyString())).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), eq("m-watch"), anyString())).thenReturn(0L);

        // 构造 12 个低库存（1..10）SKU，验证 Top 10 截断与 WATCH 健康态（退款率 10% + 低库存，无 0 库存）
        List<ProductSkuEntity> skus = new ArrayList<>();
        List<StockVO> stocks = new ArrayList<>();
        for (int i = 1; i <= 12; i++) {
            String skuId = String.format("sku-%02d", i);
            skus.add(new ProductSkuEntity(skuId, "规格-" + i, 500, "ACTIVE", 0));
            stocks.add(new StockVO("m-watch", "store-1", skuId, Math.min(10, i), 0, 0));
        }
        when(catalog.searchManaged("m-watch", "", null, "PUBLISHED", 1, 100)).thenReturn(List.of(publishedProduct("p-w", "m-watch", "中性笔", skus)));
        when(inventory.stocks(anyList())).thenReturn(stocks);
        when(orders.orders(isNull(), eq("m-watch"), isNull(), eq(1), eq(100), eq(""), any())).thenReturn(List.of());

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);
        MerchantInsightsSnapshot watchSnap = useCase.insights("owner-1", "m-watch", 7);

        assertEquals("WATCH", watchSnap.healthStatus());
        assertEquals(0, watchSnap.zeroStockSkuCount());
        assertEquals(12, watchSnap.lowStockSkuCount());
        assertEquals(10, watchSnap.restockAlerts().size());
        assertEquals("sku-01", watchSnap.restockAlerts().get(0).skuId());
        assertEquals(1L, watchSnap.restockAlerts().get(0).available());
        assertEquals("LOW", watchSnap.restockAlerts().get(0).urgency());
        assertEquals(0.1, watchSnap.refundRate(), 1e-6);

        // 构造全部健康指标（库存充足、无售后积压、低退款率 5%） -> HEALTHY
        when(merchants.find("m-healthy")).thenReturn(activeMerchant("m-healthy", "校园水果社"));
        when(orders.operationsStatistics(eq("m-healthy"), any(), any(), any(), eq("Asia/Shanghai"))).thenAnswer(inv ->
            new OperationsStatisticsVO(
                inv.getArgument(1),
                inv.getArgument(2),
                "Asia/Shanghai",
                inv.getArgument(2),
                20,
                20,
                1,
                30000,
                List.of(),
                List.of(),
                List.of()
            )
        );
        when(orders.countOrdersByPickupState(isNull(), eq("m-healthy"), eq("PAID"), eq(""), anyString())).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), eq("m-healthy"), anyString())).thenReturn(0L);
        when(catalog.searchManaged("m-healthy", "", null, "PUBLISHED", 1, 100)).thenReturn(
            List.of(publishedProduct("p-h", "m-healthy", "阳光玫瑰", List.of(new ProductSkuEntity("sku-h1", "500g", 2500, "ACTIVE", 0))))
        );
        when(inventory.stocks(anyList())).thenReturn(List.of(new StockVO("m-healthy", "store-1", "sku-h1", 60, 0, 0)));
        when(orders.orders(isNull(), eq("m-healthy"), isNull(), eq(1), eq(100), eq(""), any())).thenReturn(List.of());

        MerchantInsightsSnapshot healthySnap = useCase.insights("owner-1", "m-healthy", 7);
        assertEquals("HEALTHY", healthySnap.healthStatus());
        assertTrue(healthySnap.restockAlerts().isEmpty());
        assertEquals(0.05, healthySnap.refundRate(), 1e-6);
    }

    @Test
    void returnsCleanHealthySnapshotForEmptyNewStoreWithZeroNpes() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);
        stubEmptyStoreData("m-new", merchants, catalog, inventory, orders, afterSales);

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);
        MerchantInsightsSnapshot snap = useCase.insights("owner-new", "m-new", 7);

        assertEquals("m-new", snap.merchantId());
        assertEquals("轻舟校园便利店", snap.merchantName());
        assertEquals("HEALTHY", snap.healthStatus());
        assertEquals(0L, snap.totalOrders());
        assertEquals(0L, snap.paidOrders());
        assertEquals(0L, snap.completedOrders());
        assertEquals(0L, snap.refundedOrders());
        assertNull(snap.refundRate());
        assertEquals(0L, snap.completedAmountCent());
        assertEquals(0L, snap.pendingPickupCount());
        assertEquals(0L, snap.readyPickupCount());
        assertEquals(0L, snap.openAfterSaleCount());
        assertEquals(0, snap.activeSkuCount());
        assertEquals(0, snap.zeroStockSkuCount());
        assertEquals(0, snap.lowStockSkuCount());
        assertTrue(snap.restockAlerts().isEmpty());
        assertFalse(snap.actionHints().isEmpty());
        verifyNoInteractions(inventory);
    }

    @Test
    void enforcesHalfOpenTimeWindowAndDefensiveTenantAndNullGuards() {
        IAccessService access = mock(IAccessService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        ICatalogReadService catalog = mock(ICatalogReadService.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IOrderQueryService orders = mock(IOrderQueryService.class);
        IAfterSaleQueryService afterSales = mock(IAfterSaleQueryService.class);

        when(merchants.find("m-1")).thenReturn(activeMerchant("m-1", "边界测试店"));
        Instant windowStart = FIXED_NOW.atZone(java.time.ZoneId.of("Asia/Shanghai")).minusDays(7).toInstant();
        // stats 返回 null 时不应 NPE，且 refundRate 保持 null
        when(orders.operationsStatistics("m-1", windowStart, FIXED_NOW, FIXED_NOW, "Asia/Shanghai")).thenReturn(null);
        when(orders.countOrdersByPickupState(isNull(), eq("m-1"), eq("PAID"), eq(""), anyString())).thenReturn(0L);
        when(afterSales.countAfterSales(isNull(), eq("m-1"), anyString())).thenReturn(0L);

        ProductAggregate ownProduct = publishedProduct("p-1", "m-1", "矿泉水", List.of(new ProductSkuEntity("sku-1", "550ml", 200, "ACTIVE", 0)));
        ProductAggregate alienProduct = publishedProduct("p-alien", "m-other", "他店商品", List.of(new ProductSkuEntity("sku-alien", "1L", 500, "ACTIVE", 0)));
        // 含重复商品与跨商户脏数据，验证去重与商户纵深隔离
        when(catalog.searchManaged("m-1", "", null, "PUBLISHED", 1, 100)).thenReturn(List.of(ownProduct, ownProduct, alienProduct));
        // 含他店同名 SKU 脏库存行，验证只采信 m-1 自身库存
        when(inventory.stocks(anyList())).thenReturn(
            List.of(new StockVO("m-1", "store-1", "sku-1", 10, 0, 0), new StockVO("m-other", "store-2", "sku-1", 999, 0, 0))
        );

        OrderAggregate atWindowStart = order("o-start", "m-1", "PAID", windowStart, List.of(new OrderItemEntity("sku-1", "矿泉水", "550ml", 200, 14)));
        OrderAggregate atExactEnd = order("o-end", "m-1", "COMPLETED", FIXED_NOW, List.of(new OrderItemEntity("sku-1", "矿泉水", "550ml", 200, 70)));
        OrderAggregate alienOrder = order(
            "o-alien",
            "m-other",
            "COMPLETED",
            FIXED_NOW.minusSeconds(60),
            List.of(new OrderItemEntity("sku-1", "矿泉水", "550ml", 200, 50))
        );
        when(orders.orders(null, "m-1", null, 1, 100, "", windowStart)).thenReturn(List.of(atWindowStart, atWindowStart, atExactEnd, alienOrder));

        MerchantInsightsCaseImpl useCase = new MerchantInsightsCaseImpl(access, merchants, catalog, inventory, orders, afterSales, FIXED_CLOCK);
        MerchantInsightsSnapshot snap = useCase.insights("owner-1", "m-1", 7);

        assertNull(snap.refundRate());
        assertEquals(1, snap.activeSkuCount());
        assertEquals(0, snap.zeroStockSkuCount());
        assertEquals(1, snap.lowStockSkuCount());
        assertEquals(1, snap.restockAlerts().size());
        MerchantInsightsSnapshot.RestockAlert alert = snap.restockAlerts().get(0);
        assertEquals("sku-1", alert.skuId());
        assertEquals(10L, alert.available());
        // 仅计入 [windowStart, generatedAt) 内去重后的本商户订单：o-start(14)，排除 o-end(createdAt==generatedAt) 与 o-alien
        assertEquals(14L, alert.recentSoldQuantity());
        assertEquals(5.0, alert.estimatedDaysOfCover(), 1e-6);
    }

    @Test
    void controllerHttpContractMatchesApiResponseRulesAndHandlesErrors() throws Exception {
        IMerchantInsightsCase insightsCase = mock(IMerchantInsightsCase.class);
        MerchantInsightsController controller = new MerchantInsightsController();
        ReflectionTestUtils.setField(controller, "merchantInsightsCase", insightsCase);

        ObjectMapper mapper = new ObjectMapper();
        mapper.registerModule(new JavaTimeModule());
        mapper.disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        MockMvc mockMvc = MockMvcBuilders.standaloneSetup(controller)
            .setHandlerExceptionResolvers(new ApiProtocolExceptionResolver(mapper))
            .setMessageConverters(new MappingJackson2HttpMessageConverter(mapper))
            .build();

        MerchantInsightsSnapshot snapshot = new MerchantInsightsSnapshot(
            "m-1",
            "校园书店",
            7,
            FIXED_NOW,
            "ACTION_REQUIRED",
            5L,
            0L,
            0L,
            0L,
            null,
            0L,
            1L,
            0L,
            0L,
            1,
            1,
            0,
            List.of(new MerchantInsightsSnapshot.RestockAlert("sku-1", "p-1", "高数习题册", "上册", 0L, 0L, null, 10L, "CRITICAL")),
            List.of("有 1 个在售规格已售罄，建议优先补货")
        );
        when(insightsCase.insights("owner-1", "m-1", 7)).thenReturn(snapshot);
        when(insightsCase.insights("stranger", "m-1", 7)).thenThrow(new AppException(ResponseCode.AUTH_FORBIDDEN));
        when(insightsCase.insights("owner-1", "m-1", 31)).thenThrow(new AppException(ResponseCode.ILLEGAL_PARAMETER));

        Principal owner = () -> "owner-1";
        MvcResult ok = mockMvc
            .perform(get("/api/v1/merchants/m-1/insights").principal(owner))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.merchantId").value("m-1"))
            .andExpect(jsonPath("$.data.windowDays").value(7))
            .andExpect(jsonPath("$.data.healthStatus").value("ACTION_REQUIRED"))
            .andReturn();

        JsonNode root = mapper.readTree(ok.getResponse().getContentAsString());
        JsonNode data = root.get("data");
        Set<String> expectedTopFields = Set.of(
            "merchantId",
            "merchantName",
            "windowDays",
            "generatedAt",
            "healthStatus",
            "totalOrders",
            "paidOrders",
            "completedOrders",
            "refundedOrders",
            "refundRate",
            "completedAmountCent",
            "pendingPickupCount",
            "readyPickupCount",
            "openAfterSaleCount",
            "activeSkuCount",
            "zeroStockSkuCount",
            "lowStockSkuCount",
            "restockAlerts",
            "actionHints"
        );
        Set<String> actualTopFields = new java.util.HashSet<>();
        data.fieldNames().forEachRemaining(actualTopFields::add);
        assertEquals(expectedTopFields, actualTopFields, "MerchantInsightsResponseDTO 字段集合必须与 api_response_rules.py 完全一致");
        assertTrue(data.get("refundRate").isNull());

        JsonNode alert = data.get("restockAlerts").get(0);
        Set<String> expectedAlertFields = Set.of(
            "skuId",
            "productId",
            "productTitle",
            "specKey",
            "available",
            "recentSoldQuantity",
            "estimatedDaysOfCover",
            "suggestedRestockQuantity",
            "urgency"
        );
        Set<String> actualAlertFields = new java.util.HashSet<>();
        alert.fieldNames().forEachRemaining(actualAlertFields::add);
        assertEquals(expectedAlertFields, actualAlertFields, "RestockAlertResponseDTO 字段集合必须与 api_response_rules.py 完全一致");
        assertTrue(alert.get("estimatedDaysOfCover").isNull());

        // 权限拒绝 -> A0006, data=null
        mockMvc
            .perform(get("/api/v1/merchants/m-1/insights").principal(() -> "stranger"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 非法窗口参数 -> 0002, data=null
        mockMvc
            .perform(get("/api/v1/merchants/m-1/insights").param("days", "31").principal(owner))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 未登录（无 Principal）-> A0004, data=null
        mockMvc
            .perform(get("/api/v1/merchants/m-1/insights"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());

        // 非整数 days 查询参数 -> HTTP 400 + 0002, data=null
        mockMvc
            .perform(get("/api/v1/merchants/m-1/insights").param("days", "abc").principal(owner))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()))
            .andExpect(jsonPath("$.data").isEmpty());
    }
}
