package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

import cn.bugstack.ai.cases.identity.impl.AuditQueryCaseImpl;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogPageVO;
import cn.bugstack.ai.domain.identity.model.valobj.AuditLogVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.service.IAccessService;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.infrastructure.dao.IAccessDao;
import cn.bugstack.ai.infrastructure.dao.po.AuditLogPO;
import cn.bugstack.ai.trigger.http.AuditController;
import cn.bugstack.ai.trigger.http.ObservabilityController;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsEndpoint;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.http.RequestCorrelationFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import java.security.Principal;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.apache.ibatis.session.SqlSession;
import org.apache.ibatis.session.SqlSessionFactory;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.slf4j.MDC;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

/**
 * 覆盖只读审计日志垂直切片（H2+MyBatis SQL、领域 RBAC 隔离、游标分页、合规脱敏）与全栈可观测性（W3C traceparent、有界分位指标、Prometheus 导出）。
 */
class AuditAndObservabilityTest {

    private static final Pattern W3C_TRACEPARENT = Pattern.compile("^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$");

    private AccessServiceImpl newAccessService(IAccessRepository repo) {
        return new AccessServiceImpl(repo, mock(IRoleRepository.class), mock(IUserAccountService.class), Clock.systemUTC());
    }

    @Test
    void auditMapperExecutesCursorPaginationAndFiltersOnRealH2Jdbc() throws Exception {
        var ds = new DriverManagerDataSource("jdbc:h2:mem:" + UUID.randomUUID() + ";MODE=MySQL;DB_CLOSE_DELAY=-1", "sa", "");
        try (Connection conn = ds.getConnection(); var stmt = conn.createStatement()) {
            stmt.execute(
                "CREATE TABLE sys_audit (" +
                "id VARCHAR(36) PRIMARY KEY, actor_user_id VARCHAR(36) NOT NULL, action VARCHAR(80) NOT NULL, " +
                "target_id VARCHAR(64) NOT NULL, merchant_id VARCHAR(36), detail VARCHAR(1000) NOT NULL, " +
                "created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))"
            );
            Instant t1 = Instant.parse("2026-11-12T10:00:00.100Z");
            Instant t2 = Instant.parse("2026-11-12T10:01:00.200Z");
            Instant t3 = Instant.parse("2026-11-12T10:02:00.300Z");
            // 包含同毫秒记录（a-2 与 a-1）以验证 (created_at DESC, id DESC) 游标稳定无漏行/重复行
            insertAudit(conn, "a-4", "admin-1", "PRODUCT_FORCE_UNPUBLISH", "p-1", null, "平台下架违规商品", t3);
            insertAudit(conn, "a-3", "owner-b", "REFUND_APPROVED", "o-b1", "m-b", "商户B同意退款", t2);
            insertAudit(conn, "a-2", "owner-a", "REFUND_APPROVED", "o-a2", "m-a", "商户A同意退款2 联系 13812345678", t1);
            insertAudit(conn, "a-1", "owner-a", "PICKUP_COMPLETED", "o-a1", "m-a", "商户A核销完成", t1);
        }

        SqlSessionFactoryBean factoryBean = new SqlSessionFactoryBean();
        factoryBean.setDataSource(ds);
        factoryBean.setMapperLocations(new ClassPathResource("mybatis/mapper/iaccessdao_mapper.xml"));
        var cfg = new org.apache.ibatis.session.Configuration();
        cfg.setMapUnderscoreToCamelCase(true);
        factoryBean.setConfiguration(cfg);
        SqlSessionFactory factory = factoryBean.getObject();
        assertNotNull(factory);

        try (SqlSession session = factory.openSession()) {
            IAccessDao dao = session.getMapper(IAccessDao.class);

            // 1. 平台全量分页（每页 2 条，共 4 条）
            List<AuditLogPO> page1 = dao.auditLogs(null, null, null, null, null, null, null, 3);
            assertEquals(3, page1.size());
            assertEquals(List.of("a-4", "a-3"), List.of(page1.get(0).getId(), page1.get(1).getId()));
            assertNull(page1.get(0).getMerchantId());

            AuditLogPO lastOfPage1 = page1.get(1);
            List<AuditLogPO> page2 = dao.auditLogs(null, null, null, null, null, lastOfPage1.getCreatedAt(), lastOfPage1.getId(), 3);
            assertEquals(2, page2.size());
            assertEquals(List.of("a-2", "a-1"), List.of(page2.get(0).getId(), page2.get(1).getId()));

            // 2. 同毫秒游标断点：从 a-2 继续向后翻页，应精确命中 a-1
            List<AuditLogPO> tieBreak = dao.auditLogs("m-a", null, null, null, null, page2.get(0).getCreatedAt(), "a-2", 5);
            assertEquals(1, tieBreak.size());
            assertEquals("a-1", tieBreak.get(0).getId());

            // 3. 商户 + 动作 + 目标过滤
            List<AuditLogPO> filtered = dao.auditLogs("m-a", "REFUND_APPROVED", "o-a2", null, null, null, null, 10);
            assertEquals(1, filtered.size());
            assertEquals("a-2", filtered.get(0).getId());
            assertEquals("m-a", filtered.get(0).getMerchantId());
        }
    }

    private static void insertAudit(
        Connection conn,
        String id,
        String actor,
        String action,
        String targetId,
        String merchantId,
        String detail,
        Instant createdAt
    ) throws Exception {
        try (
            PreparedStatement ps = conn.prepareStatement(
                "INSERT INTO sys_audit(id,actor_user_id,action,target_id,merchant_id,detail,created_at) VALUES(?,?,?,?,?,?,?)"
            )
        ) {
            ps.setString(1, id);
            ps.setString(2, actor);
            ps.setString(3, action);
            ps.setString(4, targetId);
            ps.setString(5, merchantId);
            ps.setString(6, detail);
            ps.setTimestamp(7, Timestamp.from(createdAt));
            ps.executeUpdate();
        }
    }

    @Test
    void auditServiceEnforcesStrictRbacIsolationCursorAndSanitization() {
        IAccessRepository repo = mock(IAccessRepository.class);
        AccessServiceImpl access = newAccessService(repo);

        when(repo.isAdmin("admin-1")).thenReturn(true);
        when(repo.isAdmin("student-1")).thenReturn(false);
        when(repo.member("owner-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "owner-a", "OWNER", "ACTIVE"));
        when(repo.member("clerk-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "clerk-a", "CLERK", "ACTIVE"));
        when(repo.member("revoked-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "revoked-a", "OWNER", "REVOKED"));
        when(repo.member("owner-b", "m-a", false)).thenReturn(null);

        Instant ts1 = Instant.parse("2026-11-12T10:02:00.500Z");
        Instant ts2 = Instant.parse("2026-11-12T10:01:00.250Z");
        when(repo.auditLogs(isNull(), isNull(), isNull(), isNull(), isNull(), isNull(), isNull(), eq(2))).thenReturn(
            List.of(
                new AuditLogVO("id-2", "admin-1", "PRODUCT_FORCE_UNPUBLISH", "p-1", null, "联系 13812345678 / alice@campus.edu.cn Bearer abcdef123456", ts1),
                new AuditLogVO("id-1", "owner-a", "REFUND_APPROVED", "o-1", "m-a", "sk-live9876543210 password=secretValue", ts2)
            )
        );

        // 1. 管理员可见平台级(null)与商户级日志，并正确生成游标与脱敏 detail
        AuditLogPageVO adminPage = access.adminAuditLogs("admin-1", null, null, null, null, null, null, 1);
        assertTrue(adminPage.hasNext());
        assertEquals(ts1.toEpochMilli() + "_id-2", adminPage.nextCursor());
        assertEquals(1, adminPage.items().size());
        assertNull(adminPage.items().get(0).merchantId());
        String sanitized = adminPage.items().get(0).detail();
        assertTrue(sanitized.contains("138****5678"));
        assertFalse(sanitized.contains("13812345678"));
        assertTrue(sanitized.contains("a***@campus.edu.cn"));
        assertFalse(sanitized.contains("alice@campus.edu.cn"));
        assertTrue(sanitized.contains("Bearer ***"));
        assertFalse(sanitized.contains("abcdef123456"));

        // 2. 非管理员拒绝访问平台审计
        assertEquals("A0006", assertThrows(AppException.class, () -> access.adminAuditLogs("student-1", null, null, null, null, null, null, 20)).getCode());

        // 3. 店员、被撤销成员、他店 Owner 均不可访问 m-a 审计
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("clerk-a", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("revoked-a", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("owner-b", "m-a", null, null, null, null, null, 20)).getCode());

        // 4. 商户 Owner 防御性隔离：即使仓储意外返回 null 或其他商户行，也会被严格过滤
        when(repo.auditLogs(eq("m-a"), isNull(), isNull(), isNull(), isNull(), isNull(), isNull(), eq(11))).thenReturn(
            List.of(
                new AuditLogVO("leak-null", "admin-1", "CATEGORY_CHANGED", "c-1", null, "不应泄露", ts1),
                new AuditLogVO("leak-other", "owner-b", "REFUND_APPROVED", "o-b", "m-b", "不应泄露", ts1),
                new AuditLogVO("ok-a", "owner-a", "REFUND_APPROVED", "o-a", "m-a", "正常记录 sk-abcdef123456", ts2)
            )
        );
        AuditLogPageVO merchantPage = access.merchantAuditLogs("owner-a", "m-a", null, null, null, null, null, 10);
        assertFalse(merchantPage.hasNext());
        assertNull(merchantPage.nextCursor());
        assertEquals(1, merchantPage.items().size());
        assertEquals("ok-a", merchantPage.items().get(0).id());
        assertEquals("m-a", merchantPage.items().get(0).merchantId());
        assertEquals("正常记录 sk-***", merchantPage.items().get(0).detail());

        // 5. 非法游标、非法分页尺寸与倒置时间区间一律返回 ILLEGAL_PARAMETER (0002)
        for (String badCursor : List.of("bad", "abc_123", "123_", "   ", "123_bad!id", "-1_id")) {
            assertEquals(
                "0002",
                assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, badCursor, 20)).getCode(),
                "cursor=" + badCursor
            );
        }
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, null, 0)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, null, 101)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, ts1, ts2, null, 20)).getCode());
    }

    @Test
    void auditDetailSanitizerMasksSensitiveDataAndTruncatesCleanly() {
        String raw = "退款联系 13987654321，邮箱 ops.user@example.com，Authorization: Bearer secretToken999，key=sk-prod99887766，password=topSecret123";
        String out = AccessServiceImpl.sanitizeAuditDetail(raw);
        assertTrue(out.contains("139****4321"));
        assertTrue(out.contains("o***@example.com"));
        assertTrue(out.contains("Bearer ***"));
        assertTrue(out.contains("sk-***"));
        assertTrue(out.contains("password=***"));
        assertFalse(out.contains("13987654321"));
        assertFalse(out.contains("ops.user"));
        assertFalse(out.contains("secretToken999"));
        assertFalse(out.contains("prod99887766"));
        assertFalse(out.contains("topSecret123"));

        String longText = "操作记录".repeat(200);
        String truncated = AccessServiceImpl.sanitizeAuditDetail(longText);
        assertEquals(500, truncated.length());
        assertTrue(truncated.endsWith("..."));
        assertEquals("", AccessServiceImpl.sanitizeAuditDetail(null));
    }

    @Test
    void auditControllerHandlesHttpEndpointsAndRejectsInvalidDatesAndUnauthenticated() throws Exception {
        IAccessService access = mock(IAccessService.class);
        AuditQueryCaseImpl queryCase = new AuditQueryCaseImpl(access);
        AuditController controller = new AuditController();
        ReflectionTestUtils.setField(controller, "auditQuery", queryCase);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller).build();

        Instant ts = Instant.parse("2026-11-12T08:00:00Z");
        when(access.adminAuditLogs(eq("admin-1"), eq("m-1"), eq("REFUND_APPROVED"), isNull(), any(), any(), isNull(), eq(20))).thenReturn(
            new AuditLogPageVO(List.of(new AuditLogVO("a-1", "admin-1", "REFUND_APPROVED", "o-1", "m-1", "同意退款", ts)), 20, false, null)
        );
        when(access.merchantAuditLogs(eq("owner-1"), eq("m-path"), isNull(), isNull(), isNull(), isNull(), isNull(), eq(20))).thenReturn(
            new AuditLogPageVO(List.of(new AuditLogVO("a-2", "owner-1", "PICKUP_COMPLETED", "o-2", "m-path", "完成核销", ts)), 20, false, null)
        );

        Principal adminPrincipal = () -> "admin-1";
        Principal ownerPrincipal = () -> "owner-1";

        mvc
            .perform(
                get("/api/v1/admin/audit-logs")
                    .param("merchantId", "m-1")
                    .param("action", "REFUND_APPROVED")
                    .param("from", "2026-11-12")
                    .param("to", "2026-11-12T23:59:59Z")
                    .principal(adminPrincipal)
            )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.items[0].id").value("a-1"))
            .andExpect(jsonPath("$.data.hasNext").value(false));

        // 即使恶意附带 query merchantId=m-other，商户审计接口也只使用路径参数 m-path
        mvc
            .perform(get("/api/v1/merchants/m-path/audit-logs").param("merchantId", "m-other").principal(ownerPrincipal))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.items[0].merchantId").value("m-path"));
        verify(access).merchantAuditLogs(eq("owner-1"), eq("m-path"), isNull(), isNull(), isNull(), isNull(), isNull(), eq(20));

        // 非法时间格式返回业务码 0002
        mvc
            .perform(get("/api/v1/admin/audit-logs").param("from", "not-a-date").principal(adminPrincipal))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0002"));

        // 未登录拒绝返回 A0004
        mvc.perform(get("/api/v1/admin/audit-logs")).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("A0004"));
    }

    @Test
    void requestCorrelationFilterPropagatesValidTraceparentRejectsMalformedAndRecordsMetrics() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        RequestCorrelationFilter filter = new RequestCorrelationFilter(registry);

        // 1. 合法入站 W3C traceparent：保留 traceId，生成全新 spanId，忽略客户端伪造的 X-Request-ID
        String incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
        String incomingParentSpan = "00f067aa0ba902b7";
        MockHttpServletRequest req1 = new MockHttpServletRequest("GET", "/api/v1/products/11111111-1111-1111-1111-111111111111");
        req1.addHeader("traceparent", "00-" + incomingTraceId + "-" + incomingParentSpan + "-01");
        req1.addHeader("X-Request-ID", "forged-client-id");
        MockHttpServletResponse res1 = new MockHttpServletResponse();

        AtomicReference<String> mdcTraceId = new AtomicReference<>();
        AtomicReference<String> mdcSpanId = new AtomicReference<>();
        AtomicReference<String> mdcRequestId = new AtomicReference<>();

        FilterChain okChain = (r, s) -> {
            mdcTraceId.set(MDC.get("traceId"));
            mdcSpanId.set(MDC.get("spanId"));
            mdcRequestId.set(MDC.get("requestId"));
            ((MockHttpServletResponse) s).setStatus(200);
        };
        filter.doFilter(req1, res1, okChain);

        assertEquals(incomingTraceId, mdcTraceId.get());
        assertNotNull(mdcSpanId.get());
        assertNotEquals(incomingParentSpan, mdcSpanId.get());
        assertNotEquals("forged-client-id", mdcRequestId.get());
        assertEquals(mdcRequestId.get(), res1.getHeader("X-Request-ID"));
        String outTp1 = res1.getHeader("traceparent");
        assertNotNull(outTp1);
        var m1 = W3C_TRACEPARENT.matcher(outTp1);
        assertTrue(m1.matches());
        assertEquals(incomingTraceId, m1.group(1));
        assertEquals(mdcSpanId.get(), m1.group(2));
        // MDC 在请求结束后已清理
        assertNull(MDC.get("traceId"));
        assertNull(MDC.get("spanId"));
        assertNull(MDC.get("requestId"));

        // 2. 全零或非法 traceparent：服务端签发全新非零 traceId，且下游抛出异常时仍记录 500 并归零 inFlight
        MockHttpServletRequest req2 = new MockHttpServletRequest("POST", "/api/v1/orders");
        req2.addHeader("traceparent", "00-00000000000000000000000000000000-00f067aa0ba902b7-01");
        MockHttpServletResponse res2 = new MockHttpServletResponse();
        assertThrows(
            ServletException.class,
            () -> filter.doFilter(req2, res2, (r, s) -> {
                throw new ServletException("boom");
            })
        );
        String outTp2 = res2.getHeader("traceparent");
        assertNotNull(outTp2);
        var m2 = W3C_TRACEPARENT.matcher(outTp2);
        assertTrue(m2.matches());
        assertNotEquals("00000000000000000000000000000000", m2.group(1));
        assertNull(MDC.get("traceId"));

        var snap = registry.snapshot();
        assertEquals(0L, snap.inFlightRequests());
        assertEquals(2L, snap.totalRequests());
        assertEquals(1L, snap.status2xxCount());
        assertEquals(1L, snap.status5xxCount());
        assertTrue(snap.routes().stream().anyMatch(r -> r.route().equals("/api/v1/products/{id}") && r.status2xx() == 1));
        assertTrue(snap.routes().stream().anyMatch(r -> r.route().equals("/api/v1/orders") && r.status5xx() == 1));
    }

    @Test
    void observabilityMetricsRegistryBoundsCardinalityComputesPercentilesAndRendersPrometheus() {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        // 路径归一化验证
        assertEquals("/api/v1/products/page", ObservabilityMetricsRegistry.normalizePath("/api/v1/products/page?page=1"));
        assertEquals("/api/v1/products/{id}", ObservabilityMetricsRegistry.normalizePath("/api/v1/products/11111111-1111-1111-1111-111111111111"));
        assertEquals("/api/v1/merchants/{id}/audit-logs", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/m-abc-99/audit-logs"));
        assertEquals("/api/v1/merchants/public/page", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/public/page"));
        assertEquals("/api/v1/merchants/public/{id}", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/public/merchant-xyz"));

        // 写入 600 个样本超过 512 环形缓冲容量，验证 P50/P95/P99 单调且准确
        for (int i = 1; i <= 600; i++) {
            registry.recordHttpRequest("GET", "/api/v1/discovery/home", 200, i * 1_000_000L);
        }
        registry.incrementCounter("audit_queries_total", 3);

        // 写入 160 条高基数未知路径，验证总路由桶受上限保护并折入 /_other
        for (int i = 0; i < 160; i++) {
            registry.recordHttpRequest("GET", "/unknown-route-" + i, 404, 2_000_000L);
        }

        var snap = registry.snapshot();
        assertTrue(snap.routes().size() <= 130, "route buckets must remain bounded: " + snap.routes().size());
        assertTrue(snap.routes().stream().anyMatch(r -> r.route().equals("/_other")));
        var home = snap.routes().stream().filter(r -> r.route().equals("/api/v1/discovery/home")).findFirst().orElseThrow();
        assertEquals(600L, home.count());
        assertTrue(home.p50LatencyMs() <= home.p95LatencyMs());
        assertTrue(home.p95LatencyMs() <= home.p99LatencyMs());
        assertTrue(home.p99LatencyMs() <= home.maxLatencyMs());
        // 最近 512 样本覆盖 [89ms .. 600ms]，P50 约 344ms，P99 约 595ms
        assertTrue(home.p50LatencyMs() >= 300.0 && home.p50LatencyMs() <= 380.0);
        assertTrue(home.p99LatencyMs() >= 580.0 && home.p99LatencyMs() <= 600.0);

        String prom = registry.renderPrometheus();
        assertTrue(prom.contains("# TYPE campus_http_requests_total counter"));
        assertTrue(prom.contains("campus_http_requests_total{method=\"GET\",route=\"/api/v1/discovery/home\",status_class=\"2xx\"} 600"));
        assertTrue(prom.contains("campus_http_request_duration_ms{method=\"GET\",route=\"/api/v1/discovery/home\",quantile=\"0.99\"}"));
        assertTrue(prom.contains("campus_http_inflight_requests 0"));
        assertTrue(prom.contains("campus_jvm_memory_used_bytes{area=\"heap\"}"));
        assertTrue(prom.contains("campus_jvm_threads_live "));
        assertTrue(prom.contains("campus_business_events_total{name=\"audit_queries_total\"} 3"));
    }

    @Test
    void observabilityEndpointsRequirePlatformAdminStrictly() throws Exception {
        IAccessService access = mock(IAccessService.class);
        doNothing().when(access).requireAdmin("admin-1");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("student-1");

        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        registry.recordHttpRequest("GET", "/api/v1/categories", 200, 5_000_000L);

        ObservabilityController controller = new ObservabilityController();
        ReflectionTestUtils.setField(controller, "access", access);
        ReflectionTestUtils.setField(controller, "metrics", registry);
        ObservabilityMetricsEndpoint endpoint = new ObservabilityMetricsEndpoint(access, registry);

        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint).build();
        Principal admin = () -> "admin-1";
        Principal student = () -> "student-1";

        // 管理员 JSON 快照
        mvc
            .perform(get("/api/v1/admin/observability/snapshot").principal(admin))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.totalRequests").value(1))
            .andExpect(jsonPath("$.data.routes[0].route").value("/api/v1/categories"));

        // 非管理员与匿名 JSON 快照拒绝
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(student)).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("A0006"));
        mvc.perform(get("/api/v1/admin/observability/snapshot")).andExpect(status().isOk()).andExpect(jsonPath("$.code").value("A0004"));

        // 管理员 Prometheus 文本抓取
        mvc
            .perform(get("/api/v1/admin/observability/metrics").principal(admin))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().contentTypeCompatibleWith("text/plain"))
            .andExpect(content().string(org.hamcrest.Matchers.containsString("campus_http_requests_total")));

        // 非管理员 403、匿名 401，均不泄露任何指标正文
        mvc
            .perform(get("/api/v1/admin/observability/metrics").principal(student))
            .andExpect(status().isForbidden())
            .andExpect(content().string(""));
        mvc
            .perform(get("/api/v1/admin/observability/metrics"))
            .andExpect(status().isUnauthorized())
            .andExpect(content().string(""));
    }
}
