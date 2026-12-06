package cn.bugstack.ai.test.agent;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import cn.bugstack.ai.cases.agent.IAgentConsumerReadToolCase;
import cn.bugstack.ai.cases.agent.IAgentToolInvocationCase;
import cn.bugstack.ai.cases.agent.impl.AgentConsumerReadToolCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentRunCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentRuntimeCaseImpl;
import cn.bugstack.ai.cases.agent.impl.AgentToolInvocationCaseImpl;
import cn.bugstack.ai.cases.agent.model.AgentToolInvocationCommand;
import cn.bugstack.ai.cases.agent.model.RunAgentCommand;
import cn.bugstack.ai.cases.shoppingai.IKnowledgeCase;
import cn.bugstack.ai.cases.trading.IOrderQueryCase;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.catalog.model.valobj.ProductCandidateSnapshot;
import cn.bugstack.ai.domain.catalog.model.valobj.SkuOfferVO;
import cn.bugstack.ai.domain.catalog.service.ICatalogCandidateQuery;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.inventory.model.valobj.StockVO;
import cn.bugstack.ai.domain.inventory.service.IInventoryService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAgentRuntimePort;
import cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAgentRunRepository;
import cn.bugstack.ai.domain.shoppingai.adapter.repository.IAiResourceRepository;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentCompareOffersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentKnowledgeQaRequestVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentMyOrdersResultVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentOrderItemSummaryVO;
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentOrderSummaryVO;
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
import cn.bugstack.ai.domain.shoppingai.model.agent.AgentToolResultVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiAnswerVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.AiRecallVO;
import cn.bugstack.ai.domain.shoppingai.model.valobj.KnowledgeScopeVO;
import cn.bugstack.ai.domain.shoppingai.service.KnowledgeEgressPolicy;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeGateway;
import cn.bugstack.ai.infrastructure.gateway.AgentRuntimeSignature;
import cn.bugstack.ai.infrastructure.gateway.DownstreamCircuitBreaker;
import cn.bugstack.ai.types.common.Fingerprints;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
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
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.core.annotation.AnnotatedElementUtils;
import org.springframework.transaction.annotation.Transactional;

/**
 * Wave 4 Track 4E: Agent v1.1 运行时、工具调用、消费者只读工具与 HTTP 网关端到端加固回归套件。
 */
class AgentEndToEndHardeningTest {

    private static final Instant NOW = Instant.parse("2026-12-06T12:00:00Z");
    private static final String SERVICE_KEY = "service-key-w4-track4e-hardening-secret-987654";
    private static final String CAPABILITY = "capability-secret-token-w4-4e-do-not-log";
    private static final String VALID_TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    private final Clock fixedClock = Clock.fixed(NOW, ZoneOffset.UTC);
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
    void checkPickupReadinessVerifiesActiveBuyerAndCrossUserOwnershipBeforeReadingPickupState() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IOrderQueryCase orders = mock(IOrderQueryCase.class);
        AgentConsumerReadToolCaseImpl consumer = consumerCase(
            accounts,
            orders,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class)
        );

        // 1. 停用账号在触及订单查询前直接拒绝。
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-buyer");
        AppException disabled = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("disabled-buyer", new AgentPickupReadinessRequestVO("order-1", 5))
        );
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(), disabled.getCode());
        verify(orders, never()).detail(anyString(), anyString());
        verify(orders, never()).mine(anyString(), anyString(), any(Integer.class), any(Integer.class));

        // 2. 控制字符 actor / orderId 在查库前直接拒绝。
        for (String badId : List.of("buyer\r\n", "buyer\n1", "buyer\0x", "buyer\t1")) {
            AppException badActor = assertThrows(AppException.class, () ->
                consumer.checkPickupReadiness(badId, new AgentPickupReadinessRequestVO("order-1", 5))
            );
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), badActor.getCode());
        }
        AppException badOrderId = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-1\r\nX-Test", 5))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), badOrderId.getCode());
        verify(orders, never()).detail(anyString(), anyString());

        // 3. 即使 orders.detail 返回了订单号不一致的他人订单，仍优先以 AUTH_FORBIDDEN 拒绝而非泄漏状态冲突。
        OrderReadModel foreignOrder = rawOrderReadModel(
            "order-victim-real",
            "victim-buyer",
            "PAID",
            new PickupVO("pick-v", "order-victim-real", "merchant-1", "store-1", "victim-buyer", "READY", "hash", NOW.plusSeconds(600), "V999", "pinhash")
        );
        when(orders.detail("attacker-buyer", "order-probe")).thenReturn(foreignOrder);
        AppException crossUser = assertThrows(AppException.class, () ->
            consumer.checkPickupReadiness("attacker-buyer", new AgentPickupReadinessRequestVO("order-probe", 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossUser.getCode());
    }

    @ParameterizedTest
    @ValueSource(strings = { "CANCELED", "CANCELLED", "EXPIRED", "REFUNDED" })
    void checkPickupReadinessNeverReportsReadyForTerminalOrdersWithStaleReadyPickupAndZeroSecretLeakage(String terminalStatus) {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IOrderQueryCase orders = mock(IOrderQueryCase.class);
        String rawSecretToken = "qr-raw-secret-token-xyz-9988";
        String secretCredentialHash = Fingerprints.sha256(rawSecretToken);
        String secretPinHash = Fingerprints.sha256("884422");

        OrderReadModel staleTerminalOrder = rawOrderReadModel(
            "order-term-1",
            "buyer-1",
            terminalStatus,
            new PickupVO(
                "pick-stale",
                "order-term-1",
                "merchant-1",
                "store-1",
                "buyer-1",
                "READY",
                secretCredentialHash,
                NOW.plusSeconds(600),
                "A777",
                secretPinHash
            )
        );
        when(orders.detail("buyer-1", "order-term-1")).thenReturn(staleTerminalOrder);

        AgentConsumerReadToolCaseImpl consumer = consumerCase(
            accounts,
            orders,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class)
        );

        AgentPickupReadinessResultVO result = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-term-1", 5));
        assertEquals(1, result.items().size());
        var item = result.items().get(0);
        assertEquals("CANCELED", item.pickupStatus());
        assertFalse(item.readyForPickup());
        assertEquals("", item.pickupQueueCode());

        String serialized = AgentToolInvocationResultVO.pickupReadiness(result).runtimePayload().toString();
        assertFalse(serialized.contains(rawSecretToken));
        assertFalse(serialized.contains(secretCredentialHash));
        assertFalse(serialized.contains(secretPinHash));
        assertFalse(serialized.contains("884422"));
        assertFalse(serialized.contains("A777"));
    }

    @Test
    void comparePublicProductOffersFiltersSuspendedUnpublishedInactiveOosAndRejectsControlCharOrOversizedLists() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IMerchantService merchants = mock(IMerchantService.class);
        AgentConsumerReadToolCaseImpl consumer = consumerCase(accounts, mock(IOrderQueryCase.class), catalog, inventory, merchants);

        // 控制字符 actor / productId / skuId 直接拒绝且不查询目录/库存/商户。
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () ->
                consumer.comparePublicProductOffers("buyer\r\n", AgentCompareOffersRequestVO.bySkus(List.of("sku-1")))
            ).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () ->
                consumer.comparePublicProductOffers("buyer-1", AgentCompareOffersRequestVO.byProducts(List.of("prod\r\n1")))
            ).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () ->
                consumer.comparePublicProductOffers("buyer-1", AgentCompareOffersRequestVO.bySkus(List.of("sku\0-1")))
            ).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> AgentCompareOffersRequestVO.byProducts(List.of("p1", "p2", "p3", "p4", "p5", "p6"))).getCode()
        );
        verify(catalog, never()).candidateRecallByIds(anyList());
        verify(catalog, never()).availableOffers(anyList());

        // 合法请求带空格与重复项：规范化去重，并实时过滤下架商品、停售 SKU、暂停商户与无货/负预占异常库存。
        AgentCompareOffersRequestVO request = new AgentCompareOffersRequestVO(List.of(" prod-1 ", "prod-1", "prod-2"), List.of(" sku-valid ", "sku-valid"));
        assertEquals(List.of("prod-1", "prod-2"), request.productIds());
        assertEquals(List.of("sku-valid"), request.skuIds());

        when(catalog.candidateRecallByIds(List.of("prod-1", "prod-2"))).thenReturn(
            List.of(
                new ProductCandidateSnapshot("prod-1", List.of("sku-valid", "sku-inactive", "sku-bad\nctrl")),
                new ProductCandidateSnapshot("prod-2", List.of("sku-draft", "sku-suspended", "sku-oos", "sku-neg-reserved"))
            )
        );
        when(catalog.availableOffers(List.of("sku-valid", "sku-inactive", "sku-draft", "sku-suspended", "sku-oos", "sku-neg-reserved"))).thenReturn(
            List.of(
                offer("sku-valid", "prod-1", "m-active", "s-1", "保温杯", "500ml", 3900, 2, "PUBLISHED", "ACTIVE"),
                offer("sku-inactive", "prod-1", "m-active", "s-1", "保温杯", "旧款", 2500, 1, "PUBLISHED", "INACTIVE"),
                offer("sku-draft", "prod-2", "m-active", "s-1", "草稿保温杯", "默认", 2000, 1, "DRAFT", "ACTIVE"),
                offer("sku-suspended", "prod-2", "m-suspended", "s-2", "停业商户保温杯", "默认", 1800, 1, "PUBLISHED", "ACTIVE"),
                offer("sku-oos", "prod-2", "m-active", "s-1", "无货保温杯", "默认", 1900, 1, "PUBLISHED", "ACTIVE"),
                offer("sku-neg-reserved", "prod-2", "m-active", "s-1", "异常库存保温杯", "默认", 1700, 1, "PUBLISHED", "ACTIVE")
            )
        );
        when(inventory.stocks(List.of("sku-valid", "sku-suspended", "sku-oos", "sku-neg-reserved"))).thenReturn(
            List.of(
                new StockVO("m-active", "s-1", "sku-valid", 8, 2, 1),
                new StockVO("m-suspended", "s-2", "sku-suspended", 10, 0, 1),
                new StockVO("m-active", "s-1", "sku-oos", 4, 4, 1),
                new StockVO("m-active", "s-1", "sku-neg-reserved", 2, -5, 1)
            )
        );
        when(merchants.findAll(List.of("m-active", "m-suspended"))).thenReturn(
            List.of(
                merchant("m-active", "校园生活馆", "ACTIVE", "s-1", "南区店", "南区1F"),
                merchant("m-suspended", "停业店铺", "SUSPENDED", "s-2", "北区店", "北区1F")
            )
        );

        AgentCompareOffersResultVO result = consumer.comparePublicProductOffers("buyer-1", request);
        assertEquals(1, result.offers().size());
        assertEquals("sku-valid", result.offers().get(0).skuId());
        assertEquals(6L, result.offers().get(0).availableQuantity());
        assertEquals(3900L, result.lowestPriceCent());
        assertEquals(3900L, result.highestPriceCent());
    }

    @Test
    void toolInvocationRejectsDisallowedWriteToolsCrossUserRunHijackControlCharsAndOversizedPayloads() {
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAgentConsumerReadToolCase consumer = mock(IAgentConsumerReadToolCase.class);
        AgentRunVO ownerRun = runWith("run-1", "buyer-owner", Set.of(AgentToolRegistry.SEARCH_PRODUCTS, AgentToolRegistry.GET_MY_ORDERS), NOW.plusSeconds(600));
        when(repository.find("run-1")).thenReturn(ownerRun);
        when(repository.activeTurnExpiry("buyer-owner", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(600));
        when(repository.claimInvocation(any())).thenReturn(true);

        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), fixedClock, true);
        AgentToolInvocationCaseImpl tools = new AgentToolInvocationCaseImpl(
            repository,
            runs,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class),
            accounts,
            fixedClock,
            consumer,
            true
        );

        // 1. 未知/写工具 fail-closed 拒绝。
        for (String writeOrUnknown : List.of("create_order", "cancel_order", "issue_pickup_token", "update_stock")) {
            AppException error = assertThrows(AppException.class, () ->
                tools.invokeResult(new AgentToolInvocationCommand("buyer-owner", "run-1", CAPABILITY, "inv-write", writeOrUnknown, "x", 1, null))
            );
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), error.getCode());
        }

        // 2. 已注册但未授权给本 Run 的工具拒绝为 AUTH_FORBIDDEN。
        AppException disallowed = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.pickupReadiness("buyer-owner", "run-1", CAPABILITY, "inv-unallowed", "order-1", 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), disallowed.getCode());

        // 3. 跨用户工具调用直接返回 AUTH_FORBIDDEN，不进入工具层。
        AppException crossUserSearch = assertThrows(AppException.class, () ->
            tools.invoke(new AgentToolInvocationCommand("attacker", "run-1", CAPABILITY, "inv-hijack-1", AgentToolRegistry.SEARCH_PRODUCTS, "茶", 5, null))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossUserSearch.getCode());
        AppException crossUserConsumer = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.orders("attacker", "run-1", CAPABILITY, "inv-hijack-2", "PAID", 1, 5))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), crossUserConsumer.getCode());

        // 4. 控制字符 runId / invocationKey 拒绝。
        AppException badRunId = assertThrows(AppException.class, () ->
            tools.invoke(new AgentToolInvocationCommand("buyer-owner", "run-1\r\n", CAPABILITY, "inv-1", AgentToolRegistry.SEARCH_PRODUCTS, "茶", 5, null))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), badRunId.getCode());
        AppException badInvKey = assertThrows(AppException.class, () ->
            tools.invoke(new AgentToolInvocationCommand("buyer-owner", "run-1", CAPABILITY, "inv\n1", AgentToolRegistry.SEARCH_PRODUCTS, "茶", 5, null))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), badInvKey.getCode());

        // 5. 超大参数 (> 16 KB) 在认领前被 REQUEST_TOO_LARGE 阻断。
        String hugeQuery = "茶".repeat(6000);
        AppException oversizedArg = assertThrows(AppException.class, () ->
            tools.invoke(
                new AgentToolInvocationCommand("buyer-owner", "run-1", CAPABILITY, "inv-big-arg", AgentToolRegistry.SEARCH_PRODUCTS, hugeQuery, 5, null)
            )
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), oversizedArg.getCode());
        verify(repository, never()).claimInvocation(any());

        // 6. 超大工具输出 (> 128 KB) 拒绝落库并触发 failInvocation。
        List<AgentOrderSummaryVO> hugeOrders = new ArrayList<>();
        String longTitle = "超长商品名称测试".repeat(20);
        for (int i = 0; i < 20; i++) {
            List<AgentOrderItemSummaryVO> orderItems = new ArrayList<>();
            for (int j = 0; j < 15; j++) {
                orderItems.add(new AgentOrderItemSummaryVO("sku-" + i + "-" + j, longTitle, "规格参数-" + j, 1000L, 1));
            }
            hugeOrders.add(new AgentOrderSummaryVO("order-" + i, "PAID", 15_000L, NOW, "校园超市", orderItems));
        }
        when(repository.invocation("run-1", "inv-big-out")).thenReturn(null);
        when(consumer.myOrders(eq("buyer-owner"), any())).thenReturn(
            new AgentMyOrdersResultVO(AgentToolRegistry.GET_MY_ORDERS, "1.0", true, "PAID", 1, 20, 20, hugeOrders)
        );

        AppException oversizedResult = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.orders("buyer-owner", "run-1", CAPABILITY, "inv-big-out", "PAID", 1, 20))
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), oversizedResult.getCode());
        verify(repository, never()).completeInvocationEnvelope(anyString(), anyString(), anyString(), any(), any());
        verify(repository).failInvocation(eq("run-1"), eq("inv-big-out"), anyString(), eq(ResponseCode.REQUEST_TOO_LARGE.getCode()), any());

        // 7. 幂等重放若命中超大历史载荷同样阻断。
        AgentToolInvocationResultVO oversizedStored = new AgentToolInvocationResultVO(
            AgentToolRegistry.GET_MY_ORDERS,
            "1.0",
            true,
            Map.of("blob", "X".repeat(AgentToolInvocationCaseImpl.MAX_TOOL_RESULT_BYTES + 1024))
        );
        String ordersFp = Fingerprints.of(AgentToolRegistry.GET_MY_ORDERS, "1.0", "PAID", 1, 5);
        when(repository.invocation("run-1", "inv-replay-big")).thenReturn(
            new AgentToolInvocationVO(
                "id-r",
                "run-1",
                "inv-replay-big",
                AgentToolRegistry.GET_MY_ORDERS,
                ordersFp,
                "COMPLETED",
                oversizedStored,
                null,
                NOW,
                NOW
            )
        );
        AppException oversizedReplay = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.orders("buyer-owner", "run-1", CAPABILITY, "inv-replay-big", "PAID", 1, 5))
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), oversizedReplay.getCode());
    }

    @Test
    void runtimeCaseRejectsCrossUserHijackDisallowedToolOversizedBatchOrPayloadAndAbortsOnExpiredDeadline() {
        MutableClock mutableClock = new MutableClock(NOW);
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AgentRunVO created = runWith("run-rt-1", "buyer-owner", Set.of(AgentToolRegistry.SEARCH_PRODUCTS), NOW.plusSeconds(30));
        AgentRunVO running = created.running(NOW.plusSeconds(1));
        when(repository.activeTurnExpiry("buyer-owner", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(30));
        when(repository.update(any(), any())).thenReturn(true);

        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), mutableClock, true);
        IAgentToolInvocationCase tools = mock(IAgentToolInvocationCase.class);

        // 1. 跨用户 Run 劫持直接拒绝为 AUTH_FORBIDDEN，不触发 Runtime 或工具。
        when(repository.find("run-rt-1")).thenReturn(created);
        IAgentRuntimePort runtimeUnused = mock(IAgentRuntimePort.class);
        AgentRuntimeCaseImpl hijackCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeUnused, mutableClock);
        AppException hijack = assertThrows(AppException.class, () ->
            hijackCase.run(new RunAgentCommand("attacker", "run-rt-1", CAPABILITY, "找茶", "req-hijack"))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), hijack.getCode());
        verify(runtimeUnused, never()).run(any());

        // 2. 控制字符 runId / requestId 直接拒绝。
        AppException badReqId = assertThrows(AppException.class, () ->
            hijackCase.run(new RunAgentCommand("buyer-owner", "run-rt-1", CAPABILITY, "找茶", "req\r\nX-Inject: 1"))
        );
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), badReqId.getCode());

        // 3. 模型请求不在 allowedTools 内的工具 -> AUTH_FORBIDDEN，工具不被调用。
        when(repository.find("run-rt-1")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeDisallowedTool = mock(IAgentRuntimePort.class);
        when(runtimeDisallowedTool.run(any())).thenReturn(
            new AgentRuntimeResultVO(
                "run-rt-1",
                "req-disallowed",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-1",
                List.of(new AgentRuntimeToolCallVO("call-1", AgentToolRegistry.GET_MY_ORDERS, Map.of("page", 1, "size", 5))),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        AgentRuntimeCaseImpl disallowedCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeDisallowedTool, mutableClock);
        AppException disallowedErr = assertThrows(AppException.class, () ->
            disallowedCase.run(new RunAgentCommand("buyer-owner", "run-rt-1", CAPABILITY, "看订单", "req-disallowed"))
        );
        assertEquals(ResponseCode.AUTH_FORBIDDEN.getCode(), disallowedErr.getCode());
        verify(tools, never()).invokeResult(any());

        // 4. 单轮工具数超上限 (> 8) -> REQUEST_TOO_LARGE，工具零执行。
        when(repository.find("run-rt-1")).thenReturn(created, created, running, running);
        List<AgentRuntimeToolCallVO> nineCalls = new ArrayList<>();
        for (int i = 0; i < AgentRuntimeCaseImpl.MAX_TOOL_CALLS_PER_ROUND + 1; i++) {
            nineCalls.add(new AgentRuntimeToolCallVO("call-" + i, AgentToolRegistry.SEARCH_PRODUCTS, Map.of("query", "茶", "limit", 5)));
        }
        IAgentRuntimePort runtimeTooManyCalls = mock(IAgentRuntimePort.class);
        when(runtimeTooManyCalls.run(any())).thenReturn(
            new AgentRuntimeResultVO("run-rt-1", "req-many", AgentRuntimeStatusVO.TOOL_CALLS, "cont-1", nineCalls, null, "STUB", Map.of(), 5, null)
        );
        AgentRuntimeCaseImpl tooManyCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeTooManyCalls, mutableClock);
        AppException tooManyErr = assertThrows(AppException.class, () ->
            tooManyCase.run(new RunAgentCommand("buyer-owner", "run-rt-1", CAPABILITY, "找茶", "req-many"))
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), tooManyErr.getCode());
        verify(tools, never()).invoke(any());

        // 5. 超大工具参数 (> 16 KB) -> REQUEST_TOO_LARGE，工具零执行。
        when(repository.find("run-rt-1")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeHugeArg = mock(IAgentRuntimePort.class);
        when(runtimeHugeArg.run(any())).thenReturn(
            new AgentRuntimeResultVO(
                "run-rt-1",
                "req-huge-arg",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-1",
                List.of(
                    new AgentRuntimeToolCallVO(
                        "call-big",
                        AgentToolRegistry.SEARCH_PRODUCTS,
                        Map.of("query", "Q".repeat(AgentRuntimeCaseImpl.MAX_TOOL_ARGUMENT_BYTES + 256))
                    )
                ),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        AgentRuntimeCaseImpl hugeArgCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeHugeArg, mutableClock);
        AppException hugeArgErr = assertThrows(AppException.class, () ->
            hugeArgCase.run(new RunAgentCommand("buyer-owner", "run-rt-1", CAPABILITY, "找茶", "req-huge-arg"))
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), hugeArgErr.getCode());
        verify(tools, never()).invoke(any());

        // 6. 超大工具返回 (> 128 KB) -> REQUEST_TOO_LARGE，绝不发往 CONTINUE。
        AgentRunVO consumerCreated = runWith("run-rt-2", "buyer-owner", Set.of(AgentToolRegistry.KNOWLEDGE_QA), NOW.plusSeconds(30));
        AgentRunVO consumerRunning = consumerCreated.running(NOW.plusSeconds(1));
        when(repository.find("run-rt-2")).thenReturn(consumerCreated, consumerCreated, consumerRunning, consumerRunning);
        IAgentRuntimePort runtimeHugeOut = mock(IAgentRuntimePort.class);
        when(runtimeHugeOut.run(any())).thenReturn(
            new AgentRuntimeResultVO(
                "run-rt-2",
                "req-huge-out",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-2",
                List.of(new AgentRuntimeToolCallVO("call-out", AgentToolRegistry.KNOWLEDGE_QA, Map.of("question", "退货规则"))),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        IAgentToolInvocationCase hugeResultTools = mock(IAgentToolInvocationCase.class);
        when(hugeResultTools.invokeResult(any())).thenReturn(
            new AgentToolInvocationResultVO(
                AgentToolRegistry.KNOWLEDGE_QA,
                "1.0",
                true,
                Map.of("answer", "A".repeat(AgentRuntimeCaseImpl.MAX_TOOL_RESULT_BYTES + 1024))
            )
        );
        AgentRuntimeCaseImpl hugeOutCase = new AgentRuntimeCaseImpl(runs, repository, hugeResultTools, runtimeHugeOut, mutableClock);
        AppException hugeOutErr = assertThrows(AppException.class, () ->
            hugeOutCase.run(new RunAgentCommand("buyer-owner", "run-rt-2", CAPABILITY, "问规则", "req-huge-out"))
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), hugeOutErr.getCode());
        verify(runtimeHugeOut, times(1)).run(any());

        // 7. 远程调用期间租约到期（turnExpiresAt 超时）-> 在执行工具前立即以 STATE_CONFLICT 中止。
        when(repository.find("run-rt-1")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeSlow = mock(IAgentRuntimePort.class);
        when(runtimeSlow.run(any())).thenAnswer(invocation -> {
            mutableClock.advance(Duration.ofSeconds(35));
            return new AgentRuntimeResultVO(
                "run-rt-1",
                "req-expire",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-exp",
                List.of(new AgentRuntimeToolCallVO("call-exp", AgentToolRegistry.SEARCH_PRODUCTS, Map.of("query", "茶", "limit", 5))),
                null,
                "STUB",
                Map.of(),
                100,
                null
            );
        });
        AgentRuntimeCaseImpl expireCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeSlow, mutableClock);
        AppException expiredErr = assertThrows(AppException.class, () ->
            expireCase.run(new RunAgentCommand("buyer-owner", "run-rt-1", CAPABILITY, "找茶", "req-expire"))
        );
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), expiredErr.getCode());
        verify(tools, never()).invoke(any());
    }

    @Test
    void agentRuntimeToolInvocationAndConsumerReadCasesHoldNoDatabaseTransactionAcrossRemoteCalls() {
        for (Class<?> caseClass : List.of(AgentRuntimeCaseImpl.class, AgentToolInvocationCaseImpl.class, AgentConsumerReadToolCaseImpl.class)) {
            assertNull(
                AnnotatedElementUtils.findMergedAnnotation(caseClass, Transactional.class),
                caseClass.getSimpleName() + " 类级别不得声明 @Transactional"
            );
            for (Method method : caseClass.getDeclaredMethods()) {
                assertNull(
                    AnnotatedElementUtils.findMergedAnnotation(method, Transactional.class),
                    caseClass.getSimpleName() + "#" + method.getName() + " 不得跨远程 AI/HTTP 调用持有数据库事务"
                );
            }
        }
    }

    @Test
    void gatewayRetriesOnceOnLoopback503AndNeverRetriesOn4xxWhilePreservingVerifiedHmacSignature() throws Exception {
        AtomicInteger attempts = new AtomicInteger();
        List<Map<String, String>> capturedHeaders = new CopyOnWriteArrayList<>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            Map<String, String> headers = new LinkedHashMap<>();
            headers.put("X-Request-ID", exchange.getRequestHeaders().getFirst("X-Request-ID"));
            headers.put("X-Agent-Capability-Signature", exchange.getRequestHeaders().getFirst("X-Agent-Capability-Signature"));
            headers.put("traceparent", exchange.getRequestHeaders().getFirst("traceparent"));
            capturedHeaders.add(headers);
            if (attempts.incrementAndGet() == 1) {
                respond(exchange, 503, "temporary overload");
                return;
            }
            respond(exchange, 200, finalBody("run-gw-1", "req-gw-503"));
        });
        server.start();

        MDC.put("traceparent", VALID_TRACEPARENT);
        AgentRuntimeCommandVO cmd503 = runtimeCommand("run-gw-1", "req-gw-503", CAPABILITY);
        AgentRuntimeResultVO result = gateway(5, new DownstreamCircuitBreaker("agent-runtime-test")).run(cmd503);
        assertEquals(AgentRuntimeStatusVO.FINAL, result.status());
        assertEquals(2, attempts.get());
        assertEquals(capturedHeaders.get(0), capturedHeaders.get(1));
        assertTrue(
            AgentRuntimeSignature.verify(
                SERVICE_KEY,
                "run-gw-1",
                "req-gw-503",
                cmd503.scope().turnExpiresAt().toEpochMilli() / 1000.0,
                capturedHeaders.get(0).get("X-Agent-Capability-Signature")
            )
        );
        server.stop(0);

        // 4xx 绝不重试，且按中性释放不污染熔断器故障计数。
        AtomicInteger fourXxHits = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            fourXxHits.incrementAndGet();
            respond(exchange, 403, "downstream forbidden secret");
        });
        server.start();

        DownstreamCircuitBreaker breaker = new DownstreamCircuitBreaker(
            "agent-runtime-4xx",
            2,
            Duration.ofSeconds(30),
            Duration.ofSeconds(10),
            Duration.ofSeconds(10),
            fixedClock
        );
        AgentRuntimeGateway gw4xx = gateway(5, breaker);
        AppException err = assertThrows(AppException.class, () -> gw4xx.run(runtimeCommand("run-gw-1", "req-gw-403", CAPABILITY)));
        assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
        assertEquals(1, fourXxHits.get());
        assertEquals(DownstreamCircuitBreaker.State.CLOSED, gw4xx.circuitBreakerSnapshot().state());
        assertEquals(0, gw4xx.circuitBreakerSnapshot().recentFailures());
    }

    @Test
    void gatewayRejectsCrlfAndControlCharsInRunIdRequestIdCapabilityAndSafelyOmitsBadTraceparent() throws Exception {
        AtomicInteger hits = new AtomicInteger();
        AtomicReference<String> receivedTrace = new AtomicReference<>();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            hits.incrementAndGet();
            receivedTrace.set(exchange.getRequestHeaders().getFirst("traceparent"));
            respond(exchange, 200, finalBody("run-clean", "req-clean"));
        });
        server.start();

        AgentRuntimeGateway gw = gateway(5, new DownstreamCircuitBreaker("agent-runtime-hdr"));

        // runId / requestId / capabilityToken 含 CR/LF/NUL/管道符在发请求前即拒绝，服务端零命中。
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run\r\n1", "req-clean", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run|pipe", "req-clean", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-clean", "req\r\nX-Evil: 1", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-clean", "req\0nul", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-clean", "req-clean", "cap\r\ninjected"))).getCode()
        );
        assertEquals(0, hits.get());

        // 含 CRLF 的 traceparent 被静默剥离，不透传且不阻断合法请求。
        MDC.put("traceparent", VALID_TRACEPARENT + "\r\nX-Smuggled: bad");
        AgentRuntimeResultVO ok = gw.run(runtimeCommand("run-clean", "req-clean", CAPABILITY));
        assertEquals(AgentRuntimeStatusVO.FINAL, ok.status());
        assertEquals(1, hits.get());
        assertNull(receivedTrace.get());
    }

    @Test
    void gatewayEnforcesOversized2xxResponseCapAndNeverLeaksSecretsOrDownstreamBodyInExceptionsOrLogs() throws Exception {
        Logger gwLogger = (Logger) LoggerFactory.getLogger(AgentRuntimeGateway.class);
        ListAppender<ILoggingEvent> logCapture = new ListAppender<>();
        logCapture.start();
        gwLogger.addAppender(logCapture);
        try {
            // 1. 超过 1MB 的 200 响应体（带 Content-Length 与 chunked 两种模式）均被硬截断且绝不重试。
            AtomicInteger oversizedHits = new AtomicInteger();
            String oversizedBody =
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-big\",\"requestId\":\"req-big\",\"status\":\"FINAL\",\"answer\":\"" +
                "Z".repeat(AgentRuntimeGateway.MAX_RESPONSE_BYTES + 10_000) +
                "\",\"durationMs\":5}";
            byte[] oversizedBytes = oversizedBody.getBytes(StandardCharsets.UTF_8);

            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
                int call = oversizedHits.incrementAndGet();
                exchange.getResponseHeaders().set("Content-Type", "application/json");
                if (call == 1) {
                    exchange.sendResponseHeaders(200, oversizedBytes.length);
                } else {
                    exchange.sendResponseHeaders(200, 0);
                }
                try (var out = exchange.getResponseBody()) {
                    out.write(oversizedBytes);
                } catch (IOException ignored) {
                    // 客户端主动取消订阅后的预期写入中断。
                }
            });
            server.start();

            AppException oversizedContentLength = assertThrows(AppException.class, () ->
                gateway(5, new DownstreamCircuitBreaker("agent-runtime-big-1")).run(runtimeCommand("run-big", "req-big", CAPABILITY))
            );
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), oversizedContentLength.getCode());
            assertEquals(1, oversizedHits.get());

            AppException oversizedChunked = assertThrows(AppException.class, () ->
                gateway(5, new DownstreamCircuitBreaker("agent-runtime-big-2")).run(runtimeCommand("run-big", "req-big", CAPABILITY))
            );
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), oversizedChunked.getCode());
            assertEquals(2, oversizedHits.get());
            server.stop(0);

            // 2. 下游 503 返回敏感密钥与错误堆栈正文：异常信息与所有日志均零泄露。
            String secretDownstreamBody = "upstream_api_key=sk-live-DO-NOT-LEAK-99999; stacktrace=internal-secret-detail";
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
            server.createContext("/internal/v1/agent/runtime/turn", exchange -> respond(exchange, 503, secretDownstreamBody));
            server.start();

            AppException err = assertThrows(AppException.class, () ->
                gateway(5, new DownstreamCircuitBreaker("agent-runtime-sec")).run(runtimeCommand("run-sec", "req-sec", CAPABILITY))
            );
            assertEquals(ResponseCode.AI_UNAVAILABLE.getCode(), err.getCode());
            String exceptionText = err.getInfo() + "|" + err.getMessage();
            assertFalse(exceptionText.contains("sk-live-DO-NOT-LEAK"));
            assertFalse(exceptionText.contains("internal-secret-detail"));
            assertFalse(exceptionText.contains(SERVICE_KEY));
            assertFalse(exceptionText.contains(CAPABILITY));

            String allLogs = logCapture.list
                .stream()
                .map(ILoggingEvent::getFormattedMessage)
                .reduce("", (a, b) -> a + "\n" + b);
            assertFalse(allLogs.contains("sk-live-DO-NOT-LEAK"));
            assertFalse(allLogs.contains("internal-secret-detail"));
            assertFalse(allLogs.contains(SERVICE_KEY));
            assertFalse(allLogs.contains(CAPABILITY));
            assertFalse(allLogs.contains("ZZZZZZZZZZ"));
        } finally {
            gwLogger.detachAppender(logCapture);
            logCapture.stop();
        }
    }

    @Test
    void gatewayCircuitBreakerOpensOnRepeated5xxFastFailsWithoutHttpAndRecoversAfterOpenWindow() throws Exception {
        MutableClock mutableClock = new MutableClock(NOW);
        AtomicInteger hits = new AtomicInteger();
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            int n = hits.incrementAndGet();
            if (n <= 2) {
                respond(exchange, 500, "downstream crash");
                return;
            }
            respond(exchange, 200, finalBody("run-cb", "req-cb-recover"));
        });
        server.start();

        DownstreamCircuitBreaker breaker = new DownstreamCircuitBreaker(
            "agent-runtime-cb",
            2,
            Duration.ofSeconds(30),
            Duration.ofSeconds(10),
            Duration.ofSeconds(10),
            mutableClock
        );
        AgentRuntimeGateway gw = gateway(5, breaker);

        // 连续两次 500 触发熔断开启。
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-cb", "req-cb-1", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-cb", "req-cb-2", CAPABILITY))).getCode()
        );
        assertEquals(2, hits.get());
        assertEquals(DownstreamCircuitBreaker.State.OPEN, gw.circuitBreakerSnapshot().state());

        // 熔断打开期间直接快速失败，不触达 HTTP 服务端。
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> gw.run(runtimeCommand("run-cb", "req-cb-fastfail", CAPABILITY))).getCode()
        );
        assertEquals(2, hits.get());
        assertEquals(1L, gw.circuitBreakerSnapshot().rejectedCount());

        // 熔断窗口结束后单次半开探测成功，熔断恢复 CLOSED。
        mutableClock.advance(Duration.ofSeconds(11));
        AgentRuntimeResultVO recovered = gw.run(runtimeCommand("run-cb", "req-cb-recover", CAPABILITY));
        assertEquals(AgentRuntimeStatusVO.FINAL, recovered.status());
        assertEquals(3, hits.get());
        assertEquals(DownstreamCircuitBreaker.State.CLOSED, gw.circuitBreakerSnapshot().state());
    }

    @Test
    void consumerToolsSuppressQueueCodeOnUnpaidOrCanceledPickupExpandPastStaleSkusAndRecheckAccountAfterAi() {
        IUserAccountService accounts = mock(IUserAccountService.class);
        IOrderQueryCase orders = mock(IOrderQueryCase.class);
        ICatalogCandidateQuery catalog = mock(ICatalogCandidateQuery.class);
        IInventoryService inventory = mock(IInventoryService.class);
        IMerchantService merchants = mock(IMerchantService.class);

        // 1. 未支付订单或已取消自提记录，即使存在陈旧排队号也不得透出 queueCode 或 READY。
        OrderReadModel unpaidWithStalePickup = rawOrderReadModel(
            "order-unpaid",
            "buyer-1",
            "PENDING_PAYMENT",
            new PickupVO("pick-u", "order-unpaid", "merchant-1", "store-1", "buyer-1", "READY", null, NOW.plusSeconds(600), "U888", null)
        );
        OrderReadModel paidWithCanceledPickup = rawOrderReadModel(
            "order-canceled-pick",
            "buyer-1",
            "PAID",
            new PickupVO("pick-c", "order-canceled-pick", "merchant-1", "store-1", "buyer-1", "CANCELED", null, NOW.plusSeconds(600), "C888", null)
        );
        when(orders.detail("buyer-1", "order-unpaid")).thenReturn(unpaidWithStalePickup);
        when(orders.detail("buyer-1", "order-canceled-pick")).thenReturn(paidWithCanceledPickup);

        AgentConsumerReadToolCaseImpl consumer = consumerCase(accounts, orders, catalog, inventory, merchants);
        var unpaidResult = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-unpaid", 5)).items().get(0);
        assertEquals("NOT_READY", unpaidResult.pickupStatus());
        assertFalse(unpaidResult.readyForPickup());
        assertEquals("", unpaidResult.pickupQueueCode());

        var canceledPickupResult = consumer.checkPickupReadiness("buyer-1", new AgentPickupReadinessRequestVO("order-canceled-pick", 5)).items().get(0);
        assertEquals("CANCELED", canceledPickupResult.pickupStatus());
        assertFalse(canceledPickupResult.readyForPickup());
        assertEquals("", canceledPickupResult.pickupQueueCode());

        // 2. 商品1 存在 60 个已下架/无货陈旧 SKU 时，不应挤掉商品2 的在售有效 SKU。
        List<String> staleSkus = new ArrayList<>();
        for (int i = 0; i < 60; i++) staleSkus.add("sku-stale-" + i);
        when(catalog.candidateRecallByIds(List.of("prod-stale", "prod-live"))).thenReturn(
            List.of(new ProductCandidateSnapshot("prod-stale", staleSkus), new ProductCandidateSnapshot("prod-live", List.of("sku-live-1")))
        );
        when(catalog.availableOffers(anyList())).thenReturn(
            List.of(offer("sku-live-1", "prod-live", "m-live", "s-live", "在售水杯", "500ml", 2900, 1, "PUBLISHED", "ACTIVE"))
        );
        when(inventory.stocks(List.of("sku-live-1"))).thenReturn(List.of(new StockVO("m-live", "s-live", "sku-live-1", 5, 0, 1)));
        when(merchants.findAll(List.of("m-live"))).thenReturn(List.of(merchant("m-live", "校园百货", "ACTIVE", "s-live", "南区店", "南区1F")));

        AgentCompareOffersResultVO compareResult = consumer.comparePublicProductOffers(
            "buyer-1",
            AgentCompareOffersRequestVO.byProducts(List.of("prod-stale", "prod-live"))
        );
        assertEquals(1, compareResult.offers().size());
        assertEquals("sku-live-1", compareResult.offers().get(0).skuId());

        // 3. knowledgeQa 远程 AI 调用期间账号被停用，返回前复核必须阻断。
        IUserAccountService midCallAccounts = mock(IUserAccountService.class);
        IKnowledgeCase knowledge = mock(IKnowledgeCase.class);
        IAiEnginePort engine = mock(IAiEnginePort.class);
        KnowledgeScopeVO pubDoc = new KnowledgeScopeVO("doc-pub", "校园问答", "PUBLIC", "base-1", null);
        when(knowledge.readableScope("buyer-mid")).thenReturn(List.of(pubDoc), List.of(pubDoc));
        when(engine.recall("配送规则", List.of())).thenReturn(new AiRecallVO("配送规则", List.of("配送")));
        when(engine.query(any())).thenAnswer(inv -> {
            doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(midCallAccounts).requireActive("buyer-mid");
            return new AiAnswerVO("回答内容", "LOCAL_RETRIEVAL_DEMO", "LOCAL", "配送规则", null, List.of(), List.of(), 5);
        });
        AgentConsumerReadToolCaseImpl qaCase = new AgentConsumerReadToolCaseImpl(
            midCallAccounts,
            knowledge,
            engine,
            new KnowledgeEgressPolicy("", ""),
            orders,
            catalog,
            inventory,
            merchants
        );
        AppException midDisabled = assertThrows(AppException.class, () -> qaCase.knowledgeQa("buyer-mid", new AgentKnowledgeQaRequestVO("配送规则")));
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(), midDisabled.getCode());
    }

    @Test
    void toolInvocationBlocksJsonEscapeByteBypassMidExecutionLeaseExpiryAndWhitespaceToolMismatch() {
        MutableClock mutableClock = new MutableClock(NOW);
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        IAgentConsumerReadToolCase consumer = mock(IAgentConsumerReadToolCase.class);
        AgentRunVO ownerRun = runWith(
            "run-inv-adv",
            "buyer-owner",
            Set.of(AgentToolRegistry.SEARCH_PRODUCTS, AgentToolRegistry.GET_MY_ORDERS),
            NOW.plusSeconds(30)
        );
        when(repository.find("run-inv-adv")).thenReturn(ownerRun);
        when(repository.activeTurnExpiry("buyer-owner", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(30));
        when(repository.claimInvocation(any())).thenReturn(true);
        when(repository.completeInvocationEnvelope(eq("run-inv-adv"), anyString(), anyString(), any(), any())).thenReturn(true);

        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), mutableClock, true);
        AgentToolInvocationCaseImpl tools = new AgentToolInvocationCaseImpl(
            repository,
            runs,
            mock(ICatalogCandidateQuery.class),
            mock(IInventoryService.class),
            mock(IMerchantService.class),
            accounts,
            mutableClock,
            consumer,
            true
        );

        // 1. JSON 转义膨胀绕过（10000 个双引号实际序列化 > 20 KB > 16 KB 上限）必须在认领前被 REQUEST_TOO_LARGE 阻断。
        String escapedBomb = "\"".repeat(10_000);
        AppException escapedErr = assertThrows(AppException.class, () ->
            tools.invoke(
                new AgentToolInvocationCommand("buyer-owner", "run-inv-adv", CAPABILITY, "inv-esc", AgentToolRegistry.SEARCH_PRODUCTS, escapedBomb, 5, null)
            )
        );
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), escapedErr.getCode());
        verify(repository, never()).claimInvocation(any());

        // 2. 工具名带首尾空白时应与清洗后的工具名一致路由，不会出现认领后派发失败。
        AgentMyOrdersResultVO emptyOrders = new AgentMyOrdersResultVO(AgentToolRegistry.GET_MY_ORDERS, "1.0", true, "PAID", 1, 5, 0, List.of());
        when(consumer.myOrders(eq("buyer-owner"), any())).thenReturn(emptyOrders);
        AgentToolInvocationResultVO paddedResult = tools.invokeResult(
            new AgentToolInvocationCommand("buyer-owner", "run-inv-adv", CAPABILITY, "inv-pad", " get_my_orders ", null, 0, null, "PAID", 1, 5)
        );
        assertEquals(AgentToolRegistry.GET_MY_ORDERS, paddedResult.tool());

        // 3. 工具执行期间租约过期 -> 禁止落库 COMPLETED，触发 failInvocation 并返回 STATE_CONFLICT。
        when(consumer.myOrders(eq("buyer-owner"), any())).thenAnswer(inv -> {
            mutableClock.advance(Duration.ofSeconds(35));
            return emptyOrders;
        });
        AppException expiredMidCall = assertThrows(AppException.class, () ->
            tools.invokeResult(AgentToolInvocationCommand.orders("buyer-owner", "run-inv-adv", CAPABILITY, "inv-mid-exp", "PAID", 1, 5))
        );
        assertEquals(ResponseCode.STATE_CONFLICT.getCode(), expiredMidCall.getCode());
        verify(repository).failInvocation(eq("run-inv-adv"), eq("inv-mid-exp"), anyString(), eq(ResponseCode.STATE_CONFLICT.getCode()), any());
    }

    @Test
    void runtimeCaseEnforcesAtomicBatchValidationExactIntegersPipeRejectionAndTerminalRoundZeroToolExec() {
        IAgentRunRepository repository = mock(IAgentRunRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AgentRunVO created = runWith(
            "run-rt-adv",
            "buyer-owner",
            Set.of(AgentToolRegistry.SEARCH_PRODUCTS, AgentToolRegistry.GET_MY_ORDERS),
            NOW.plusSeconds(600)
        );
        AgentRunVO running = created.running(NOW.plusSeconds(1));
        when(repository.activeTurnExpiry("buyer-owner", "conversation", "turn-token")).thenReturn(NOW.plusSeconds(600));
        when(repository.update(any(), any())).thenReturn(true);

        AgentRunCaseImpl runs = new AgentRunCaseImpl(repository, accounts, mock(IAccessService.class), fixedClock, true);
        IAgentToolInvocationCase tools = mock(IAgentToolInvocationCase.class);
        IAgentRuntimePort runtimeUnused = mock(IAgentRuntimePort.class);

        // 1. runId / requestId 含管道符或首尾空白在 start Run 前即拒绝。
        AgentRuntimeCaseImpl guardCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeUnused, fixedClock);
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> guardCase.run(new RunAgentCommand("buyer-owner", "run|pipe", CAPABILITY, "找茶", "req-1"))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> guardCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "找茶", "req|pipe"))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> guardCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "找茶", " req-pad "))).getCode()
        );
        verify(runtimeUnused, never()).run(any());

        // 2. 混合批次 [合法调用, 越权/非法调用] 采用两阶段原子预检：第一个合法调用也绝不执行。
        when(repository.find("run-rt-adv")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeMixedBatch = mock(IAgentRuntimePort.class);
        when(runtimeMixedBatch.run(any())).thenReturn(
            new AgentRuntimeResultVO(
                "run-rt-adv",
                "req-mixed",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-m",
                List.of(
                    new AgentRuntimeToolCallVO("call-ok", AgentToolRegistry.SEARCH_PRODUCTS, Map.of("query", "茶", "limit", 5)),
                    new AgentRuntimeToolCallVO("call-bad", AgentToolRegistry.CHECK_PICKUP_READINESS, Map.of("orderId", "o-1"))
                ),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        AgentRuntimeCaseImpl mixedCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeMixedBatch, fixedClock);
        assertEquals(
            ResponseCode.AUTH_FORBIDDEN.getCode(),
            assertThrows(AppException.class, () -> mixedCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "找茶", "req-mixed"))).getCode()
        );
        verify(tools, never()).invoke(any());
        verify(tools, never()).invokeResult(any());

        // 3. BigDecimal 小数、溢出 BigInteger、非法订单状态均在进入工具层前拒绝。
        for (Map<String, Object> badArgs : List.of(
            Map.<String, Object>of("query", "茶", "limit", new BigDecimal("1.5")),
            Map.<String, Object>of("query", "茶", "limit", BigInteger.ONE.shiftLeft(64).add(BigInteger.ONE))
        )) {
            when(repository.find("run-rt-adv")).thenReturn(created, created, running, running);
            IAgentRuntimePort runtimeBadInt = mock(IAgentRuntimePort.class);
            when(runtimeBadInt.run(any())).thenReturn(
                new AgentRuntimeResultVO(
                    "run-rt-adv",
                    "req-bad-int",
                    AgentRuntimeStatusVO.TOOL_CALLS,
                    "cont-i",
                    List.of(new AgentRuntimeToolCallVO("call-int", AgentToolRegistry.SEARCH_PRODUCTS, badArgs)),
                    null,
                    "STUB",
                    Map.of(),
                    5,
                    null
                )
            );
            AgentRuntimeCaseImpl badIntCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeBadInt, fixedClock);
            assertEquals(
                ResponseCode.ILLEGAL_PARAMETER.getCode(),
                assertThrows(AppException.class, () ->
                    badIntCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "找茶", "req-bad-int"))
                ).getCode()
            );
        }
        when(repository.find("run-rt-adv")).thenReturn(created, created, running, running);
        IAgentRuntimePort runtimeBadState = mock(IAgentRuntimePort.class);
        when(runtimeBadState.run(any())).thenReturn(
            new AgentRuntimeResultVO(
                "run-rt-adv",
                "req-bad-state",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-s",
                List.of(new AgentRuntimeToolCallVO("call-s", AgentToolRegistry.GET_MY_ORDERS, Map.of("state", "DROP_TABLE", "page", 1, "size", 5))),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        AgentRuntimeCaseImpl badStateCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeBadState, fixedClock);
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () ->
                badStateCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "查订单", "req-bad-state"))
            ).getCode()
        );
        verify(tools, never()).invoke(any());
        verify(tools, never()).invokeResult(any());

        // 4. 第 4 轮（MAX_ROUNDS）仍返回 TOOL_CALLS 时直接以 ROUND_TRIP_LIMIT 终止，不执行无法回传的第 4 轮工具。
        AtomicInteger callSeq = new AtomicInteger();
        when(repository.find("run-rt-adv")).thenReturn(created, created, running, running, running, running, running, running, running, running, running);
        IAgentRuntimePort runtimeLoop = mock(IAgentRuntimePort.class);
        when(runtimeLoop.run(any())).thenAnswer(inv ->
            new AgentRuntimeResultVO(
                "run-rt-adv",
                "req-loop",
                AgentRuntimeStatusVO.TOOL_CALLS,
                "cont-loop",
                List.of(
                    new AgentRuntimeToolCallVO("call-loop-" + callSeq.incrementAndGet(), AgentToolRegistry.SEARCH_PRODUCTS, Map.of("query", "茶", "limit", 5))
                ),
                null,
                "STUB",
                Map.of(),
                5,
                null
            )
        );
        when(tools.invoke(any())).thenReturn(new AgentToolResultVO(AgentToolRegistry.SEARCH_PRODUCTS, "1.0", true, List.of()));
        AgentRuntimeCaseImpl loopCase = new AgentRuntimeCaseImpl(runs, repository, tools, runtimeLoop, fixedClock);
        var limitReceipt = loopCase.run(new RunAgentCommand("buyer-owner", "run-rt-adv", CAPABILITY, "找茶", "req-loop"));
        assertEquals(AgentRuntimeStatusVO.FAILED, limitReceipt.status());
        assertEquals("ROUND_TRIP_LIMIT", limitReceipt.errorCode());
        assertEquals(4, limitReceipt.rounds());
        verify(tools, times(3)).invoke(any());
    }

    @Test
    void gatewayImmediatelyDiscardsTarpit503PreservesBreakerOnLocalAdmissionFailureAndRejectsMalformedConfigOrDuplicateCalls() throws Exception {
        // 1. 下游 503 声明 10 MB 响应体但完全不发正文（tarpit）：网关立即取消订阅并在一次重试后毫秒级恢复。
        AtomicInteger tarpitConnections = new AtomicInteger();
        ExecutorService executor = Executors.newCachedThreadPool();
        try (ServerSocket socketServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            String okBody = finalBody("run-tarpit", "req-tarpit");
            byte[] okBytes = okBody.getBytes(StandardCharsets.UTF_8);
            executor.submit(() -> {
                for (int i = 0; i < 2; i++) {
                    try {
                        Socket accepted = socketServer.accept();
                        int n = tarpitConnections.incrementAndGet();
                        executor.submit(() -> {
                            try (Socket socket = accepted) {
                                drainHttpHeaders(socket.getInputStream());
                                OutputStream out = socket.getOutputStream();
                                if (n == 1) {
                                    String headers = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: 10485760\r\n\r\n";
                                    out.write(headers.getBytes(StandardCharsets.US_ASCII));
                                    out.flush();
                                    try {
                                        Thread.sleep(5000L);
                                    } catch (InterruptedException ignored) {
                                        Thread.currentThread().interrupt();
                                    }
                                    return;
                                }
                                String okHeaders =
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + okBytes.length + "\r\nConnection: close\r\n\r\n";
                                out.write(okHeaders.getBytes(StandardCharsets.US_ASCII));
                                out.write(okBytes);
                                out.flush();
                            } catch (IOException ignored) {
                                // 客户端立即丢弃取消后的预期写中断。
                            }
                        });
                    } catch (IOException ignored) {
                        break;
                    }
                }
            });

            long startNanos = System.nanoTime();
            AgentRuntimeGateway gw = new AgentRuntimeGateway(
                mapper,
                "http://127.0.0.1:" + socketServer.getLocalPort(),
                SERVICE_KEY,
                true,
                2,
                null,
                new DownstreamCircuitBreaker("agent-runtime-tarpit")
            );
            AgentRuntimeResultVO recovered = gw.run(runtimeCommand("run-tarpit", "req-tarpit", CAPABILITY));
            long elapsedMs = Duration.ofNanos(System.nanoTime() - startNanos).toMillis();
            assertEquals(AgentRuntimeStatusVO.FINAL, recovered.status());
            assertEquals(2, tarpitConnections.get());
            assertTrue(elapsedMs < 1500L, "tarpit 503 应立即丢弃而非阻塞等待正文，实际耗时 ms=" + elapsedMs);
        } finally {
            executor.shutdownNow();
        }

        // 2. 本地/共享并发准入拒绝不得污染下游熔断器故障计数。
        IAiResourceRepository saturatedRepo = mock(IAiResourceRepository.class);
        when(saturatedRepo.acquire()).thenThrow(new AppException(ResponseCode.AI_UNAVAILABLE));
        @SuppressWarnings("unchecked")
        ObjectProvider<IAiResourceRepository> provider = mock(ObjectProvider.class);
        when(provider.getIfAvailable()).thenReturn(saturatedRepo);
        DownstreamCircuitBreaker localBreaker = new DownstreamCircuitBreaker(
            "agent-runtime-local-adm",
            1,
            Duration.ofSeconds(30),
            Duration.ofSeconds(10),
            Duration.ofSeconds(10),
            fixedClock
        );
        AgentRuntimeGateway admGw = new AgentRuntimeGateway(mapper, "http://127.0.0.1:1", SERVICE_KEY, true, 5, provider, localBreaker);
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> admGw.run(runtimeCommand("run-adm", "req-adm", CAPABILITY))).getCode()
        );
        assertEquals(DownstreamCircuitBreaker.State.CLOSED, admGw.circuitBreakerSnapshot().state());
        assertEquals(0, admGw.circuitBreakerSnapshot().recentFailures());

        // 3. 空白 24 空格 serviceKey、非法 baseUrl、含非 ASCII 或前后空格的头字段均快速失败为 AppException 且不污染熔断器。
        DownstreamCircuitBreaker cfgBreaker = new DownstreamCircuitBreaker("agent-runtime-cfg");
        AgentRuntimeGateway blankKeyGw = new AgentRuntimeGateway(mapper, "http://127.0.0.1:1", " ".repeat(32), true, 5, null, cfgBreaker);
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> blankKeyGw.run(runtimeCommand("run-cfg", "req-cfg", CAPABILITY))).getCode()
        );
        AgentRuntimeGateway badSchemeGw = new AgentRuntimeGateway(mapper, "file:///etc/passwd", SERVICE_KEY, true, 5, null, cfgBreaker);
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () -> badSchemeGw.run(runtimeCommand("run-cfg", "req-cfg", CAPABILITY))).getCode()
        );
        AgentRuntimeGateway cleanGw = new AgentRuntimeGateway(mapper, "http://127.0.0.1:1", SERVICE_KEY, true, 5, null, cfgBreaker);
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> cleanGw.run(runtimeCommand("run-cfg", " req-pad ", CAPABILITY))).getCode()
        );
        assertEquals(
            ResponseCode.ILLEGAL_PARAMETER.getCode(),
            assertThrows(AppException.class, () -> cleanGw.run(runtimeCommand("run-cfg", "req-中文", CAPABILITY))).getCode()
        );
        assertEquals(0, cfgBreaker.snapshot().recentFailures());

        // 4. 下游 200 返回重复 callId 或含控制字符 evidenceStatus 必须在网关层直接拒绝为 AI_UNAVAILABLE。
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        AtomicInteger mode = new AtomicInteger();
        server.createContext("/internal/v1/agent/runtime/turn", exchange -> {
            if (mode.incrementAndGet() == 1) {
                respond(
                    exchange,
                    200,
                    "{\"protocolVersion\":\"1.0\",\"runId\":\"run-dup\",\"requestId\":\"req-dup\",\"status\":\"TOOL_CALLS\"," +
                        "\"continuationId\":\"cont-1\",\"toolCalls\":[" +
                        "{\"callId\":\"dup-1\",\"name\":\"search_products\",\"arguments\":{\"query\":\"茶\",\"limit\":5}}," +
                        "{\"callId\":\"dup-1\",\"name\":\"search_products\",\"arguments\":{\"query\":\"笔\",\"limit\":5}}" +
                        "],\"evidenceStatus\":\"STUB\",\"usage\":{},\"durationMs\":5}"
                );
                return;
            }
            respond(
                exchange,
                200,
                "{\"protocolVersion\":\"1.0\",\"runId\":\"run-ev\",\"requestId\":\"req-ev\",\"status\":\"FINAL\"," +
                    "\"answer\":\"ok\",\"evidenceStatus\":\"STUB\\r\\nBAD\",\"usage\":{},\"durationMs\":5}"
            );
        });
        server.start();

        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () ->
                gateway(5, new DownstreamCircuitBreaker("agent-runtime-dup")).run(runtimeCommand("run-dup", "req-dup", CAPABILITY))
            ).getCode()
        );
        assertEquals(
            ResponseCode.AI_UNAVAILABLE.getCode(),
            assertThrows(AppException.class, () ->
                gateway(5, new DownstreamCircuitBreaker("agent-runtime-ev")).run(runtimeCommand("run-ev", "req-ev", CAPABILITY))
            ).getCode()
        );
    }

    private static void drainHttpHeaders(InputStream input) throws IOException {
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
            mock(cn.bugstack.ai.domain.shoppingai.adapter.port.IAiEnginePort.class),
            new KnowledgeEgressPolicy("", ""),
            orders,
            catalog,
            inventory,
            merchants
        );
    }

    private OrderReadModel rawOrderReadModel(String orderId, String buyerId, String status, PickupVO pickup) {
        return new OrderReadModel(
            orderId,
            buyerId,
            "merchant-1",
            "store-1",
            "一食堂自提点",
            "南门一楼",
            "",
            "IMMEDIATE",
            "MOCK",
            "",
            false,
            status,
            1500L,
            NOW.plusSeconds(600),
            NOW,
            List.of(new OrderItemEntity("sku-1", "热美式", "大杯", 1500L, 1)),
            "校园咖啡商户",
            pickup,
            null,
            List.of()
        );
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

    private AgentRunVO runWith(String runId, String userId, Set<String> tools, Instant expiresAt) {
        AgentScopeVO scope = new AgentScopeVO(
            userId,
            AgentScopeVO.CONSUMER,
            null,
            Set.of(),
            Set.of(AgentScopeVO.PRODUCT_SEARCH_PERMISSION),
            "conversation",
            "turn-token",
            expiresAt
        );
        return new AgentRunVO(runId, userId, "idem-" + runId, Fingerprints.sha256(CAPABILITY), scope, tools, AgentRunStatusVO.CREATED, NOW, NOW, 0);
    }

    private AgentRuntimeGateway gateway(int timeoutSeconds, DownstreamCircuitBreaker breaker) {
        return new AgentRuntimeGateway(mapper, "http://127.0.0.1:" + server.getAddress().getPort(), SERVICE_KEY, true, timeoutSeconds, null, breaker);
    }

    private AgentRuntimeCommandVO runtimeCommand(String runId, String requestId, String capabilityToken) {
        return new AgentRuntimeCommandVO(
            runId,
            requestId,
            capabilityToken,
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

    private static final class MutableClock extends Clock {

        private Instant current;

        private MutableClock(Instant initial) {
            this.current = initial;
        }

        void advance(Duration duration) {
            this.current = this.current.plus(duration);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return current;
        }
    }
}
