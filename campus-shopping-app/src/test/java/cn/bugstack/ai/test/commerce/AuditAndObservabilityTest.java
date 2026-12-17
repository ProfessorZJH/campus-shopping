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
import cn.bugstack.ai.infrastructure.adapter.repository.AccessRepository;
import cn.bugstack.ai.infrastructure.dao.IAccessDao;
import cn.bugstack.ai.infrastructure.dao.po.AuditLogPO;
import cn.bugstack.ai.trigger.http.AuditController;
import cn.bugstack.ai.trigger.http.ObservabilityController;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsEndpoint;
import cn.bugstack.ai.trigger.http.ObservabilityMetricsRegistry;
import cn.bugstack.ai.trigger.http.RequestCorrelationFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.ObjectMapper;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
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
                    "created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3))"
            );
            stmt.execute("CREATE TABLE iam_platform_role (user_id VARCHAR(36) NOT NULL, role VARCHAR(32) NOT NULL, PRIMARY KEY(user_id, role))");
            stmt.execute(
                "CREATE TABLE iam_merchant_membership (" +
                    "merchant_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT NULL, role VARCHAR(16) NOT NULL, status VARCHAR(16) NOT NULL, " +
                    "PRIMARY KEY(merchant_id, user_id))"
            );
            stmt.execute("INSERT INTO iam_platform_role(user_id, role) VALUES('admin-1', 'PLATFORM_ADMIN')");
            stmt.execute("INSERT INTO iam_merchant_membership(merchant_id, user_id, role, status) VALUES('m-a', 'owner-a', 'OWNER', 'ACTIVE')");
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
            Instant t1 = Instant.parse("2026-11-12T10:00:00.100Z");
            Instant t2 = Instant.parse("2026-11-12T10:01:00.200Z");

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

            // 4. from / to 时间边界过滤（闭区间）
            List<AuditLogPO> ranged = dao.auditLogs(null, null, null, t1, t2, null, null, 10);
            assertEquals(List.of("a-3", "a-2", "a-1"), ranged.stream().map(AuditLogPO::getId).toList());
            List<AuditLogPO> exactMs = dao.auditLogs(null, null, null, t2, t2, null, null, 10);
            assertEquals(List.of("a-3"), exactMs.stream().map(AuditLogPO::getId).toList());

            // 5. 端到端 AccessServiceImpl -> AccessRepository -> MyBatis 游标往返与亚毫秒边界验证
            AccessRepository repo = new AccessRepository();
            ReflectionTestUtils.setField(repo, "accsessDao", dao);
            AccessServiceImpl service = newAccessService(repo);

            AuditLogPageVO svcPage1 = service.adminAuditLogs("admin-1", null, null, null, null, null, null, 2);
            assertTrue(svcPage1.hasNext());
            assertEquals(List.of("a-4", "a-3"), svcPage1.items().stream().map(AuditLogVO::id).toList());

            AuditLogPageVO svcPage2 = service.adminAuditLogs("admin-1", null, null, null, null, null, svcPage1.nextCursor(), 1);
            assertTrue(svcPage2.hasNext());
            assertEquals(List.of("a-2"), svcPage2.items().stream().map(AuditLogVO::id).toList());
            assertTrue(svcPage2.items().get(0).detail().contains("138****5678"));

            // 同毫秒游标翻到最后一条 a-1
            AuditLogPageVO svcPage3 = service.adminAuditLogs("admin-1", null, null, null, null, null, svcPage2.nextCursor(), 2);
            assertFalse(svcPage3.hasNext());
            assertNull(svcPage3.nextCursor());
            assertEquals(List.of("a-1"), svcPage3.items().stream().map(AuditLogVO::id).toList());

            // 商户 Owner 端到端仅可见 m-a 且不泄露 null / m-b
            AuditLogPageVO ownerPage = service.merchantAuditLogs("owner-a", "m-a", null, null, null, null, null, 10);
            assertEquals(List.of("a-2", "a-1"), ownerPage.items().stream().map(AuditLogVO::id).toList());
            assertTrue(
                ownerPage
                    .items()
                    .stream()
                    .allMatch(item -> "m-a".equals(item.merchantId()))
            );

            // 亚毫秒边界（t1 + 500us .. t2 - 500us）不会因 DATETIME(3) 截断误召回 t1 或 t2
            AuditLogPageVO subMsWindow = service.adminAuditLogs("admin-1", null, null, null, t1.plusNanos(500_000), t2.minusNanos(500_000), null, 10);
            assertTrue(subMsWindow.items().isEmpty());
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
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AccessServiceImpl access = new AccessServiceImpl(repo, roleRepo, accounts, Clock.systemUTC());

        when(repo.isAdmin("admin-1")).thenReturn(true);
        when(repo.isAdmin("student-1")).thenReturn(false);
        when(repo.member("owner-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "owner-a", "OWNER", "ACTIVE"));
        when(repo.member("clerk-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "clerk-a", "CLERK", "ACTIVE"));
        when(repo.member("custom-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "custom-a", "AUDITOR", "ACTIVE"));
        when(roleRepo.customPermissions("m-a", "AUDITOR")).thenReturn(Set.of("order.read", "dashboard.read"));
        when(repo.member("revoked-a", "m-a", false)).thenReturn(new MembershipVO("m-a", "revoked-a", "OWNER", "REVOKED"));
        when(repo.member("owner-b", "m-a", false)).thenReturn(null);
        when(repo.member("admin-1", "m-a", false)).thenReturn(null);
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-1");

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

        // 3. 店员、无 team.manage 自定义角色、被撤销成员、他店 Owner、非本店成员的平台管理员、停用账号均不可访问
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("clerk-a", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("custom-a", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("revoked-a", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("owner-b", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals("A0006", assertThrows(AppException.class, () -> access.merchantAuditLogs("admin-1", "m-a", null, null, null, null, null, 20)).getCode());
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> access.adminAuditLogs("disabled-1", null, null, null, null, null, null, 20)).getCode()
        );
        assertEquals(
            ResponseCode.AUTH_ACCOUNT_DISABLED.getCode(),
            assertThrows(AppException.class, () -> access.merchantAuditLogs("disabled-1", "m-a", null, null, null, null, null, 20)).getCode()
        );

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

        // 5. 非法游标、越界时间戳、非法分页尺寸与倒置时间区间一律返回 ILLEGAL_PARAMETER (0002)
        for (String badCursor : List.of("bad", "abc_123", "123_", "   ", "123_bad!id", "-1_id", "9999999999999999_a-1", "253402300799999_a-1")) {
            assertEquals(
                "0002",
                assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, badCursor, 20)).getCode(),
                "cursor=" + badCursor
            );
        }
        assertEquals(
            "0002",
            assertThrows(AppException.class, () ->
                access.adminAuditLogs("admin-1", null, null, null, Instant.parse("1969-12-31T23:59:59Z"), null, null, 20)
            ).getCode()
        );
        assertEquals(
            "0002",
            assertThrows(AppException.class, () ->
                access.adminAuditLogs("admin-1", null, null, null, null, Instant.parse("+10000-01-01T00:00:00Z"), null, 20)
            ).getCode()
        );
        // 合法同毫秒内亚毫秒空窗口应正常返回空页而不报 0002
        AuditLogPageVO emptySubMs = access.adminAuditLogs("admin-1", null, null, null, ts1.plusNanos(100_000), ts1.plusNanos(900_000), null, 20);
        assertTrue(emptySubMs.items().isEmpty());
        assertFalse(emptySubMs.hasNext());
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, null, 0)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, null, null, null, 101)).getCode());
        assertEquals("0002", assertThrows(AppException.class, () -> access.adminAuditLogs("admin-1", null, null, null, ts1, ts2, null, 20)).getCode());
    }

    @Test
    void auditDetailSanitizerMasksSensitiveDataAndTruncatesCleanly() {
        String raw =
            "退款联系 13987654321，邮箱 ops.user@example.com，Authorization: Bearer secretToken999，key=sk-prod99887766，" +
            "password=topSecret123，token=eyJhbGciOiJIUzI1NiJ9，refresh_token: refSecret888，client_secret=cliSec777，已通知买家确认退款";
        String out = AccessServiceImpl.sanitizeAuditDetail(raw);
        assertTrue(out.contains("139****4321"));
        assertTrue(out.contains("o***@example.com"));
        assertTrue(out.contains("Bearer ***"));
        assertTrue(out.contains("sk-***"));
        assertTrue(out.contains("password=***，"));
        assertTrue(out.contains("token=***，"));
        assertTrue(out.contains("refresh_token: ***，"));
        assertTrue(out.contains("client_secret=***，已通知买家确认退款"));
        assertFalse(out.contains("13987654321"));
        assertFalse(out.contains("ops.user"));
        assertFalse(out.contains("secretToken999"));
        assertFalse(out.contains("prod99887766"));
        assertFalse(out.contains("topSecret123"));
        assertFalse(out.contains("eyJhbGciOiJIUzI1NiJ9"));
        assertFalse(out.contains("refSecret888"));
        assertFalse(out.contains("cliSec777"));

        // JSON 形态敏感键值脱敏且不破坏合法中文字段
        String jsonRaw = "{\"password\":\"jsonPass123\",\"token\":\"jsonTok456\",\"apiKey\":\"ak7890\",\"reason\":\"商品缺货，全额退款\"}";
        String jsonOut = AccessServiceImpl.sanitizeAuditDetail(jsonRaw);
        assertTrue(jsonOut.contains("\"password\":\"***\""));
        assertTrue(jsonOut.contains("\"token\":\"***\""));
        assertTrue(jsonOut.contains("\"apiKey\":\"***\""));
        assertTrue(jsonOut.contains("\"reason\":\"商品缺货，全额退款\""));
        assertFalse(jsonOut.contains("jsonPass123"));
        assertFalse(jsonOut.contains("jsonTok456"));
        assertFalse(jsonOut.contains("ak7890"));

        // 正常中文业务描述不受污染
        String cleanBusiness = "审核通过并原子开通，退款原因：商品包装破损（订单号 O-20261112），取消待接受邀请：2 条";
        assertEquals(cleanBusiness, AccessServiceImpl.sanitizeAuditDetail(cleanBusiness));

        String longText = "操作记录".repeat(200);
        String truncated = AccessServiceImpl.sanitizeAuditDetail(longText);
        assertEquals(500, truncated.length());
        assertTrue(truncated.endsWith("..."));

        // 截断边界含 UTF-16 代理对 emoji 时不得劈裂半个代理字符
        String emojiBoundary = "a".repeat(496) + "😀" + "tail";
        String emojiTruncated = AccessServiceImpl.sanitizeAuditDetail(emojiBoundary);
        assertTrue(emojiTruncated.length() <= 500);
        assertTrue(emojiTruncated.endsWith("..."));
        assertFalse(Character.isHighSurrogate(emojiTruncated.charAt(emojiTruncated.length() - 4)));
        assertEquals("", AccessServiceImpl.sanitizeAuditDetail(null));
    }

    @Test
    void auditControllerHandlesHttpEndpointsAndRejectsInvalidDatesAndUnauthenticated() throws Exception {
        IAccessService access = mock(IAccessService.class);
        AuditQueryCaseImpl queryCase = new AuditQueryCaseImpl(access);
        AuditController controller = new AuditController();
        ReflectionTestUtils.setField(controller, "auditQuery", queryCase);
        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(new ObjectMapper()))
            .build();

        Instant ts = Instant.parse("2026-11-12T08:00:00Z");
        when(access.adminAuditLogs(eq("admin-1"), eq("m-1"), eq("REFUND_APPROVED"), isNull(), any(), any(), isNull(), eq(20))).thenReturn(
            new AuditLogPageVO(List.of(new AuditLogVO("a-1", "admin-1", "REFUND_APPROVED", "o-1", "m-1", "同意退款", ts)), 20, false, null)
        );
        when(access.merchantAuditLogs(eq("owner-1"), eq("m-path"), isNull(), isNull(), isNull(), isNull(), isNull(), eq(20))).thenReturn(
            new AuditLogPageVO(List.of(new AuditLogVO("a-2", "owner-1", "PICKUP_COMPLETED", "o-2", "m-path", "完成核销", ts)), 20, false, null)
        );

        Principal adminPrincipal = () -> "admin-1";
        Principal ownerPrincipal = () -> "owner-1";

        mvc.perform(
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
        mvc.perform(get("/api/v1/merchants/m-path/audit-logs").param("merchantId", "m-other").principal(ownerPrincipal))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.items[0].merchantId").value("m-path"));
        verify(access).merchantAuditLogs(eq("owner-1"), eq("m-path"), isNull(), isNull(), isNull(), isNull(), isNull(), eq(20));

        // 支持带时区偏移的 OffsetDateTime，准确转换为 UTC Instant 下传领域层
        mvc.perform(
            get("/api/v1/admin/audit-logs")
                .param("merchantId", "m-1")
                .param("action", "REFUND_APPROVED")
                .param("from", "2026-11-12T18:00:00+08:00")
                .param("to", "2026-11-12T23:59:59+08:00")
                .principal(adminPrincipal)
        )
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"));
        verify(access).adminAuditLogs(
            eq("admin-1"),
            eq("m-1"),
            eq("REFUND_APPROVED"),
            isNull(),
            eq(Instant.parse("2026-11-12T10:00:00Z")),
            eq(Instant.parse("2026-11-12T15:59:59Z")),
            isNull(),
            eq(20)
        );

        // 非法时间格式与超 MySQL DATETIME(3) 范围的时间戳返回 HTTP 400 + 业务码 0002
        for (String badDate : List.of("not-a-date", "0001-01-01", "+10000-01-01T00:00:00Z", "9999-12-31")) {
            mvc.perform(get("/api/v1/admin/audit-logs").param("from", badDate).principal(adminPrincipal))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("0002"));
        }

        // 未登录拒绝返回 HTTP 401 + A0004
        mvc.perform(get("/api/v1/admin/audit-logs")).andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("A0004"));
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
        assertThrows(ServletException.class, () ->
            filter.doFilter(req2, res2, (r, s) -> {
                throw new ServletException("boom");
            })
        );
        String outTp2 = res2.getHeader("traceparent");
        assertNotNull(outTp2);
        var m2 = W3C_TRACEPARENT.matcher(outTp2);
        assertTrue(m2.matches());
        assertNotEquals("00000000000000000000000000000000", m2.group(1));
        assertNull(MDC.get("traceId"));

        // 3. CRLF 填充/注入及超长 traceparent 必须被严格拒绝并签发全新 traceId，大路径与 CRLF 路径归入 /_other
        for (String maliciousTp : List.of(
            "\r\n00-" + incomingTraceId + "-" + incomingParentSpan + "-01\r\n",
            "00-" + incomingTraceId + "-" + incomingParentSpan + "-01\r\nX-Log-Forge: 1",
            "00-" + "a".repeat(1024)
        )) {
            MockHttpServletRequest reqMal = new MockHttpServletRequest("GET", "/api/v1/evil\r\nforged");
            reqMal.addHeader("traceparent", maliciousTp);
            MockHttpServletResponse resMal = new MockHttpServletResponse();
            filter.doFilter(reqMal, resMal, okChain);
            String outTpMal = resMal.getHeader("traceparent");
            assertNotNull(outTpMal);
            var mMal = W3C_TRACEPARENT.matcher(outTpMal);
            assertTrue(mMal.matches());
            assertNotEquals(incomingTraceId, mMal.group(1));
            assertFalse(outTpMal.contains("\r") || outTpMal.contains("\n"));
            assertNull(MDC.get("traceId"));
        }

        // 4. contextPath 前缀剥离与超大路径安全归一化
        MockHttpServletRequest reqCtx = new MockHttpServletRequest("GET", "/campus/api/v1/categories");
        reqCtx.setContextPath("/campus");
        MockHttpServletResponse resCtx = new MockHttpServletResponse();
        filter.doFilter(reqCtx, resCtx, okChain);

        MockHttpServletRequest reqHuge = new MockHttpServletRequest("GET", "/api/v1" + "/seg".repeat(300));
        MockHttpServletResponse resHuge = new MockHttpServletResponse();
        filter.doFilter(reqHuge, resHuge, okChain);

        // 5. 静态前端资源跳过路由延迟/状态指标采集，但保持 X-Request-ID 与 traceparent 响应头完整
        for (String staticPath : List.of(
            "/",
            "/index.html",
            "/src/styles/consumer.css",
            "/chunks/Guide.js",
            "/images/logo.png",
            "/vendor/vue.js",
            "/ui.bundle.js",
            "/favicon.ico"
        )) {
            MockHttpServletRequest reqStatic = new MockHttpServletRequest("GET", staticPath);
            MockHttpServletResponse resStatic = new MockHttpServletResponse();
            filter.doFilter(reqStatic, resStatic, okChain);
            assertNotNull(resStatic.getHeader("X-Request-ID"));
            assertTrue(W3C_TRACEPARENT.matcher(resStatic.getHeader("traceparent")).matches());
        }

        var snap = registry.snapshot();
        assertEquals(0L, snap.inFlightRequests());
        assertEquals(7L, snap.totalRequests());
        assertEquals(6L, snap.status2xxCount());
        assertEquals(1L, snap.status5xxCount());
        assertTrue(
            snap
                .routes()
                .stream()
                .allMatch(r -> r.route().startsWith("/api/") || r.route().equals("/_other"))
        );
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/api/v1/products/{id}") && r.status2xx() == 1)
        );
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/api/v1/orders") && r.status5xx() == 1)
        );
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/api/v1/categories") && r.status2xx() == 1)
        );
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/_other") && r.status2xx() == 4)
        );
    }

    @Test
    void observabilityMetricsRegistryBoundsCardinalityComputesPercentilesAndRendersPrometheus() throws Exception {
        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();

        // 路径归一化验证（含 cart、qiniu、Tomcat 矩阵参数、控制字符、超长与深层路径）
        assertEquals("/api/v1/products/page", ObservabilityMetricsRegistry.normalizePath("/api/v1/products/page?page=1"));
        assertEquals("/api/v1/products/{id}", ObservabilityMetricsRegistry.normalizePath("/api/v1/products/11111111-1111-1111-1111-111111111111"));
        assertEquals("/api/v1/merchants/{id}/audit-logs", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/m-abc-99/audit-logs"));
        assertEquals("/api/v1/merchants/public/page", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/public/page"));
        assertEquals("/api/v1/merchants/public/{id}", ObservabilityMetricsRegistry.normalizePath("/api/v1/merchants/public/merchant-xyz"));
        assertEquals("/api/v1/cart/{id}", ObservabilityMetricsRegistry.normalizePath("/api/v1/cart/sku-abc-1"));
        assertEquals("/media/qiniu/{id}", ObservabilityMetricsRegistry.normalizePath("/media/qiniu/image-001.png"));
        assertEquals("/api/v1/categories", ObservabilityMetricsRegistry.normalizePath("/api/v1/categories;jsessionid=evil99"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/api/v1/evil\r\nforged"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/a/b/c/d/e/f/g/h/i/j/k/l/m"));
        assertEquals("/_other", ObservabilityMetricsRegistry.normalizePath("/seg".repeat(200)));

        // Prometheus 标签转义（含 \、"、\n、\r 与控制字符剔除）
        assertEquals("a\\\\b\\\"c\\nd\\ref", ObservabilityMetricsRegistry.escapeLabel("a\\b\"c\nd\re\0f"));

        // 写入 600 个样本超过 512 环形缓冲容量，验证 P50/P95/P99 单调且准确
        for (int i = 1; i <= 600; i++) {
            registry.recordHttpRequest("GET", "/api/v1/discovery/home", 200, i * 1_000_000L);
        }
        registry.recordHttpRequest("GET", "/api/v1/quote\"slash\\test", 200, 1_000_000L);
        registry.incrementCounter("audit_queries_total", 3);

        // 写入高基数未知路径与大量伪造 HTTP 方法，验证严格受 128 路由桶上限约束且无 OOM 绕过
        for (int i = 0; i < 160; i++) {
            registry.recordHttpRequest("GET", "/unknown-route-" + i, 404, 2_000_000L);
            registry.recordHttpRequest("FORGED_" + i, "/forged-method-" + i, 405, 1_000_000L);
        }

        var snap = registry.snapshot();
        assertTrue(snap.routes().size() <= 128, "route buckets must never exceed 128: " + snap.routes().size());
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/_other") && r.method().equals("GET"))
        );
        assertTrue(
            snap
                .routes()
                .stream()
                .anyMatch(r -> r.route().equals("/_other") && r.method().equals("OTHER"))
        );
        assertTrue(snap.errorRate() >= 0.0 && snap.errorRate() <= 1.0);
        var home = snap
            .routes()
            .stream()
            .filter(r -> r.route().equals("/api/v1/discovery/home"))
            .findFirst()
            .orElseThrow();
        assertEquals(600L, home.count());
        assertTrue(home.p50LatencyMs() <= home.p95LatencyMs());
        assertTrue(home.p95LatencyMs() <= home.p99LatencyMs());
        assertTrue(home.p99LatencyMs() <= home.maxLatencyMs());
        // 最近 512 样本覆盖 [89ms .. 600ms]，P50 约 344ms，P99 约 595ms
        assertTrue(home.p50LatencyMs() >= 300.0 && home.p50LatencyMs() <= 380.0);
        assertTrue(home.p99LatencyMs() >= 580.0 && home.p99LatencyMs() <= 600.0);

        String prom = registry.renderPrometheus();
        assertFalse(prom.contains("\r"), "Prometheus exposition must not contain raw CR");
        assertTrue(prom.contains("# TYPE campus_http_requests_total counter"));
        assertTrue(prom.contains("campus_http_requests_total{method=\"GET\",route=\"/api/v1/discovery/home\",status_class=\"2xx\"} 600"));
        assertTrue(prom.contains("route=\"/api/v1/quote\\\"slash\\\\test\""));
        assertTrue(prom.contains("campus_http_request_duration_ms{method=\"GET\",quantile=\"0.99\",route=\"/api/v1/discovery/home\"}"));
        assertTrue(prom.contains("campus_http_inflight_requests 0"));
        assertTrue(prom.contains("campus_jvm_memory_used_bytes{area=\"heap\"}"));
        assertTrue(prom.contains("campus_jvm_threads_live "));
        assertTrue(prom.contains("campus_business_events_total{name=\"audit_queries_total\"} 3"));

        // 并发高基数压测：多线程同时竞争新桶与自定义计数器时仍严格遵守上限（<=128 / <=64）
        ObservabilityMetricsRegistry concurrent = new ObservabilityMetricsRegistry();
        ExecutorService pool = Executors.newFixedThreadPool(8);
        CountDownLatch start = new CountDownLatch(1);
        List<Future<?>> futures = new ArrayList<>();
        String[] methods = { "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "WEIRD_METHOD" };
        try {
            for (int t = 0; t < 8; t++) {
                final int tid = t;
                futures.add(
                    pool.submit(() -> {
                        try {
                            start.await(5, TimeUnit.SECONDS);
                        } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                            return;
                        }
                        for (int i = 0; i < 60; i++) {
                            concurrent.recordHttpRequest(methods[(tid + i) % methods.length], "/race-" + tid + "-" + i, 200, (i + 1) * 100_000L);
                            concurrent.incrementCounter("counter_" + tid + "_" + i, 1L);
                        }
                    })
                );
            }
            start.countDown();
            for (Future<?> f : futures) f.get(15, TimeUnit.SECONDS);
        } finally {
            pool.shutdownNow();
        }
        var raceSnap = concurrent.snapshot();
        assertTrue(raceSnap.routes().size() <= 128, "concurrent route buckets exceeded 128: " + raceSnap.routes().size());
        assertTrue(raceSnap.customCounters().size() <= 64, "concurrent custom counters exceeded 64: " + raceSnap.customCounters().size());
        assertEquals(480L, raceSnap.totalRequests());
    }

    @Test
    void observabilityEndpointsRequirePlatformAdminStrictly() throws Exception {
        IAccessService access = mock(IAccessService.class);
        doNothing().when(access).requireAdmin("admin-1");
        doThrow(new AppException(ResponseCode.AUTH_FORBIDDEN)).when(access).requireAdmin("student-1");
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(access).requireAdmin("disabled-admin");
        doThrow(new IllegalStateException("db down")).when(access).requireAdmin("boom-admin");

        ObservabilityMetricsRegistry registry = new ObservabilityMetricsRegistry();
        registry.recordHttpRequest("GET", "/api/v1/categories", 200, 5_000_000L);

        ObservabilityController controller = new ObservabilityController();
        ReflectionTestUtils.setField(controller, "access", access);
        ReflectionTestUtils.setField(controller, "metrics", registry);
        ObservabilityMetricsEndpoint endpoint = new ObservabilityMetricsEndpoint(access, registry);

        MockMvc mvc = MockMvcBuilders.standaloneSetup(controller, endpoint)
            .setControllerAdvice(new cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler(new ObjectMapper()))
            .build();
        Principal admin = () -> "admin-1";
        Principal student = () -> "student-1";
        Principal disabledAdmin = () -> "disabled-admin";
        Principal boomAdmin = () -> "boom-admin";

        // 管理员 JSON 快照
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(admin))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.code").value("0000"))
            .andExpect(jsonPath("$.data.totalRequests").value(1))
            .andExpect(jsonPath("$.data.routes[0].route").value("/api/v1/categories"));

        // 非管理员、停用账号与匿名 JSON 快照拒绝
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(student))
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value("A0006"));
        mvc.perform(get("/api/v1/admin/observability/snapshot").principal(disabledAdmin))
            .andExpect(status().isForbidden())
            .andExpect(jsonPath("$.code").value(ResponseCode.AUTH_ACCOUNT_DISABLED.getCode()));
        mvc.perform(get("/api/v1/admin/observability/snapshot")).andExpect(status().isUnauthorized()).andExpect(jsonPath("$.code").value("A0004"));

        // 管理员 Prometheus 文本抓取
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(admin))
            .andExpect(status().isOk())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().contentTypeCompatibleWith("text/plain"))
            .andExpect(content().string(org.hamcrest.Matchers.containsString("campus_http_requests_total")));

        // 非管理员 403、停用管理员 403、匿名 401、内部异常 500，均不泄露任何指标正文
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(student))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(disabledAdmin))
            .andExpect(status().isForbidden())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/metrics"))
            .andExpect(status().isUnauthorized())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
        mvc.perform(get("/api/v1/admin/observability/metrics").principal(boomAdmin))
            .andExpect(status().isInternalServerError())
            .andExpect(header().string("Cache-Control", "no-store"))
            .andExpect(content().string(""));
    }
}
