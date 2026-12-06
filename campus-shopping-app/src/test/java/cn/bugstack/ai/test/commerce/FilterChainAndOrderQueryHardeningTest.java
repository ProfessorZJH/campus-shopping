package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.cases.trading.ICheckoutCase;
import cn.bugstack.ai.cases.trading.IOrderLifecycleCase;
import cn.bugstack.ai.cases.trading.impl.OrderQueryCaseImpl;
import cn.bugstack.ai.cases.trading.model.OrderPage;
import cn.bugstack.ai.cases.trading.model.OrderReadModel;
import cn.bugstack.ai.domain.fulfillment.model.valobj.PickupVO;
import cn.bugstack.ai.domain.fulfillment.service.IFulfillmentService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.merchant.model.valobj.MerchantVO;
import cn.bugstack.ai.domain.merchant.service.IMerchantService;
import cn.bugstack.ai.domain.trading.model.aggregate.OrderAggregate;
import cn.bugstack.ai.domain.trading.model.entity.OrderItemEntity;
import cn.bugstack.ai.domain.trading.model.valobj.AfterSaleVO;
import cn.bugstack.ai.domain.trading.model.valobj.OrderEventVO;
import cn.bugstack.ai.domain.trading.service.IAfterSaleQueryService;
import cn.bugstack.ai.domain.trading.service.IOrderEventService;
import cn.bugstack.ai.domain.trading.service.IOrderQueryService;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.http.OrderController;
import cn.bugstack.ai.trigger.http.ProtectedQuotaFilter;
import cn.bugstack.ai.trigger.http.PublicAntiCrawlerFilter;
import cn.bugstack.ai.trigger.http.RequestCorrelationFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import jakarta.servlet.FilterChain;
import java.security.Principal;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.slf4j.MDC;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * Wave 5 Track 5D 安全加固回归套件：
 * 1) RequestCorrelationFilter W3C traceparent 校验、X-Request-ID 防注入与异常/Error 路径 MDC 全量隔离；
 * 2) PublicAntiCrawlerFilter / ProtectedQuotaFilter IP 规范化、防绕过、有界降级与 429/503 线协议契约；
 * 3) OrderQueryCaseImpl / OrderController 租户隔离、鉴权先于查询、分页/控制字符边界与自提摘要脱敏。
 */
class FilterChainAndOrderQueryHardeningTest {

    private static final Pattern W3C_TRACEPARENT = Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");
    private static final Pattern SAFE_REQUEST_ID = Pattern.compile("^[A-Za-z0-9._-]{1,64}$");
    private static final Instant NOW = Instant.parse("2026-12-06T12:00:00Z");

    private final ObjectMapper mapper = new ObjectMapper().registerModule(new JavaTimeModule());

    @AfterEach
    void cleanMdc() {
        MDC.clear();
    }

    // ==================== 1. RequestCorrelationFilter ====================

    @Test
    void requestCorrelationFilterValidatesTraceparentSanitizesRequestIdAndRejectsSmuggledHeaders() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        RequestCorrelationFilter filter = new RequestCorrelationFilter(registry);
        String validTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
        String parentSpanId = "00f067aa0ba902b7";

        // 合法入站 traceparent（允许首尾 HTTP OWS 空格/制表符）透传 traceId 与 flags，生成全新非零 spanId
        MockHttpServletRequest validReq = new MockHttpServletRequest("GET", "/api/v1/orders");
        validReq.addHeader("traceparent", " \t00-" + validTraceId + "-" + parentSpanId + "-00\t ");
        validReq.addHeader("X-Request-ID", "evil\r\nSet-Cookie: session=pwned");
        MockHttpServletResponse validRes = new MockHttpServletResponse();

        AtomicReference<String> seenRequestId = new AtomicReference<>();
        AtomicReference<String> seenTraceparent = new AtomicReference<>();
        filter.doFilter(validReq, validRes, (req, res) -> {
            seenRequestId.set(MDC.get("requestId"));
            seenTraceparent.set(MDC.get("traceparent"));
            ((MockHttpServletResponse) res).setStatus(200);
        });

        String outReqId = validRes.getHeader("X-Request-ID");
        String outTp = validRes.getHeader("traceparent");
        assertNotNull(outReqId);
        assertTrue(SAFE_REQUEST_ID.matcher(outReqId).matches(), "响应 X-Request-ID 必须安全且有界: " + outReqId);
        assertFalse(outReqId.contains("\r") || outReqId.contains("\n") || outReqId.contains("evil"));
        assertEquals(outReqId, seenRequestId.get());
        assertEquals(outTp, seenTraceparent.get());

        var validMatcher = W3C_TRACEPARENT.matcher(outTp);
        assertTrue(validMatcher.matches());
        assertEquals(validTraceId, validMatcher.group(1));
        assertNotEquals(parentSpanId, validMatcher.group(2));
        assertEquals("00", validMatcher.group(3));

        // 各类非法/恶意 traceparent（全零 traceId、全零 spanId、大写、错版本、超长、CRLF、NUL、非 ASCII）必须被拒绝并重新签发
        List<String> maliciousHeaders = List.of(
            "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
            "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
            "01-" + validTraceId + "-" + parentSpanId + "-01",
            "00-" + validTraceId.toUpperCase() + "-" + parentSpanId + "-01",
            "00-" + validTraceId + "-" + parentSpanId + "-01\r\nX-Injected: 1",
            "00-" + validTraceId + "-" + parentSpanId + "-01\0",
            "00-" + validTraceId + "-" + parentSpanId + "-01\u0085",
            " ".repeat(80) + "00-" + validTraceId + "-" + parentSpanId + "-01"
        );
        for (String badTp : maliciousHeaders) {
            MockHttpServletRequest badReq = new MockHttpServletRequest("GET", "/api/v1/products");
            badReq.addHeader("traceparent", badTp);
            badReq.addHeader("X-Request-Id", "a".repeat(200) + "\r\nX-Bad: 1");
            MockHttpServletResponse badRes = new MockHttpServletResponse();
            filter.doFilter(badReq, badRes, (req, res) -> ((MockHttpServletResponse) res).setStatus(200));

            String mintedTp = badRes.getHeader("traceparent");
            String mintedReqId = badRes.getHeader("X-Request-ID");
            assertNotNull(mintedTp);
            var m = W3C_TRACEPARENT.matcher(mintedTp);
            assertTrue(m.matches(), "恶意入站头后必须签发合法 W3C traceparent: " + mintedTp);
            assertNotEquals(validTraceId, m.group(1));
            assertNotEquals("00000000000000000000000000000000", m.group(1));
            assertNotEquals("0000000000000000", m.group(2));
            assertTrue(SAFE_REQUEST_ID.matcher(mintedReqId).matches());
        }

        // 多重冲突 traceparent 走私头必须拒绝并签发干净新 trace
        MockHttpServletRequest smuggledReq = new MockHttpServletRequest("GET", "/api/v1/products");
        smuggledReq.addHeader("traceparent", "00-" + validTraceId + "-" + parentSpanId + "-01");
        smuggledReq.addHeader("traceparent", "00-11111111111111111111111111111111-2222222222222222-01");
        MockHttpServletResponse smuggledRes = new MockHttpServletResponse();
        filter.doFilter(smuggledReq, smuggledRes, (req, res) -> ((MockHttpServletResponse) res).setStatus(200));
        var smuggledMatcher = W3C_TRACEPARENT.matcher(smuggledRes.getHeader("traceparent"));
        assertTrue(smuggledMatcher.matches());
        assertNotEquals(validTraceId, smuggledMatcher.group(1));
        assertNotEquals("11111111111111111111111111111111", smuggledMatcher.group(1));
        assertEquals(0L, registry.snapshot().inFlightRequests());
    }

    @Test
    void requestCorrelationFilterClearsAndRestoresMdcEvenOnRuntimeExceptionAndError() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        RequestCorrelationFilter filter = new RequestCorrelationFilter(registry);

        // 1. 干净 Tomcat 线程上，下游写入额外 MDC 键后抛出 RuntimeException：退出后 MDC 必须全量清空
        MDC.clear();
        MockHttpServletRequest reqRt = new MockHttpServletRequest("GET", "/campus");
        reqRt.setContextPath("/campus");
        MockHttpServletResponse resRt = new MockHttpServletResponse();
        assertThrows(IllegalStateException.class, () ->
            filter.doFilter(reqRt, resRt, (req, res) -> {
                MDC.put("leakedTenant", "merchant-secret");
                throw new IllegalStateException("downstream-boom");
            })
        );
        assertTrue(MDC.getCopyOfContextMap() == null || MDC.getCopyOfContextMap().isEmpty(), "RuntimeException 后不得残留任何 MDC 键");

        // 2. 下游抛出 Error 时同样必须彻底清理 MDC 并归零 inFlight
        MockHttpServletRequest reqErr = new MockHttpServletRequest("POST", "/api/v1/orders");
        MockHttpServletResponse resErr = new MockHttpServletResponse();
        assertThrows(AssertionError.class, () ->
            filter.doFilter(reqErr, resErr, (req, res) -> {
                MDC.put("leakedOrder", "order-999");
                throw new AssertionError("fatal-error");
            })
        );
        assertTrue(MDC.getCopyOfContextMap() == null || MDC.getCopyOfContextMap().isEmpty(), "Error 后不得残留任何 MDC 键");

        // 3. 若调用前已有外层 MDC 上下文，异常后必须精确恢复原上下文且清除请求内新增键
        MDC.put("outerKey", "outer-value");
        MockHttpServletRequest reqNested = new MockHttpServletRequest("GET", "/api/v1/orders");
        MockHttpServletResponse resNested = new MockHttpServletResponse();
        assertThrows(RuntimeException.class, () ->
            filter.doFilter(reqNested, resNested, (req, res) -> {
                MDC.put("innerOnly", "should-disappear");
                throw new RuntimeException("nested-boom");
            })
        );
        assertEquals("outer-value", MDC.get("outerKey"));
        assertNull(MDC.get("innerOnly"));
        assertNull(MDC.get("requestId"));
        assertNull(MDC.get("traceId"));
        assertNull(MDC.get("traceparent"));

        var snap = registry.snapshot();
        assertEquals(0L, snap.inFlightRequests());
        assertEquals(3L, snap.status5xxCount());
    }

    // ==================== 2. PublicAntiCrawlerFilter & ProtectedQuotaFilter ====================

    @Test
    void antiCrawlerFilterNormalizesIpRejectsMatrixBypassAndOverflowPaginationAndEmitsNoStore429() throws Exception {
        AtomicLong clock = new AtomicLong(1_700_000_000_000L);
        List<String> observedSubjects = new ArrayList<>();
        IRequestQuotaRepository recordingQuotas = (policy, subject, permits, seconds) -> {
            observedSubjects.add(subject);
            return 0L;
        };
        PublicAntiCrawlerFilter filter = new PublicAntiCrawlerFilter(mapper, true, recordingQuotas, null, 32, clock::get);
        FilterChain okChain = (req, res) -> ((MockHttpServletResponse) res).setStatus(200);

        // IPv6 方括号+作用域后缀与大小写必须归一化为同一主体键，忽略恶意伪造 X-Forwarded-For / X-Real-IP
        MockHttpServletRequest v6Upper = new MockHttpServletRequest("GET", "/api/v1/products");
        v6Upper.setRemoteAddr("[2001:DB8::1%eth0]");
        v6Upper.addHeader("X-Forwarded-For", "1.1.1.1\r\n" + "9".repeat(5000));
        v6Upper.addHeader("X-Real-IP", "2.2.2.2\0evil");
        filter.doFilter(v6Upper, new MockHttpServletResponse(), okChain);

        MockHttpServletRequest v6Lower = new MockHttpServletRequest("GET", "/api/v1/products;bypass=1");
        v6Lower.setRemoteAddr("2001:db8::1");
        filter.doFilter(v6Lower, new MockHttpServletResponse(), okChain);

        assertEquals(2, observedSubjects.size(), "矩阵参数 /api/v1/products;bypass=1 不得绕过防爬过滤器");
        assertEquals("2001:db8::1", observedSubjects.get(0));
        assertEquals(observedSubjects.get(0), observedSubjects.get(1));

        // 含控制字符或超长 remoteAddr 必须折叠为有界安全摘要键
        MockHttpServletRequest malformedRemote = new MockHttpServletRequest("GET", "/api/v1/discovery/home/");
        malformedRemote.setRemoteAddr("198.51.100.1\r\n" + "x".repeat(500));
        filter.doFilter(malformedRemote, new MockHttpServletResponse(), okChain);
        assertEquals(3, observedSubjects.size());
        String foldedKey = observedSubjects.get(2);
        assertTrue(foldedKey.startsWith("malformed:") && foldedKey.length() <= 32, "异常 remoteAddr 键必须定长安全折叠: " + foldedKey);
        assertFalse(foldedKey.contains("\r") || foldedKey.contains("\n"));

        // 超大数字深分页（Long 溢出）与 pageSize > 100 必须拦截 400 + no-store
        for (Map<String, String> params : List.of(
            Map.of("page", "99999999999999999999999999999"),
            Map.of("size", "101"),
            Map.of("pageSize", "150")
        )) {
            MockHttpServletRequest deepReq = new MockHttpServletRequest("GET", "/api/v1/products/page");
            deepReq.setRemoteAddr("198.51.100.5");
            params.forEach(deepReq::addParameter);
            MockHttpServletResponse deepRes = new MockHttpServletResponse();
            filter.doFilter(deepReq, deepRes, okChain);
            assertEquals(400, deepRes.getStatus());
            assertEquals("no-store", deepRes.getHeader("Cache-Control"));
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), mapper.readTree(deepRes.getContentAsString()).get("code").asText());
        }

        // 恶意爬虫 UA 拒绝：429 + Retry-After >= 1 + Cache-Control: no-store + 安全 JSON 信封
        MockHttpServletRequest botReq = new MockHttpServletRequest("GET", "/api/v1/merchants/public");
        botReq.setRemoteAddr("198.51.100.6");
        botReq.addHeader("User-Agent", "Mozilla/5.0 sqlmap/1.8");
        MockHttpServletResponse botRes = new MockHttpServletResponse();
        filter.doFilter(botReq, botRes, okChain);
        assertEquals(429, botRes.getStatus());
        assertTrue(Integer.parseInt(botRes.getHeader("Retry-After")) >= 1);
        assertEquals("no-store", botRes.getHeader("Cache-Control"));
        JsonNode botBody = mapper.readTree(botRes.getContentAsString());
        assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), botBody.get("code").asText());
        assertFalse(botRes.getContentAsString().contains("Exception"));

        // 健康检查、CSRF 与受保护订单接口绝不被公开防爬过滤器拦截
        for (String bypassPath : List.of("/api/v1/auth/csrf", "/api/v1/admin/observability/health", "/api/v1/orders")) {
            MockHttpServletRequest req = new MockHttpServletRequest("GET", bypassPath);
            req.setRemoteAddr("198.51.100.6");
            req.addHeader("X-Scraper-Bot", "1");
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, okChain);
            assertEquals(200, res.getStatus(), "非公开目录路径不应触发公开防爬: " + bypassPath);
        }
    }

    @Test
    void protectedQuotaFilterBoundsKeysBlocksMatrixBypassPreservesHealthCsrfAndEmitsSafe429And503() throws Exception {
        AtomicLong clock = new AtomicLong(1_700_000_000_000L);
        int maxLocalEntries = 16;
        ProtectedQuotaFilter localFilter = new ProtectedQuotaFilter(null, mapper, true, maxLocalEntries, clock::get);
        FilterChain okChain = (req, res) -> ((MockHttpServletResponse) res).setStatus(200);

        // 1. 高基数超长商户段 + 伪造转发头洪泛：本地窗口严格有界 <= maxLocalEntries
        for (int i = 0; i < 200; i++) {
            String hugeMerchant = "m-" + i + "-" + "A".repeat(400);
            MockHttpServletRequest req = new MockHttpServletRequest("POST", "/api/v1/merchants/" + hugeMerchant + "/orders/o1/verify");
            int seq = i;
            req.setUserPrincipal(() -> "staff-" + seq);
            req.addHeader("X-Forwarded-For", "10.0." + (i / 250) + "." + (i % 250));
            MockHttpServletResponse res = new MockHttpServletResponse();
            localFilter.doFilter(req, res, okChain);
            assertEquals(200, res.getStatus());
            assertTrue(localFilter.localWindowCount() <= maxLocalEntries, "保护配额本地桶不得突破上限");
        }

        // 2. 矩阵参数路径 /api/v1/ai/chat;x=1 仍计入同一用户配额，第 11 次触发 429 + Retry-After + Cache-Control: no-store
        for (int i = 0; i < 10; i++) {
            MockHttpServletRequest aiReq = new MockHttpServletRequest("POST", i % 2 == 0 ? "/api/v1/ai/chat" : "/api/v1/ai/chat;bypass=1");
            aiReq.setUserPrincipal(() -> "quota-buyer-1");
            MockHttpServletResponse aiRes = new MockHttpServletResponse();
            localFilter.doFilter(aiReq, aiRes, okChain);
            assertEquals(200, aiRes.getStatus());
        }
        MockHttpServletRequest aiBlocked = new MockHttpServletRequest("POST", "/api/v1/ai/chat;bypass=2");
        aiBlocked.setUserPrincipal(() -> "quota-buyer-1");
        MockHttpServletResponse aiBlockedRes = new MockHttpServletResponse();
        localFilter.doFilter(aiBlocked, aiBlockedRes, okChain);
        assertEquals(429, aiBlockedRes.getStatus());
        assertTrue(Integer.parseInt(aiBlockedRes.getHeader("Retry-After")) >= 1);
        assertEquals("no-store", aiBlockedRes.getHeader("Cache-Control"));
        assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), mapper.readTree(aiBlockedRes.getContentAsString()).get("code").asText());

        // 3. 已认证用户的 CSRF 与健康端点绝不受 ProtectedQuotaFilter 限流影响
        for (String safePath : List.of("/api/v1/auth/csrf", "/api/v1/admin/observability/health", "/api/v1/orders")) {
            MockHttpServletRequest safeReq = new MockHttpServletRequest("GET", safePath);
            safeReq.setUserPrincipal(() -> "quota-buyer-1");
            MockHttpServletResponse safeRes = new MockHttpServletResponse();
            localFilter.doFilter(safeReq, safeRes, okChain);
            assertEquals(200, safeRes.getStatus());
        }

        // 4. 运行期 Redis 故障返回 503 + no-store + 安全错误码，绝不泄露底层异常/凭据正文
        ProtectedQuotaFilter failingFilter = new ProtectedQuotaFilter(
            (policy, subject, permits, seconds) -> {
                throw new IllegalStateException("redis://secret-password@internal-redis:6379 refused");
            },
            mapper,
            true
        );
        MockHttpServletRequest failReq = new MockHttpServletRequest("POST", "/api/v1/ai/chat/stream");
        failReq.setUserPrincipal(() -> "quota-buyer-2");
        MockHttpServletResponse failRes = new MockHttpServletResponse();
        failingFilter.doFilter(failReq, failRes, okChain);
        assertEquals(503, failRes.getStatus());
        assertEquals("no-store", failRes.getHeader("Cache-Control"));
        String failBody = failRes.getContentAsString();
        assertEquals(ResponseCode.UN_ERROR.getCode(), mapper.readTree(failBody).get("code").asText());
        assertFalse(failBody.contains("secret-password"));
        assertFalse(failBody.contains("internal-redis"));

        // 5. 推进时钟越过窗口后，本地配额自动过期恢复
        clock.addAndGet(61_000L);
        MockHttpServletResponse recovered = new MockHttpServletResponse();
        localFilter.doFilter(aiBlocked, recovered, okChain);
        assertEquals(200, recovered.getStatus());
    }

    // ==================== 3. OrderQueryCaseImpl & OrderController ====================

    @Test
    void orderQueryCaseEnforcesBuyerMerchantAdminIsolationAndAuthBeforeParams() {
        var orders = mock(IOrderQueryService.class);
        var afterSales = mock(IAfterSaleQueryService.class);
        var fulfillment = mock(IFulfillmentService.class);
        var events = mock(IOrderEventService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var accounts = mock(IUserAccountService.class);
        var clock = Clock.fixed(NOW, ZoneOffset.UTC);

        var useCase = new OrderQueryCaseImpl(orders, afterSales, fulfillment, events, merchants, access, accounts, clock);

        // 1. 匿名/空白/含控制字符 actor 立即以 A0004 失败闭合，不触发任何下游查询
        for (String badActor : java.util.Arrays.asList(null, "", "   ", "buyer\r\n1")) {
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> useCase.mine(badActor, null, 1, 20));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> useCase.detail(badActor, "ord-1"));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> useCase.merchant(badActor, "m1", null, 1, 20, ""));
            assertAppCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> useCase.platform(badActor, null, 1, 20, ""));
        }
        verifyNoInteractions(orders, afterSales, fulfillment, events, merchants);

        // 2. 跨买家 detail 失败闭合（非本人、非管理员、无订单商户 order.read 权限 -> AUTH_FORBIDDEN）
        OrderAggregate victimOrder = sampleOrder("ord-victim", "buyer-victim", "m-a");
        when(orders.order("ord-victim")).thenReturn(victimOrder);
        when(access.isAdmin("buyer-attacker")).thenReturn(false);
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("buyer-attacker", "m-a", "order.read");
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.detail("buyer-attacker", "ord-victim"));
        verifyNoInteractions(fulfillment, afterSales, events, merchants);

        // 3. 跨商户成员访问 m-a 订单详情失败闭合；缺失订单返回 NOT_FOUND 而非 NPE
        when(access.isAdmin("merchant-b-staff")).thenReturn(false);
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("merchant-b-staff", "m-a", "order.read");
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.detail("merchant-b-staff", "ord-victim"));

        when(orders.order("ord-missing")).thenReturn(null);
        assertAppCode(ResponseCode.NOT_FOUND, () -> useCase.detail("buyer-victim", "ord-missing"));

        // 4. 管理员端点必须在参数校验/查询前先校验 requireAdmin
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("non-admin");
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.platform("non-admin", "PAID\n", -1, 999, "bad\r\nq"));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.platformAfterSales("non-admin", null, 0, 500));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.statistics("non-admin", null));
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.operationsStatistics("non-admin", null, 999, "bad"));

        // 5. 商户端点必须在分页/查询前先校验 order.read
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("outsider", "m-a", "order.read");
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.merchant("outsider", "m-a", null, 0, 500, "q\n", "READY"));

        // 6. 纵深防御：即使下游仓储误返回跨买家/跨商户行，Case 层也必须失败闭合拒绝泄露
        when(orders.orders("buyer-a", null, null, 1, 20, "")).thenReturn(List.of(sampleOrder("ord-leak", "buyer-b", "m-a")));
        when(orders.countOrders("buyer-a", null, null, "")).thenReturn(1L);
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.mine("buyer-a", null, 1, 20));

        when(orders.orders(null, "m-a", null, 1, 20, "")).thenReturn(List.of(sampleOrder("ord-cross-m", "buyer-a", "m-b")));
        when(orders.countOrders(null, "m-a", null, "")).thenReturn(1L);
        assertAppCode(ResponseCode.AUTH_FORBIDDEN, () -> useCase.merchant("owner-a", "m-a", null, 1, 20, ""));

        // 7. 商户售后历程：跨商户订单拒绝 NOT_FOUND，且只返回归属该订单的事件
        OrderAggregate otherMerchantOrder = sampleOrder("ord-other-m", "buyer-x", "m-b");
        when(orders.order("ord-other-m")).thenReturn(otherMerchantOrder);
        assertAppCode(ResponseCode.NOT_FOUND, () -> useCase.merchantAfterSaleHistory("owner-a", "m-a", "ord-other-m"));
    }

    @Test
    void orderQueryCaseEnforcesPaginationSanitizationAndScrubsPickupSecretsAndCrossTenantAttachments() {
        var orders = mock(IOrderQueryService.class);
        var afterSales = mock(IAfterSaleQueryService.class);
        var fulfillment = mock(IFulfillmentService.class);
        var events = mock(IOrderEventService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var accounts = mock(IUserAccountService.class);
        var clock = Clock.fixed(NOW, ZoneOffset.UTC);

        var useCase = new OrderQueryCaseImpl(orders, afterSales, fulfillment, events, merchants, access, accounts, clock);

        // 1. 分页边界与控制字符/超长查询参数拦截（均在落库前拒绝 0002）
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.mine("buyer-1", null, 0, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.mine("buyer-1", null, 10001, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.mine("buyer-1", null, 1, 0));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.mine("buyer-1", null, 1, 101));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.mine("buyer-1", "PAID\r\n", 1, 20));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.merchant("owner-1", "m1", null, 1, 20, "q\0evil"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.merchant("owner-1", "m1", null, 1, 20, "x".repeat(101)));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.merchant("owner-1", "m1", null, 1, 20, "", "READY\n"));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.platform("admin-1", null, 1, 101, ""));
        assertAppCode(ResponseCode.ILLEGAL_PARAMETER, () -> useCase.detail("buyer-1", "ord-1\r\n"));
        verifyNoInteractions(orders, afterSales, fulfillment, events, merchants);

        // 2. 读视图剥离自提凭证摘要/PIN 摘要，并过滤错配跨租户自提/售后/时间线事件
        OrderAggregate ownOrder = sampleOrder("ord-1", "buyer-1", "m1");
        PickupVO secretPickup = new PickupVO(
            "pk-1",
            "ord-1",
            "m1",
            "store-1",
            "buyer-1",
            "READY",
            "a".repeat(64),
            NOW.plusSeconds(600),
            "A-108",
            "b".repeat(64)
        );
        AfterSaleVO mismatchedRefund = new AfterSaleVO("as-evil", "ord-1", "buyer-other", "m-other", "REQUESTED", "leak", "", NOW);
        OrderEventVO ownEvent = new OrderEventVO("ev-1", "ord-1", null, "ORDER_PAID", NOW, "buyer-1", "BUYER", "支付完成");
        OrderEventVO foreignEvent = new OrderEventVO("ev-2", "ord-foreign", null, "ORDER_PAID", NOW, "buyer-2", "BUYER", "跨单泄露");

        when(orders.order("ord-1")).thenReturn(ownOrder);
        when(fulfillment.pickupsByOrders(List.of("ord-1"))).thenReturn(List.of(secretPickup));
        when(afterSales.afterSalesByOrders(List.of("ord-1"))).thenReturn(List.of(mismatchedRefund));
        when(merchants.findAll(List.of("m1"))).thenReturn(List.of(new MerchantVO("m1", null, "一食堂", "餐饮", "ACTIVE", "store-1", "一楼", "校园", "", "", "")));
        when(events.eventsByOrders(List.of("ord-1"))).thenReturn(Map.of("ord-1", List.of(ownEvent, foreignEvent)));
        when(orders.reviewedOrderIds(List.of("ord-1"))).thenReturn(Set.of());

        OrderReadModel view = useCase.detail("buyer-1", "ord-1");
        assertNotNull(view.pickup());
        assertEquals("A-108", view.pickup().pickupCode());
        assertNull(view.pickup().credentialHash(), "只读模型绝不得携带自提凭证摘要");
        assertNull(view.pickup().pinHash(), "只读模型绝不得携带自提 6 位码摘要");
        assertNull(view.afterSale(), "跨商户/跨买家错配的售后记录必须被剔除");
        assertEquals(1, view.events().size(), "跨订单时间线事件必须被过滤");
        assertEquals("ev-1", view.events().get(0).id());
    }

    @Test
    void orderControllerEnforcesAuthBoundsAndWireContractEndToEndViaMockMvc() throws Exception {
        var orders = mock(IOrderQueryService.class);
        var afterSales = mock(IAfterSaleQueryService.class);
        var fulfillment = mock(IFulfillmentService.class);
        var events = mock(IOrderEventService.class);
        var merchants = mock(IMerchantService.class);
        var access = mock(IAccessService.class);
        var accounts = mock(IUserAccountService.class);
        var clock = Clock.fixed(NOW, ZoneOffset.UTC);

        var queryCase = new OrderQueryCaseImpl(orders, afterSales, fulfillment, events, merchants, access, accounts, clock);
        var controller = new OrderController();
        ReflectionTestUtils.setField(controller, "query", queryCase);
        ReflectionTestUtils.setField(controller, "checkoutCase", mock(ICheckoutCase.class));
        ReflectionTestUtils.setField(controller, "lifecycle", mock(IOrderLifecycleCase.class));

        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        // 1. 未登录或空白 Principal 拒绝 A0004
        mvc.perform(get("/api/v1/orders/page")).andExpect(status().isOk()).andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));
        mvc
            .perform(get("/api/v1/orders/page").principal(() -> "   "))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_UNAUTHENTICATED.getCode()));

        // 2. 非法分页参数通过 Controller 返回 0002（而非 0001 / IllegalArgumentException）
        mvc
            .perform(get("/api/v1/orders/page").param("page", "0").param("size", "20").principal(() -> "buyer-1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));
        mvc
            .perform(get("/api/v1/orders/page").param("page", "1").param("size", "101").principal(() -> "buyer-1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.ILLEGAL_PARAMETER.getCode()));

        // 3. 非管理员调用 /api/v1/admin/orders/page（即便带非法分页）必须先触发 requireAdmin -> A0006
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("student-1");
        mvc
            .perform(get("/api/v1/admin/orders/page").param("page", "-5").param("size", "999").principal(() -> "student-1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));

        // 4. 跨商户调用 /api/v1/merchants/{merchantId}/orders/page 拒绝 A0006
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requirePermission("merchant-b", "m-a", "order.read");
        mvc
            .perform(get("/api/v1/merchants/m-a/orders/page").principal(() -> "merchant-b"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_FORBIDDEN.getCode()));

        // 5. 合法买家查询详情：响应 JSON 包含公开排队号 pickupCode，绝不出现 pinHash / credentialHash / pinCode
        OrderAggregate ownOrder = sampleOrder("ord-http-1", "buyer-1", "m1");
        when(orders.order("ord-http-1")).thenReturn(ownOrder);
        when(fulfillment.pickupsByOrders(List.of("ord-http-1"))).thenReturn(
            List.of(new PickupVO("pk-h1", "ord-http-1", "m1", "s1", "buyer-1", "READY", "c".repeat(64), NOW.plusSeconds(300), "B-202", "d".repeat(64)))
        );
        when(afterSales.afterSalesByOrders(List.of("ord-http-1"))).thenReturn(List.of());
        when(merchants.findAll(List.of("m1"))).thenReturn(List.of(new MerchantVO("m1", null, "校园书店", "文具", "ACTIVE", "s1", "主店", "南区", "", "", "")));
        when(events.eventsByOrders(List.of("ord-http-1"))).thenReturn(Map.of());
        when(orders.reviewedOrderIds(List.of("ord-http-1"))).thenReturn(Set.of());

        MvcResult detailResult = mvc
            .perform(get("/api/v1/orders/ord-http-1").principal(() -> "buyer-1"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value(ResponseCode.SUCCESS.getCode()))
            .andExpect(jsonPath("$.data.orderId").value("ord-http-1"))
            .andExpect(jsonPath("$.data.pickup.pickupCode").value("B-202"))
            .andReturn();

        String body = detailResult.getResponse().getContentAsString();
        assertFalse(body.contains("pinHash"));
        assertFalse(body.contains("credentialHash"));
        assertFalse(body.contains("pinCode"));
        assertFalse(body.contains("c".repeat(32)));
        assertFalse(body.contains("d".repeat(32)));
    }

    private static OrderAggregate sampleOrder(String orderId, String buyerId, String merchantId) {
        return new OrderAggregate(
            orderId,
            buyerId,
            merchantId,
            "store-1",
            List.of(new OrderItemEntity("sku-1", "校园咖啡", "中杯", 1200L, 1, "/media/coffee.png")),
            "PAID",
            NOW.plusSeconds(900),
            NOW
        );
    }

    private static void assertAppCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }
}
