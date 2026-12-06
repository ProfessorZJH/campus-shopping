package cn.bugstack.ai.test.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.bugstack.ai.cases.agent.IAgentConsumerReadToolCase;
import cn.bugstack.ai.cases.agent.IAgentToolInvocationCase;
import cn.bugstack.ai.cases.agent.impl.AgentConsumerReadToolCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentRunCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentRuntimeCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentToolInvocationCaseImpl;
import cn.bugstack.ai.cases.agent.model.AgentRuntimeReceipt;
import cn.bugstack.ai.cases.agent.model.AgentToolInvocationCommand;
import cn.bugstack.ai.cases.agent.model.CreateAgentRunCommand;
import cn.bugstack.ai.cases.agent.model.RunAgentCommand;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAgentRuntimePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAgentRunRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOfferItemVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessItemVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentPickupReadinessResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRunStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRunVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeCommandVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStageVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeStatusVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentRuntimeToolCallVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentScopeVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolInvocationResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolInvocationVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolRegistry;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeGateway;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeSignature;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.slf4j.MDC;

/** Agent v1.1 深化加固测试：消费者只读工具隔离、实时事实过滤、幂等落库、网关注入/重试与签名防篡改。 */
class AgentV11DeepHardeningTest {

    private static final Instant NOW = Instant.parse("2026-12-06T10:00:00Z");
    private static final String SERVICE_KEY = "service-key-for-v11-hardening-123456";
    private static final String VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    private final Clock clock = Clock.fixed(NOW, ZoneOffset.UTC);
    private final ObjectMapper mapper = new ObjectMapper();
    private HttpServer server;

    @AfterEach
    void cleanup() {
        MDC.remove("traceparent");
        if (server != null) {
            server.stop(0);
            server = null;
        }
    }

    @Test
    void newConsumerToolsRemainDisabledByDefaultAndRequireConsumerScope() {
        assertFalse(AgentToolRegistry.enabled(AgentToolRegistry.CHECK_PICKUP_READINESS, false));
        assertFalse(AgentToolRegistry.enabled(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS, false));
        assertTrue(AgentToolRegistry.enabled(AgentToolRegistry.CHECK_PICKUP_READINESS, true));
        assertTrue(AgentToolRegistry.enabled(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS, true));
        assertEquals("1.0", AgentToolRegistry.version(AgentToolRegistry.CHECK_PICKUP_READINESS));
        assertEquals("1.0", AgentToolRegistry.version(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS));
        assertFalse(AgentToolRegistry.contains("issue_pickup_token"));
        assertNull(AgentToolRegistry.version("issue_pickup_token"));

        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IAccessService access = mock(IAccessService.class);
        when(repository.activeTurnExpiry("buyer", "conv-1", "turn-1")).thenReturn(NOW.plusSeconds(600));
        when(access.memberships("buyer")).thenReturn(List.of(new MembershipVO("merchant-1", "buyer", "OWNER", "ACTIVE")));

        AgentRunCaseImpl defaultRuns = new AgentRunCaseImpl(repository, mock(IUserAccountService.class), access, clock);
        AppException gatedPickup = assertThrows(AppException.class, () ->
            defaultRuns.create(new CreateAgentRunCommand("buyer", "conv-1", "turn-1", "idem-1", null, Set.of(AgentToolRegistry.CHECK_PICKUP_READINESS)))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), gatedPickup.getCode());

        AppException gatedCompare = assertThrows(AppException.class, () ->
            defaultRuns.create(
                new CreateAgentRunCommand("buyer", "conv-1", "turn-1", "idem-2", null, Set.of(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS))
            )
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), gatedCompare.getCode());

        AgentRunCaseImpl enabledRuns = new AgentRunCaseImpl(repository, mock(IUserAccountService.class), access, clock, true);
        AppException merchantScoped = assertThrows(AppException.class, () ->
            enabledRuns.create(new CreateAgentRunCommand("buyer", "conv-1", "turn-1", "idem-3", "merchant-1", Set.of(AgentToolRegistry.CHECK_PICKUP_READINESS)))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), merchantScoped.getCode());
    }

    @Test
    void checkPickupReadinessReturnsNonSecretQueueCodeAndMapsPickupStatusesWithoutLeakingPinOrToken() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IOrderQueryCase orders = mock(IOrderQueryCase.class);
        String secretCredentialHash = Fingerprints.sha256("raw-secret-token-never-expose");
        String secretPinHash = Fingerprints.sha256("654321");

        OrderReadModel readyOrder = orderReadModel(
            "order-ready",
            "buyer-1",
            "PAID",
            "一食堂自提点",
            "南门一楼102窗口",
            new PickupVO(
                "pick-1",
                "order-ready",
                "merchant-1",
                "store-1",
                "buyer-1",
                "READY",
                secretCredentialHash,
                NOW.plusSeconds(900),
                "A108",
                secretPinHash
            )
        );
        OrderReadModel preparingOrder = orderReadModel(
            "order-prep",
            "buyer-1",
            "PAID",
            "二食堂咖啡吧",
            "二楼东侧",
            new PickupVO("pick-2", "order-prep", "merchant-2", "store-2", "buyer-1", "WAIT_PREP", null, null, "B021", null)
        );
        OrderReadModel pickedUpOrder = orderReadModel(
            "order-done",
            "buyer-1",
            "COMPLETED",
            "一食堂自提点",
            "南门一楼102窗口",
            new PickupVO(
                "pick-3",
                "order-done",
                "merchant-1",
                "store-1",
                "buyer-1",
                "COMPLETED",
                secretCredentialHash,
                NOW.minusSeconds(60),
                "A099",
                secretPinHash
            )
        );

        when(orders.detail("buyer-1", "order-ready")).thenReturn(readyOrder);
        when(orders.detail("buyer-1", "order-done")).thenReturn(pickedUpOrder);
        when(orders.mine("buyer-1", "PAID", 1, 5)).thenReturn(new OrderPage(List.of(readyOrder, preparingOrder), 2));

        AgentConsumerReadToolCaseImpl consumer = consumerCase(
            accounts,
            orders,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class)
        );

        AgentPickupReadinessResultVO single = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-ready", 5));
        assertEquals(1, single.items().size());
        var readyItem = single.items().get(0);
        assertEquals("order-ready", readyItem.orderId());
        assertEquals("PAID", readyItem.orderStatus());
        assertEquals("READY", readyItem.pickupStatus());
        assertTrue(readyItem.readyForPickup());
        assertEquals("一食堂自提点", readyItem.pickupStoreName());
        assertEquals("南门一楼102窗口", readyItem.pickupLocation());
        assertEquals("A108", readyItem.pickupQueueCode());

        // 校验透传给 Runtime 的载荷不含任何动态 PIN、原始令牌或哈希字段。
        Map<String, Object> runtimePayload = AgentToolInvocationResultVO.pickupReadiness(single).runtimePayload();
        String serialized = runtimePayload.toString();
        assertFalse(serialized.contains(secretCredentialHash));
        assertFalse(serialized.contains(secretPinHash));
        assertFalse(serialized.contains("654321"));
        assertFalse(serialized.contains("raw-secret-token"));
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> payloadItems = (List<Map<String, Object>>) runtimePayload.get("items");
        assertEquals(
            Set.of(
                "orderId",
                "orderStatus",
                "pickupStatus",
                "readyForPickup",
                "pickupStoreName",
                "pickupLocation",
                "pickupSlot",
                "pickupQueueCode",
                "merchantName",
                "createdAt"
            ),
            payloadItems.get(0).keySet()
        );

        AgentPickupReadinessResultVO picked = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-done", 1));
        assertEquals("PICKED_UP", picked.items().get(0).pickupStatus());
        assertFalse(picked.items().get(0).readyForPickup());

        AgentPickupReadinessResultVO latest = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO(null, 5));
        assertNull(latest.orderId());
        assertEquals(2, latest.items().size());
        assertEquals("READY", latest.items().get(0).pickupStatus());
        assertEquals("PREPARING", latest.items().get(1).pickupStatus());
        assertEquals("B021", latest.items().get(1).pickupQueueCode());
        verify(orders).mine("buyer-1", "PAID", 1, 5);
    }

    @Test
    void checkPickupReadinessEnforcesStrictCrossUserOrderAndPickupIsolation() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IOrderQueryCase orders = mock(IOrderQueryCase.class);
        AgentConsumerReadToolCaseImpl consumer = consumerCase(
            accounts,
            orders,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class)
        );

        // 即使调用方兼任管理员/商户导致 orders.detail 返回他人订单，消费者工具也必须以 AUTH_FORBIDDEN 拒绝。
        OrderReadModel otherBuyersOrder = orderReadModel(
            "order-victim",
            "victim-buyer",
            "PAID",
            "一食堂自提点",
            "南门一楼",
            new PickupVO("pick-v", "order-victim", "merchant-1", "store-1", "victim-buyer", "READY", null, null, "V001", null)
        );
        when(orders.detail("dual-role-actor", "order-victim")).thenReturn(otherBuyersOrder);
        AppException crossDetail = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("dual-role-actor", new AgentPickupReadinessRequestVO("order-victim", 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossDetail.getCode());

        // 列表查询若混入非本人买家订单，同样严格阻断。
        when(orders.mine("buyer-1", "PAID", 1, 5)).thenReturn(new OrderPage(List.of(otherBuyersOrder), 1));
        AppException crossMine = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO(null, 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossMine.getCode());

        // 订单归属正确但关联自提记录归属他人时，必须阻断防越权泄露。
        OrderReadModel mismatchedPickup = orderReadModel(
            "order-1",
            "buyer-1",
            "PAID",
            "一食堂自提点",
            "南门一楼",
            new PickupVO("pick-bad", "order-1", "merchant-1", "store-1", "other-buyer", "READY", null, null, "X999", null)
        );
        when(orders.detail("buyer-1", "order-1")).thenReturn(mismatchedPickup);
        AppException crossPickup = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-1", 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossPickup.getCode());

        // 已取消/已退款订单即便存在陈旧 READY 自提记录，也不得误报为 readyForPickup=true。
        OrderReadModel canceledWithStalePickup = orderReadModel(
            "order-canceled",
            "buyer-1",
            "CANCELED",
            "一食堂自提点",
            "南门一楼",
            new PickupVO("pick-stale", "order-canceled", "merchant-1", "store-1", "buyer-1", "READY", null, null, "C001", null)
        );
        when(orders.detail("buyer-1", "order-canceled")).thenReturn(canceledWithStalePickup);
        AgentPickupReadinessResultVO canceledResult = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-canceled", 5));
        assertEquals("CANCELED", canceledResult.items().get(0).pickupStatus());
        assertFalse(canceledResult.items().get(0).readyForPickup());

        // 单笔查询返回与请求不匹配的订单号时必须阻断。
        OrderReadModel mismatchedOrderId = orderReadModel("order-other", "buyer-1", "PAID", "一食堂自提点", "南门一楼", null);
        when(orders.detail("buyer-1", "order-expected")).thenReturn(mismatchedOrderId);
        assertEquals(
            ResponseCode.STATE_CONFLICT.getCode(),
            assertThrows(AppException.class, () -> consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-expected", 5))).getCode()
        );

        // 非法入参校验：空串、超长 orderId、越界 limit 均被拒绝。
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> new AgentPickupReadinessRequestVO("   ")).getCode());
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> new AgentPickupReadinessRequestVO("o".repeat(65))).getCode()
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> new AgentPickupReadinessRequestVO(null, 0)).getCode());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), assertThrows(AppException.class, () -> new AgentPickupReadinessRequestVO(null, 11)).getCode());
    }

    @Test
    void comparePublicProductOffersFiltersUnpublishedSuspendedInactiveAndZeroStockInRealTime() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IMerchantService merchants = mock(IMerchantService.class);

        List<String> requestedProducts = List.of("prod-1", "prod-2", "prod-3", "prod-4", "prod-5");
        when(catalog.candidateRecallByIds(requestedProducts)).thenReturn(
            List.of(
                new ProductCandidateSnapshot("prod-1", List.of("sku-good-high", "sku-inactive")),
                new ProductCandidateSnapshot("prod-2", List.of("sku-good-low")),
                new ProductCandidateSnapshot("prod-3", List.of("sku-unpublished")),
                new ProductCandidateSnapshot("prod-4", List.of("sku-suspended-merchant")),
                new ProductCandidateSnapshot("prod-5", List.of("sku-zero-stock", "sku-store-mismatch"))
            )
        );
        when(
            catalog.availableOffers(
                List.of("sku-good-high", "sku-inactive", "sku-good-low", "sku-unpublished", "sku-suspended-merchant", "sku-zero-stock", "sku-store-mismatch")
            )
        ).thenReturn(
            List.of(
                offer("sku-good-high", "prod-1", "m-active-1", "s-1", "护眼台灯", "白色 Pro", 4900, 3, "PUBLISHED", "ACTIVE"),
                offer("sku-inactive", "prod-1", "m-active-1", "s-1", "护眼台灯", "旧款停售", 2900, 1, "PUBLISHED", "INACTIVE"),
                offer("sku-good-low", "prod-2", "m-active-2", "s-2", "护眼台灯", "基础款", 3200, 2, "PUBLISHED", "ACTIVE"),
                offer("sku-unpublished", "prod-3", "m-active-1", "s-1", "草稿台灯", "默认", 1900, 1, "UNPUBLISHED", "ACTIVE"),
                offer("sku-suspended-merchant", "prod-4", "m-suspended", "s-4", "停业商户台灯", "默认", 1500, 1, "PUBLISHED", "ACTIVE"),
                offer("sku-zero-stock", "prod-5", "m-active-1", "s-1", "无货台灯", "默认", 1800, 1, "PUBLISHED", "ACTIVE"),
                offer("sku-store-mismatch", "prod-5", "m-active-1", "s-1", "串店库存台灯", "默认", 1700, 1, "PUBLISHED", "ACTIVE")
            )
        );
        when(inventory.stocks(List.of("sku-good-high", "sku-good-low", "sku-suspended-merchant", "sku-zero-stock", "sku-store-mismatch"))).thenReturn(
            List.of(
                new StockVO("m-active-1", "s-1", "sku-good-high", 10, 2, 5),
                new StockVO("m-active-2", "s-2", "sku-good-low", 6, 1, 2),
                new StockVO("m-suspended", "s-4", "sku-suspended-merchant", 20, 0, 1),
                new StockVO("m-active-1", "s-1", "sku-zero-stock", 3, 3, 1),
                new StockVO("m-active-1", "s-other", "sku-store-mismatch", 9, 0, 1)
            )
        );
        when(merchants.findAll(List.of("m-active-1", "m-active-2", "m-suspended"))).thenReturn(
            List.of(
                merchant("m-active-1", "文具旗舰店", "ACTIVE", "s-1", "东区店", "东区生活广场1F"),
                merchant("m-active-2", "校园优选", "ACTIVE", "s-2", "西区店", "西区宿舍楼下"),
                merchant("m-suspended", "已停业店铺", "SUSPENDED", "s-4", "北门分店", "北门外")
            )
        );

        AgentConsumerReadToolCaseImpl consumer = consumerCase(accounts, mock(IOrderQueryCase.class), catalog, inventory, merchants);
        AgentCompareOffersResultVO result = consumer.comparePublicProductOffers("buyer-1", AgentCompareOffersRequestVO.byProducts(requestedProducts));

        assertTrue(result.readOnly());
        assertEquals(2, result.offers().size());
        assertEquals(3200L, result.lowestPriceCent());
        assertEquals(4900L, result.highestPriceCent());

        // 按价格升序排列，且所有商户/门店/实时库存均来自 MySQL 现查。
        var cheapest = result.offers().get(0);
        assertEquals("sku-good-low", cheapest.skuId());
        assertEquals(3200L, cheapest.priceCent());
        assertEquals(5L, cheapest.availableQuantity());
        assertEquals("校园优选", cheapest.merchantName());
        assertEquals("西区店", cheapest.storeName());
        assertEquals("西区宿舍楼下", cheapest.storeLocation());
        assertTrue(cheapest.factVerified());

        var second = result.offers().get(1);
        assertEquals("sku-good-high", second.skuId());
        assertEquals(4900L, second.priceCent());
        assertEquals(8L, second.availableQuantity());
        assertEquals("文具旗舰店", second.merchantName());
    }

    @Test
    void comparePublicProductOffersSupportsSkuIdsEmptyResultsAndRejectsOverLimitInputs() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IMerchantService merchants = mock(IMerchantService.class);

        when(catalog.availableOffers(List.of("sku-only"))).thenReturn(
            List.of(offer("sku-only", "prod-x", "m-1", "s-1", "草稿商品", "默认", 900, 1, "DRAFT", "ACTIVE"))
        );
        AgentConsumerReadToolCaseImpl consumer = consumerCase(accounts, mock(IOrderQueryCase.class), catalog, inventory, merchants);

        AgentCompareOffersResultVO empty = consumer.comparePublicProductOffers("buyer-1", AgentCompareOffersRequestVO.bySkus(List.of("sku-only")));
        assertEquals(List.of(), empty.offers());
        assertNull(empty.lowestPriceCent());
        assertNull(empty.highestPriceCent());
        verify(catalog, never()).candidateRecallByIds(anyList());

        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> new AgentCompareOffersRequestVO(List.of(), List.of())).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.byProducts(List.of("p1", "p2", "p3", "p4", "p5", "p6"))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.byProducts(List.of("p1", "p1", "p1", "p1", "p1", "p1"))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> new AgentCompareOffersRequestVO(List.of("p1", "p2", "p3"), List.of("s1", "s2", "s3"))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.byProducts(Arrays.asList("p1", null))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.bySkus(List.of("s1", "  "))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.bySkus(List.of("s".repeat(65)))).getCode()
        );

        // 商品展开达到 MAX_OFFERS 上限时，显式传入的 skuIds 仍优先保留，不得被静默裁掉。
        List<String> fiftyProductSkus = new java.util.ArrayList<>();
        for (int i = 0; i < 50; i++) fiftyProductSkus.add("prod-sku-" + i);
        when(catalog.candidateRecallByIds(List.of("prod-many"))).thenReturn(List.of(new ProductCandidateSnapshot("prod-many", fiftyProductSkus)));
        when(catalog.availableOffers(anyList())).thenReturn(
            List.of(offer("sku-explicit", "prod-explicit", "m-1", "s-1", "显式指定商品", "默认", 990, 1, "PUBLISHED", "ACTIVE"))
        );
        when(inventory.stocks(List.of("sku-explicit"))).thenReturn(List.of(new StockVO("m-1", "s-1", "sku-explicit", 5, 0, 1)));
        when(merchants.findAll(List.of("m-1"))).thenReturn(List.of(merchant("m-1", "校园优选", "ACTIVE", "s-1", "东区店", "东区1F")));
        AgentCompareOffersResultVO preserved = consumer.comparePublicProductOffers(
            "buyer-1",
            new AgentCompareOffersRequestVO(List.of("prod-many"), List.of("sku-explicit"))
        );
        assertEquals(1, preserved.offers().size());
        assertEquals("sku-explicit", preserved.offers().get(0).skuId());
    }

    @Test
    void toolInvocationRecordsIdempotentEnvelopesForNewToolsAndRejectsUnknownOrConflictingCalls() {
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAgentConsumerReadToolCase consumer = mock(IAgentConsumerReadToolCase.class);
        AgentRunVO run = runningRun(Set.of(AgentToolRegistry.CHECK_PICKUP_READINESS, AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS));
        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), clock, true);

        when(repository.find("run-1")).thenReturn(run);
        when(repository.activeTurnExpiry("buyer", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(600));
        when(repository.claimInvocation(any())).thenReturn(true);
        when(repository.completeInvocationEnvelope(eq("run-1"), anyString(), anyString(), any(), any())).thenReturn(true);

        AgentPickupReadinessResultVO pickupResult = new AgentPickupReadinessResultVO(
            AgentToolRegistry.CHECK_PICKUP_READINESS,
            "1.0",
            true,
            "order-1",
            5,
            List.of(
                new AgentPickupReadinessItemVO(
                    "order-1",
                    "PAID",
                    "READY",
                    true,
                    "东区门店",
                    "东区1F",
                    "IMMEDIATE",
                    "A012",
                    "校园优选",
                    NOW
                )
            )
        );
        when(consumer.checkPickupReadiness(eq("buyer"), any())).thenReturn(pickupResult);

        AgentCompareOffersResultVO compareResult = new AgentCompareOffersResultVO(
            AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS,
            "1.0",
            true,
            List.of("p-1", "p-2"),
            List.of(),
            1200L,
            1500L,
            List.of(
                new AgentCompareOfferItemVO(
                    "p-1",
                    "sku-1",
                    "中性笔",
                    "黑色0.5",
                    1200L,
                    1L,
                    9L,
                    "m-1",
                    "校园优选",
                    "s-1",
                    "东区门店",
                    "东区1F",
                    true
                )
            )
        );
        when(consumer.comparePublicProductOffers(eq("buyer"), any())).thenReturn(compareResult);

        AgentToolInvocationCaseImpl tools = new AgentToolInvocationCaseImpl(
            repository,
            runs,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class),
            accounts,
            clock,
            consumer,
            true
        );

        // 1. check_pickup_readiness 首次执行 -> 落库 -> 幂等重放不重复查库 -> 变更参数冲突。
        AgentToolInvocationCommand pickupCmd = AgentToolInvocationCommand.pickupReadiness("buyer", "run-1", "capability", "call-pick-1", "order-1", 5);
        when(repository.invocation("run-1", "call-pick-1")).thenReturn(null);
        AgentToolInvocationResultVO firstPickup = tools.invokeResult(pickupCmd);

        ArgumentCaptor<AgentToolInvocationVO> claimedPickup = ArgumentCaptor.forClass(AgentToolInvocationVO.class);
        verify(repository).claimInvocation(claimedPickup.capture());
        String pickupFingerprint = claimedPickup.getValue().inputFingerprint();

        when(repository.invocation("run-1", "call-pick-1")).thenReturn(
            new AgentToolInvocationVO(
                "inv-1",
                "run-1",
                "call-pick-1",
                AgentToolRegistry.CHECK_PICKUP_READINESS,
                pickupFingerprint,
                "COMPLETED",
                firstPickup,
                null,
                NOW,
                NOW
            )
        );
        assertEquals(firstPickup, tools.invokeResult(pickupCmd));
        verify(consumer, times(1)).checkPickupReadiness(eq("buyer"), any());

        AppException pickupConflict = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.pickupReadiness("buyer", "run-1", "capability", "call-pick-1", "order-2", 5))
        );
        assertEquals(ResponseCode.REQUEST_CONFLICT.getCode(), pickupConflict.getCode());

        // 2. compare_public_product_offers 首次执行 + 幂等重放 + 防分隔符碰撞指纹校验。
        AgentToolInvocationCommand compareCmd = AgentToolInvocationCommand.compareOffers(
            "buyer",
            "run-1",
            "capability",
            "call-cmp-1",
            List.of("p-1", "p-2"),
            List.of()
        );
        when(repository.invocation("run-1", "call-cmp-1")).thenReturn(null);
        AgentToolInvocationResultVO firstCompare = tools.invokeResult(compareCmd);

        ArgumentCaptor<String> compareFingerprintCaptor = ArgumentCaptor.forClass(String.class);
        verify(repository).completeInvocationEnvelope(eq("run-1"), eq("call-cmp-1"), compareFingerprintCaptor.capture(), eq(firstCompare), any());
        String compareFingerprint = compareFingerprintCaptor.getValue();

        when(repository.invocation("run-1", "call-cmp-1")).thenReturn(
            new AgentToolInvocationVO(
                "inv-2",
                "run-1",
                "call-cmp-1",
                AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS,
                compareFingerprint,
                "COMPLETED",
                firstCompare,
                null,
                NOW,
                NOW
            )
        );
        assertEquals(firstCompare, tools.invokeResult(compareCmd));
        verify(consumer, times(1)).comparePublicProductOffers(eq("buyer"), any());

        AppException delimiterCollisionAttempt = assertThrows(AppException.class, () ->
            tools.invokeResult(
                AgentToolInvocationCommand.compareOffers("buyer", "run-1", "capability", "call-cmp-1", List.of("p-1,p-2"), List.of())
            )
        );
        assertEquals(ResponseCode.REQUEST_CONFLICT.getCode(), delimiterCollisionAttempt.getCode());

        // 3. 未注册工具名在认领前直接拒绝。
        AppException unknownTool = assertThrows(AppException.class, () ->
            tools.invokeResult(new AgentToolInvocationCommand("buyer", "run-1", "capability", "call-unknown", "delete_all_orders", null, 1, null))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), unknownTool.getCode());
    }

    @Test
    void runtimeCaseRejectsUnknownOrOverLimitArgumentsAndDispatchesValidNewConsumerTools() {
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AgentRunVO created = createdRun(Set.of(AgentToolRegistry.CHECK_PICKUP_READINESS, AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS));
        AgentRunVO running = created.running(NOW.plusSeconds(1));
        when(repository.activeTurnExpiry("buyer", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(600));
        when(repository.update(any(), any())).thenReturn(true);
        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), clock, true);

        // 未知参数 buyerId 必须在进入工具层前被阻断。
        when(repository.find("run-1")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeBadPickup = mock(IAgentRuntimePort.class);
        when(runtimeBadPickup.run(any())).thenReturn(
            toolCallResult(
                new AgentRuntimeToolCallVO("call-bad-1", AgentToolRegistry.CHECK_PICKUP_READINESS, Map.of("orderId", "order-1", "buyerId", "victim"))
            )
        );
        IAgentToolInvocationCase tools = mock(IAgentToolInvocationCase.class);
        AgentRuntimeCaseImpl badPickupCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeBadPickup, clock);
        AppException unknownArgError = assertThrows(AppException.class, () ->
            badPickupCase.run(new RunAgentCommand("buyer", "run-1", "capability", "查取货", "req-bad-1"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), unknownArgError.getCode());
        verify(tools, never()).invokeResult(any());

        // 超限参数（6 个 productIds）必须在进入工具层前被阻断。
        when(repository.find("run-1")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeOverLimit = mock(IAgentRuntimePort.class);
        when(runtimeOverLimit.run(any())).thenReturn(
            toolCallResult(
                new AgentRuntimeToolCallVO(
                    "call-bad-2",
                    AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS,
                    Map.of("productIds", List.of("p1", "p2", "p3", "p4", "p5", "p6"))
                )
            )
        );
        AgentRuntimeCaseImpl overLimitCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeOverLimit, clock);
        AppException overLimitError = assertThrows(AppException.class, () ->
            overLimitCase.run(new RunAgentCommand("buyer", "run-1", "capability", "比价", "req-bad-2"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), overLimitError.getCode());
        verify(tools, never()).invokeResult(any());

        // 合法参数可经 Java 裁决工具并返回到 Runtime CONTINUE 轮次。
        when(repository.find("run-1")).thenReturn(created, created, running, running, running, running);
        IAgentRuntimePort runtimeValid = mock(IAgentRuntimePort.class);
        when(runtimeValid.run(any(AgentRuntimeCommandVO.class))).thenReturn(
            toolCallResult(new AgentRuntimeToolCallVO("call-ok-1", AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS, Map.of("productIds", List.of("p1", "p2")))),
            new AgentRuntimeResultVO("run-1", "req-ok-c", AgentRuntimeStatusVO.FINAL, "cont-1", List.of(), "已完成比价", "STUB", Map.of(), 9, null)
        );
        AgentToolInvocationResultVO envelope = AgentToolInvocationResultVO.compareOffers(
            new AgentCompareOffersResultVO(AgentToolRegistry.COMPARE_PUBLIC_PRODUCT_OFFERS, "1.0", true, List.of("p1", "p2"), List.of(), null, null, List.of())
        );
        when(tools.invokeResult(any())).thenReturn(envelope);

        AgentRuntimeCaseImpl validCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeValid, clock);
        AgentRuntimeReceipt receipt = validCase.run(new RunAgentCommand("buyer", "run-1", "capability", "比价", "req-ok"));
        assertEquals(AgentRuntimeStatusVO.FINAL, receipt.status());
        assertEquals("已完成比价", receipt.answer());
        assertEquals(2, receipt.rounds());
        verify(tools, times(1)).invokeResult(any());
    }

    @Test
    void gatewayForwardsValidW3cTraceparentAndSafelyOmitsMalformedValues() throws Exception {
        AtomicReference<String> receivedTraceparent = new AtomicReference<>();
        AtomicReference<String> receivedRequestId = new AtomicReference<>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            receivedTraceparent.set(exchange.getRequestHeaders().getFirst("traceparent"));
            receivedRequestId.set(exchange.getRequestHeaders().getFirst("X-Request-ID"));
            respond(exchange, 200, finalBody("run-1", "req-trace"));
        });
        server.start();

        MDC.put("traceparent", VALID_TRACEPARENT);
        AgentRuntimeResultVO result = gateway(5).run(runtimeCommand("req-trace"));
        assertEquals(AgentRuntimeStatusVO.FINAL, result.status());
        assertEquals(VALID_TRACEPARENT, receivedTraceparent.get());
        assertEquals("req-trace", receivedRequestId.get());

        // 非法或带注入字符（含尾部换行/控制字符）的 traceparent 不应透传，也不得影响主链路。
        for (String bad : List.of(
            "invalid-traceparent",
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
            "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            VALID_TRACEPARENT.toUpperCase(Locale.ROOT),
            VALID_TRACEPARENT + "\r\nX-Injected: bad",
            VALID_TRACEPARENT + "\r\n",
            "\n" + VALID_TRACEPARENT,
            VALID_TRACEPARENT + "\0"
        )) {
            receivedTraceparent.set("SENTINEL");
            MDC.put("traceparent", bad);
            AgentRuntimeResultVO clean = gateway(5).run(runtimeCommand("req-trace"));
            assertEquals(AgentRuntimeStatusVO.FINAL, clean.status());
            assertNull(receivedTraceparent.get());
        }
    }

    @ParameterizedTest
    @ValueSource(ints = { 502, 503, 504 })
    void gatewayRetriesOnceOnTransientGatewayErrorsPreservingExactHeaders(int transientStatus) throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        List<Map<String, String>> capturedHeaders = new CopyOnWriteArrayList<>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("X-Request-ID", exchange.getRequestHeaders().getFirst("X-Request-ID"));
            headers.put("traceparent", exchange.getRequestHeaders().getFirst("traceparent"));
            headers.put("X-Agent-Capability-Signature", exchange.getRequestHeaders().getFirst("X-Agent-Capability-Signature"));
            headers.put("X-Agent-Capability-Digest", exchange.getRequestHeaders().getFirst("X-Agent-Capability-Digest"));
            headers.put("X-Agent-Capability", exchange.getRequestHeaders().getFirst("X-Agent-Capability"));
            capturedHeaders.add(headers);
            if (attempts.incrementAndGet() == 1) {
                respond(exchange, transientStatus, "transient upstream gateway failure");
                return;
            }
            respond(exchange, 200, finalBody("run-1", "req-retry-" + transientStatus));
        });
        server.start();

        MDC.put("traceparent", VALID_TRACEPARENT);
        AgentRuntimeResultVO result = gateway(5).run(runtimeCommand("req-retry-" + transientStatus));

        assertEquals(AgentRuntimeStatusVO.FINAL, result.status());
        assertEquals(2, attempts.get());
        assertEquals(2, capturedHeaders.size());
        assertEquals(capturedHeaders.get(0), capturedHeaders.get(1));
        assertEquals(VALID_TRACEPARENT, capturedHeaders.get(0).get("traceparent"));
    }

    @Test
    void gatewayCapsRetryCountAtOneForPersistent503() throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            attempts.incrementAndGet();
            respond(exchange, 503, "still unavailable secret body");
        });
        server.start();

        AppException error = assertThrows(AppException.class, () -> gateway(5).run(runtimeCommand("req-503-persist")));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), error.getCode());
        assertFalse(error.getInfo().contains("secret"));
        assertEquals(2, attempts.get());
    }

    @ParameterizedTest
    @ValueSource(ints = { 400, 401, 403, 404, 422, 429, 500 })
    void gatewayNeverRetriesOn4xxOr500Responses(int nonRetryableStatus) throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            attempts.incrementAndGet();
            respond(exchange, nonRetryableStatus, "non-retryable error body");
        });
        server.start();

        AppException error = assertThrows(AppException.class, () -> gateway(5).run(runtimeCommand("req-no-retry-" + nonRetryableStatus)));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), error.getCode());
        assertEquals(1, attempts.get());
    }

    @Test
    void gatewayRetriesOnceOnPreBodyTransportDropButNeverAfter200ResponseHeaders() throws Exception {
        // 1. 首连在响应头发送前断连（传输层瞬态故障）-> 允许至多一次重试并成功恢复。
        AtomicInteger preBodyConnections = new AtomicInteger();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            String responseBody = finalBody("run-1", "req-transport-recover");
            byte[] bodyBytes = responseBody.getBytes(StandardCharsets.UTF_8);
            executor.submit(() -> {
                for (int i = 0; i < 2; i++) {
                    try (Socket clientSocket = socketServer.accept()) {
                        int count = preBodyConnections.incrementAndGet();
                        drainRequestHeaders(clientSocket.getInputStream());
                        if (count == 1) {
                            // 响应头未发送直接关闭连接，模拟建连后瞬态断连。
                            clientSocket.close();
                            continue;
                        }
                        OutputStream out = clientSocket.getOutputStream();
                        String http =
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " +
                            bodyBytes.length +
                            "\r\nConnection: close\r\n\r\n";
                        out.write(http.getBytes(StandardCharsets.US_ASCII));
                        out.write(bodyBytes);
                        out.flush();
                    } catch (IOException ignored) {
                        break;
                    }
                }
            });

            AgentRuntimeGateway gw = new AgentRuntimeGateway(mapper, "http://127.0.0.1:" + socketServer.getLocalPort(), SERVICE_KEY, true, 5);
            AgentRuntimeResultVO recovered = gw.run(runtimeCommand("req-transport-recover"));
            assertEquals(AgentRuntimeStatusVO.FINAL, recovered.status());
            assertEquals(2, preBodyConnections.get());
        } finally {
            executor.shutdownNow();
        }

        // 2. 已收到 200 响应头后响应体中断 -> 绝不重试。
        AtomicInteger postHeaderConnections = new AtomicInteger();
        ExecutorService executor2 = Executors.newSingleThreadExecutor();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            executor2.submit(() -> {
                try (Socket clientSocket = socketServer.accept()) {
                    postHeaderConnections.incrementAndGet();
                    drainRequestHeaders(clientSocket.getInputStream());
                    OutputStream out = clientSocket.getOutputStream();
                    String partial =
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{\"protocolVersion\":\"1.0\"";
                    out.write(partial.getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                } catch (IOException ignored) {
                    // 预期主动截断连接。
                }
            });

            AgentRuntimeGateway gw = new AgentRuntimeGateway(mapper, "http://127.0.0.1:" + socketServer.getLocalPort(), SERVICE_KEY, true, 5);
            AppException error = assertThrows(AppException.class, () -> gw.run(runtimeCommand("req-post-header-drop")));
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), error.getCode());
            assertEquals(1, postHeaderConnections.get());
        } finally {
            executor2.shutdownNow();
        }
    }

    @Test
    void signatureVerificationDetectsTamperingAndStrictlyRejectsMalformedInputs() {
        double expires = 1796550000.25;
        String valid = AgentRuntimeSignature.hmacSha256(SERVICE_KEY, "run-sig-1", "req-sig-1", expires);

        assertTrue(AgentRuntimeSignature.isValidHexSignature(valid));
        assertTrue(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-1", "req-sig-1", expires, valid));
        assertTrue(AgentRuntimeSignature.verifyHexDigest(valid, valid));
        assertTrue(AgentRuntimeSignature.constantTimeEquals(valid, valid));

        // 任意位置单字符篡改均被检测。
        String flipStart = (valid.charAt(0) == 'a' ? "b" : "a") + valid.substring(1);
        String flipMiddle = valid.substring(0, 32) + (valid.charAt(32) == '0' ? "1" : "0") + valid.substring(33);
        String flipEnd = valid.substring(0, 63) + (valid.charAt(63) == 'f' ? "e" : "f");
        for (String tampered : List.of(flipStart, flipMiddle, flipEnd)) {
            assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-1", "req-sig-1", expires, tampered));
            assertFalse(AgentRuntimeSignature.verifyHexDigest(valid, tampered));
            assertFalse(AgentRuntimeSignature.constantTimeEquals(valid, tampered));
        }

        // 密钥、runId、requestId 或过期时间戳变化时签名失效。
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY + "x", "run-sig-1", "req-sig-1", expires, valid));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-2", "req-sig-1", expires, valid));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-1", "req-sig-2", expires, valid));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-1", "req-sig-1", expires + 0.001, valid));
        assertNotEquals(valid, AgentRuntimeSignature.hmacSha256(SERVICE_KEY, "run-sig-1", "req-sig-1", expires + 1.0));

        // 畸形签名（空值、截断、超长、大写、含空白或非十六进制字符）一律严格拒绝。
        for (String malformed : Arrays.asList(
            null,
            "",
            "   ",
            valid.substring(0, 63),
            valid + "0",
            valid.toUpperCase(Locale.ROOT),
            " " + valid,
            valid + "\n",
            "g".repeat(64),
            valid.substring(0, 63) + "-"
        )) {
            assertFalse(AgentRuntimeSignature.isValidHexSignature(malformed));
            assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-sig-1", "req-sig-1", expires, malformed));
            assertFalse(AgentRuntimeSignature.verifyHexDigest(valid, malformed));
        }
        assertFalse(AgentRuntimeSignature.constantTimeEquals("", ""));
        assertFalse(AgentRuntimeSignature.constantTimeEquals(null, valid));
        assertFalse(AgentRuntimeSignature.constantTimeEquals(valid, null));

        // 规范串分隔符/换行/控制字符注入与非有限时间戳在签名前即拒绝。
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.canonical("run|1", "req-1", expires));
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.canonical("run-1", "req\n1", expires));
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.canonical("run\t1", "req-1", expires));
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.canonical("run-1", "req-1", Double.NaN));
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.canonical("run-1", "req-1", -1.0));
        assertThrows(IllegalArgumentException.class, () -> AgentRuntimeSignature.hmacSha256(" ", "run-1", "req-1", expires));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run|1", "req-1", expires, valid));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run\t1", "req-1", expires, valid));
        assertFalse(AgentRuntimeSignature.verify(SERVICE_KEY, "run-1", "req-1", Double.POSITIVE_INFINITY, valid));
    }

    private AgentConsumerReadToolCaseImpl consumerCase(
        IUserAccountService accounts,
        IOrderQueryCase orders,
        ICatalogCandidateQuery catalog,
        IInventoryService inventory,
        IMerchantService merchants
    ) {
        return new AgentConsumerReadToolCaseImpl(
            accounts,
            mock(IKnowledgeCase.class),
            mock(IAiEnginePort.class),
            new KnowledgeEgressPolicy("", ""),
            orders,
            catalog,
            inventory,
            merchants
        );
    }

    private OrderReadModel orderReadModel(String orderId, String buyerId, String status, String storeName, String location, PickupVO pickup) {
        OrderAggregate aggregate = new OrderAggregate(
            orderId,
            buyerId,
            "merchant-1",
            "store-1",
            storeName,
            location,
            List.of(new OrderItemEntity("sku-1", "热美式", "大杯", 1500, 1)),
            status,
            NOW.plusSeconds(600),
            NOW
        );
        return new OrderReadModel(aggregate, "校园咖啡商户", pickup, null);
    }

    private SkuOfferVO offer(
        String skuId,
        String productId,
        String merchantId,
        String storeId,
        String title,
        String specKey,
        long priceCent,
        long version,
        String productStatus,
        String skuStatus
    ) {
        return new SkuOfferVO(skuId, productId, merchantId, storeId, title, specKey, priceCent, version, productStatus, skuStatus, "", "");
    }

    private MerchantVO merchant(String id, String name, String status, String storeId, String storeName, String location) {
        return new MerchantVO(id, "app-" + id, name, "stationery", status, storeId, storeName, location, "", "", "");
    }

    private AgentRunVO createdRun(Set<String> tools) {
        return runWithStatus(AgentRunStatusVO.CREATED, tools);
    }

    private AgentRunVO runningRun(Set<String> tools) {
        return runWithStatus(AgentRunStatusVO.RUNNING, tools);
    }

    private AgentRunVO runWithStatus(AgentRunStatusVO status, Set<String> tools) {
        AgentScopeVO scope = new AgentScopeVO(
            "buyer",
            AgentScopeVO.CONSUMER,
            null,
            Set.of(),
            Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
            "conversation",
            "turn-token",
            NOW.plusSeconds(600)
        );
        return new AgentRunVO("run-1", "buyer", "request-1", Fingerprints.sha256("capability"), scope, tools, status, NOW, NOW, 0);
    }

    private AgentRuntimeResultVO toolCallResult(AgentRuntimeToolCallVO call) {
        return new AgentRuntimeResultVO("run-1", "req-1", AgentRuntimeStatusVO.TOOL_CALLS, "cont-1", List.of(call), null, "STUB", Map.of(), 5, null);
    }

    private AgentRuntimeGateway gateway(int timeoutSeconds) {
        return new AgentRuntimeGateway(mapper, "http://127.0.0.1:" + server.getAddress().getPort(), SERVICE_KEY, true, timeoutSeconds);
    }

    private AgentRuntimeCommandVO runtimeCommand(String requestId) {
        return new AgentRuntimeCommandVO(
            "run-1",
            requestId,
            "capability-token",
            AgentRuntimeStageVO.START,
            "找文具",
            new AgentScopeVO(
                "u-1",
                AgentScopeVO.CONSUMER,
                null,
                Set.of(),
                Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
                "c-1",
                "turn-1",
                Instant.now().plusSeconds(600)
            ),
            Set.of(AgentToolRegistry.SEARCH_PRODUCTS),
            null,
            List.of()
        );
    }

    private static String finalBody(String runId, String requestId) {
        return (
            "{\"protocolVersion\":\"1.0\",\"runId\":\"" +
            runId +
            "\",\"requestId\":\"" +
            requestId +
            "\",\"status\":\"FINAL\",\"continuationId\":\"cont-1\",\"answer\":\"ok\"," +
            "\"evidenceStatus\":\"STUB\",\"usage\":{\"total_tokens\":2},\"durationMs\":5}"
        );
    }

    private static void respond(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var output = exchange.getResponseBody()) {
            output.write(bytes);
        }
    }

    private static void drainRequestHeaders(InputStream input) throws IOException {
        int matched = 0;
        byte[] delimiter = { '\r', '\n', '\r', '\n' };
        int value;
        while ((value = input.read()) != -1) {
            if (value == delimiter[matched]) {
                matched++;
                if (matched == delimiter.length) return;
            } else {
                matched = value == delimiter[0] ? 1 : 0;
            }
        }
    }
}
