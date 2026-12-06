package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.*;

import cn.bugstack.ai.api.dto.CurrentUserResponseDTO;
import cn.bugstack.ai.api.dto.LoginRequestDTO;
import cn.bugstack.ai.api.dto.RegisterRequestDTO;
import cn.bugstack.ai.api.dto.RegisterResponseDTO;
import cn.bugstack.ai.api.response.Response;
import cn.bugstack.ai.domain.identity.adapter.repository.IAccessRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.aggregate.UserAccountAggregate;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.gateway.DownstreamCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.QiniuObjectGateway;
import cn.bugstack.ai.trigger.http.AuthController;
import cn.bugstack.ai.trigger.http.RequestBodyLimitFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.qiniu.common.QiniuException;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.UpCompletionHandler;
import com.qiniu.storage.UploadManager;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.authentication.logout.SecurityContextLogoutHandler;
import org.springframework.security.web.authentication.session.ChangeSessionIdAuthenticationStrategy;
import org.springframework.security.web.authentication.session.NullAuthenticatedSessionStrategy;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.test.util.ReflectionTestUtils;

/**
 * Wave 3 Track 3E 纵深防御安全回归套件：
 * 覆盖请求体流式限额与 Content-Length 溢出防护、AccessService 默拒边界、AuthController 会话安全与脱敏、
 * 以及 QiniuObjectGateway 对象键/SSRF/MIME/魔数/大小/连接关闭与密钥防泄漏。
 */
@ExtendWith(OutputCaptureExtension.class)
class SecurityDefenseInDepthTest {

    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Instant FIXED_NOW = Instant.parse("2026-12-06T12:00:00Z");
    private static final Clock FIXED_CLOCK = Clock.fixed(FIXED_NOW, ZoneOffset.UTC);

    @AfterEach
    void clearSecurityContext() {
        SecurityContextHolder.clearContext();
    }

    // ==================== 1. RequestBodyLimitFilter ====================

    @Test
    void chunkedMissingContentLengthOverflowIsRejectedWithoutBufferingOrOom() throws Exception {
        RequestBodyLimitFilter filter = new RequestBodyLimitFilter(MAPPER);

        // 1) 普通 JSON 路由：模拟 64 MiB 无限流且无 Content-Length (-1)，必须在 256 KiB + 1 处立即截断并返回 413。
        AtomicLong normalPulled = new AtomicLong();
        MockHttpServletRequest normalReq = streamingChunkedRequest("POST", "/api/v1/auth/login", 64L * 1024 * 1024, normalPulled);
        MockHttpServletResponse normalRes = new MockHttpServletResponse();
        filter.doFilter(normalReq, normalRes, (req, res) -> drainStream(req.getInputStream()));

        assertEquals(413, normalRes.getStatus());
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(normalRes.getContentAsString()).get("code").asText());
        assertFalse(normalRes.getContentAsString().contains("Exception"), "413 响应不得包含异常堆栈或内部类型名");
        assertTrue(
            normalPulled.get() <= RequestBodyLimitFilter.MAX_JSON_BODY_BYTES + 1L,
            "流式限额必须在超过普通 JSON 上限 1 字节时立即中断，实际读取：" + normalPulled.get()
        );

        // 2) 知识文档上传路由与图片上传路由保留 3 MB 上限，但在 3 MB + 1 处截断且绝不读完 64 MiB。
        for (String uploadPath : List.of(
            "/api/v1/knowledge/bases/kb-1/documents",
            "/api/v1/merchants/m-1/images",
            "/api/v1/merchants/m-1/store/images"
        )) {
            AtomicLong uploadPulled = new AtomicLong();
            MockHttpServletRequest uploadReq = streamingChunkedRequest("POST", uploadPath, 64L * 1024 * 1024, uploadPulled);
            MockHttpServletResponse uploadRes = new MockHttpServletResponse();
            filter.doFilter(uploadReq, uploadRes, (req, res) -> drainStream(req.getInputStream()));

            assertEquals(413, uploadRes.getStatus(), "上传路由超 3 MB 必须返回 413: " + uploadPath);
            assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(uploadRes.getContentAsString()).get("code").asText());
            assertTrue(
                uploadPulled.get() <= RequestBodyLimitFilter.MAX_BODY_BYTES + 1L,
                "上传流读取量不得超过 MAX_BODY_BYTES + 1: " + uploadPulled.get()
            );
            assertTrue(uploadPulled.get() > RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, "上传路由必须保留 3 MB 限额而非误降为 256 KiB");
        }

        // 3) 恰好等于上限的请求必须放行（普通 JSON = 256 KiB，知识上传 = 3 MB）。
        AtomicLong exactJsonPulled = new AtomicLong();
        MockHttpServletRequest exactJsonReq = streamingChunkedRequest("POST", "/api/v1/orders", RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, exactJsonPulled);
        MockHttpServletResponse exactJsonRes = new MockHttpServletResponse();
        filter.doFilter(exactJsonReq, exactJsonRes, (req, res) -> {
            drainStream(req.getInputStream());
            ((MockHttpServletResponse) res).setStatus(200);
        });
        assertEquals(200, exactJsonRes.getStatus());
        assertEquals(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, exactJsonPulled.get());

        // 4) 路径穿越伪造上传路径不得获得 3 MB 额度，仍按普通 JSON 256 KiB 拦截。
        MockHttpServletRequest traversalReq = new MockHttpServletRequest("POST", "/api/v1/merchants/../auth/images");
        assertEquals(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES, RequestBodyLimitFilter.resolveMaxBodyBytes(traversalReq));
    }

    @Test
    void negativeHugeMalformedAndConflictingContentLengthHeadersAreRejectedCleanly() throws Exception {
        RequestBodyLimitFilter filter = new RequestBodyLimitFilter(MAPPER);
        FilterChain neverCalled = (req, res) -> fail("非法或超限 Content-Length 不得进入后续过滤器链");

        // 1) 超大与溢出 long 的正数 Content-Length -> 413 G0004
        for (String huge : List.of(
            String.valueOf(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES + 1L),
            String.valueOf((long) Integer.MAX_VALUE + 1L),
            String.valueOf(Long.MAX_VALUE),
            "999999999999999999999999999999"
        )) {
            MockHttpServletRequest req = new MockHttpServletRequest("POST", "/api/v1/auth/register");
            req.addHeader("Content-Length", huge);
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, neverCalled);
            assertEquals(413, res.getStatus(), "超大 Content-Length 应返回 413: " + huge);
            JsonNode json = MAPPER.readTree(res.getContentAsString());
            assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), json.get("code").asText());
            assertFalse(res.getContentAsString().contains(huge), "响应不得回显恶意请求头");
        }

        // 2) 负数、非数字、空值、冲突双 Content-Length -> 400 0002
        for (String bad : List.of("-1", "-100", "-2147483648", String.valueOf(Long.MIN_VALUE), "+10", "abc", "10, 20", " ")) {
            MockHttpServletRequest req = new MockHttpServletRequest("POST", "/api/v1/auth/login");
            req.addHeader("Content-Length", bad);
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, neverCalled);
            assertEquals(400, res.getStatus(), "非法/负数 Content-Length 应返回 400: " + bad);
            assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), MAPPER.readTree(res.getContentAsString()).get("code").asText());
        }

        MockHttpServletRequest conflicting = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        conflicting.addHeader("Content-Length", "16");
        conflicting.addHeader("Content-Length", "32");
        MockHttpServletResponse conflictingRes = new MockHttpServletResponse();
        filter.doFilter(conflicting, conflictingRes, neverCalled);
        assertEquals(400, conflictingRes.getStatus());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), MAPPER.readTree(conflictingRes.getContentAsString()).get("code").asText());

        // 3) 自定义请求返回 < -1 的溢出 getContentLengthLong() -> 400 0002
        MockHttpServletRequest overflowLongReq = new MockHttpServletRequest("POST", "/api/v1/auth/login") {
            @Override
            public long getContentLengthLong() {
                return Long.MIN_VALUE;
            }
        };
        MockHttpServletResponse overflowLongRes = new MockHttpServletResponse();
        filter.doFilter(overflowLongReq, overflowLongRes, neverCalled);
        assertEquals(400, overflowLongRes.getStatus());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), MAPPER.readTree(overflowLongRes.getContentAsString()).get("code").asText());

        // 4) 下游通过 getReader() 读取并把 IOException 包裹为 UncheckedIOException 时仍须转 413 JSON。
        AtomicLong readerPulled = new AtomicLong();
        MockHttpServletRequest readerReq = streamingChunkedRequest("POST", "/api/v1/ai/chat", 1024L * 1024L, readerPulled);
        MockHttpServletResponse readerRes = new MockHttpServletResponse();
        filter.doFilter(readerReq, readerRes, (req, res) -> {
            try {
                BufferedReader first = req.getReader();
                assertSame(first, req.getReader(), "重复调用 getReader() 应复用同一实例");
                char[] buf = new char[4096];
                while (first.read(buf) >= 0) {
                    // 持续读取直到触发上限
                }
            } catch (IOException e) {
                throw new UncheckedIOException(e);
            }
        });
        assertEquals(413, readerRes.getStatus());
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(readerRes.getContentAsString()).get("code").asText());
    }

    // ==================== 2. AccessServiceImpl ====================

    @Test
    void accessServiceFailsClosedBeforeAnyRepositoryQueryForNullBlankDisabledRevokedAndCrossMerchant() {
        IAccessRepository repo = mock(IAccessRepository.class);
        IRoleRepository roleRepo = mock(IRoleRepository.class);
        IUserAccountService accounts = mock(IUserAccountService.class);
        AccessServiceImpl access = new AccessServiceImpl(repo, roleRepo, accounts, FIXED_CLOCK);

        // 1) null/blank actor 必须立即失败，绝不触发任何账号或权限仓储查询
        for (String blankActor : new String[] { null, "", "   ", "\t\n" }) {
            assertFalse(access.isAdmin(blankActor));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requireAdmin(blankActor));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requireMember(blankActor, "m-1", false));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.memberships(blankActor));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.members(blankActor, "m-1"));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.requirePermission(blankActor, "m-1", MerchantPermissions.ORDER_READ));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.permissions(blankActor, "m-1"));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.workspacePermissions(blankActor, List.of()));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.accept(blankActor, "inv-1"));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.invitations(blankActor, 1, 20));
            assertCode(ResponseCode.AUTH_UNAUTHENTICATED, () -> access.merchantAuditLogs(blankActor, "m-1", null, null, null, null, null, 20));
        }
        verifyNoInteractions(repo, roleRepo, accounts);

        // 2) null/blank merchantId 与 null/blank/未知 permission 必须在查询仓储前以 AUTH_FORBIDDEN (A0006) 默拒
        for (String blankMerchant : new String[] { null, "", "  " }) {
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("u-1", blankMerchant, false));
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("u-1", blankMerchant, MerchantPermissions.ORDER_READ));
        }
        for (String badPerm : new String[] { null, "", "  ", "admin.all", "order.delete", "team.manage\n" }) {
            assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("u-1", "m-1", badPerm));
        }
        verifyNoInteractions(repo, roleRepo, accounts);

        // 3) 停用账号 -> AUTH_ACCOUNT_DISABLED (A0003)，不查询角色/成员表
        doThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED)).when(accounts).requireActive("disabled-u");
        assertCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requireAdmin("disabled-u"));
        assertCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requireMember("disabled-u", "m-1", false));
        assertCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.requirePermission("disabled-u", "m-1", MerchantPermissions.ORDER_READ));
        assertCode(ResponseCode.AUTH_ACCOUNT_DISABLED, () -> access.workspacePermissions("disabled-u", List.of()));
        verifyNoInteractions(repo, roleRepo);

        // 4) 非管理员、已撤销成员、跨商户成员伪造、自定义角色受保护权限提权一律 A0006
        when(repo.isAdmin("normal-u")).thenReturn(false);
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireAdmin("normal-u"));

        when(repo.member("revoked-u", "m-1", true)).thenReturn(new MembershipVO("m-1", "revoked-u", "OWNER", "REVOKED"));
        when(repo.member("revoked-u", "m-1", false)).thenReturn(new MembershipVO("m-1", "revoked-u", "OWNER", "REVOKED"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("revoked-u", "m-1", false));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("revoked-u", "m-1", MerchantPermissions.ORDER_READ));

        // 跨商户/跨用户记录错配（纵深防御：即使下游仓储误返他店或他人成员行也拒绝）
        when(repo.member("spoof-u", "m-victim", true)).thenReturn(new MembershipVO("m-attacker", "spoof-u", "OWNER", "ACTIVE"));
        when(repo.member("spoof-u", "m-victim", false)).thenReturn(new MembershipVO("m-attacker", "spoof-u", "OWNER", "ACTIVE"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("spoof-u", "m-victim", false));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("spoof-u", "m-victim", MerchantPermissions.ORDER_READ));

        // 自定义角色即便是数据库被污染包含受保护权限 team.manage / 未知权限，也必须被过滤拒绝
        when(repo.member("custom-u", "m-1", false)).thenReturn(new MembershipVO("m-1", "custom-u", "CUSTOM_X", "ACTIVE"));
        when(roleRepo.customPermissions("m-1", "CUSTOM_X")).thenReturn(
            Set.of(MerchantPermissions.ORDER_READ, MerchantPermissions.TEAM_MANAGE, MerchantPermissions.ROLE_MANAGE, "bogus.perm")
        );
        Set<String> effective = access.permissions("custom-u", "m-1");
        assertEquals(Set.of(MerchantPermissions.ORDER_READ), effective);
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("custom-u", "m-1", MerchantPermissions.TEAM_MANAGE));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requirePermission("custom-u", "m-1", MerchantPermissions.ROLE_MANAGE));
    }

    // ==================== 3. AuthController ====================

    @Test
    void authControllerRotatesSessionOnRegisterAndLoginInvalidatesOnLogoutAndNeverLeaksSecrets(CapturedOutput output) {
        String rawPassword = "SuperSecret!Password9876";
        IUserAccountService userAccountService = mock(IUserAccountService.class);
        UserAccountAggregate account = UserAccountAggregate.register("u-sec-1", "student_sec", "安全测试同学");
        when(userAccountService.register("student_sec", rawPassword, "安全测试同学")).thenReturn(account);
        when(userAccountService.authenticate("student_sec", rawPassword)).thenReturn(account);
        when(userAccountService.requireActive("u-sec-1")).thenReturn(account);

        MockHttpSession session = new MockHttpSession();
        session.setAttribute("PRE_AUTH_CSRF", "csrf-token-keep");
        String initialSessionId = session.getId();

        MockHttpServletRequest request = new MockHttpServletRequest("POST", "/api/v1/auth/register");
        request.setSession(session);
        MockHttpServletResponse response = new MockHttpServletResponse();

        AuthController controller = new AuthController();
        ReflectionTestUtils.setField(controller, "userAccountService", userAccountService);
        ReflectionTestUtils.setField(controller, "rateLimitEnabled", false);
        ReflectionTestUtils.setField(controller, "servletRequest", request);
        ReflectionTestUtils.setField(controller, "servletResponse", response);
        ReflectionTestUtils.setField(controller, "securityContextRepository", new HttpSessionSecurityContextRepository());
        // 故意装配空会话策略，验证 AuthController 的纵深兜底仍会强制执行 changeSessionId()。
        ReflectionTestUtils.setField(controller, "sessionAuthenticationStrategy", new NullAuthenticatedSessionStrategy());
        ReflectionTestUtils.setField(controller, "logoutHandler", new SecurityContextLogoutHandler());

        // 1) 注册：轮换既有会话 ID，同时保留会话内 CSRF 属性；响应只含 userId 且无缓存
        RegisterRequestDTO registerReq = new RegisterRequestDTO();
        registerReq.setUsername("student_sec");
        registerReq.setPassword(rawPassword);
        registerReq.setDisplayName("安全测试同学");
        Response<RegisterResponseDTO> regResp = controller.register(registerReq);
        assertEquals(ResponseCode.SUCCESS.getCode(), regResp.getCode());
        assertEquals("u-sec-1", regResp.getData().getUserId());
        assertNotEquals(initialSessionId, session.getId(), "注册成功后必须轮换匿名阶段的 sessionId");
        assertEquals("csrf-token-keep", session.getAttribute("PRE_AUTH_CSRF"), "注册轮换 ID 不得破坏紧随登录所需的会话属性");
        assertEquals("no-store", response.getHeader("Cache-Control"));

        // 2) 登录：即便策略未轮换也强制轮换 sessionId；认证凭证为 null；写入安全上下文
        String preLoginId = session.getId();
        LoginRequestDTO loginReq = new LoginRequestDTO();
        loginReq.setUsername("student_sec");
        loginReq.setPassword(rawPassword);
        Response<CurrentUserResponseDTO> loginResp = controller.login(loginReq);
        assertEquals(ResponseCode.SUCCESS.getCode(), loginResp.getCode());
        assertEquals("u-sec-1", loginResp.getData().getUserId());
        assertNotEquals(preLoginId, session.getId(), "登录必须轮换 sessionId 防范会话固定攻击");
        SecurityContext savedContext = (SecurityContext) session.getAttribute(HttpSessionSecurityContextRepository.SPRING_SECURITY_CONTEXT_KEY);
        assertNotNull(savedContext);
        Authentication savedAuth = savedContext.getAuthentication();
        assertNotNull(savedAuth);
        assertEquals("u-sec-1", savedAuth.getName());
        assertNull(savedAuth.getCredentials(), "已认证主体严禁保留密码凭证");

        // 3) /me 拒绝 null 或空白 principal
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.me(null).getCode());
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED.getCode(), controller.me(() -> "   ").getCode());
        assertEquals(ResponseCode.SUCCESS.getCode(), controller.me(() -> "u-sec-1").getCode());

        // 4) 登出：彻底销毁会话并清理线程 SecurityContext
        Response<Void> logoutResp = controller.logout();
        assertEquals(ResponseCode.SUCCESS.getCode(), logoutResp.getCode());
        assertTrue(session.isInvalid(), "登出必须销毁 HttpSession");
        assertNull(SecurityContextHolder.getContext().getAuthentication(), "登出必须清空 SecurityContextHolder");

        // 5) 登录中途异常也必须清理上下文并绝不泄露异常原文或密码
        MockHttpSession midFailSession = new MockHttpSession();
        request.setSession(midFailSession);
        ReflectionTestUtils.setField(controller, "sessionAuthenticationStrategy", new ChangeSessionIdAuthenticationStrategy());
        ReflectionTestUtils.setField(
            controller,
            "securityContextRepository",
            (org.springframework.security.web.context.SecurityContextRepository) mock(
                org.springframework.security.web.context.SecurityContextRepository.class
            )
        );
        doThrow(new IllegalStateException("redis-write-failed password=" + rawPassword))
            .when((org.springframework.security.web.context.SecurityContextRepository) ReflectionTestUtils.getField(controller, "securityContextRepository"))
            .saveContext(any(), any(), any());
        Response<CurrentUserResponseDTO> failedLogin = controller.login(loginReq);
        assertEquals(ResponseCode.UN_ERROR.getCode(), failedLogin.getCode());
        assertTrue(midFailSession.isInvalid(), "登录中途异常必须销毁半成品会话");
        assertNull(SecurityContextHolder.getContext().getAuthentication(), "登录中途异常必须清空线程上下文");
        assertFalse(String.valueOf(failedLogin.getInfo()).contains(rawPassword));
        assertFalse(output.getAll().contains(rawPassword), "日志严禁泄露明文密码");
    }

    // ==================== 4. QiniuObjectGateway ====================

    @Test
    void qiniuGatewayRejectsMaliciousKeysSsrfHostsBadMimeFakeMagicAndOversizedBeforeCircuitBreaker(CapturedOutput output) throws Exception {
        String akSentinel = "ak_sentinel_secret_9911";
        String skSentinel = "sk_sentinel_secret_8822";
        QiniuObjectGateway gateway = qiniuGateway(akSentinel, skSentinel, "cdn.example.com", true);
        UploadManager uploadManager = mock(UploadManager.class);
        BucketManager bucketManager = mock(BucketManager.class);
        ReflectionTestUtils.setField(gateway, "uploadManager", uploadManager);
        ReflectionTestUtils.setField(gateway, "bucketManager", bucketManager);

        byte[] realPng = realPng();
        String validKey = "qiniu/" + UUID.randomUUID() + ".png";

        // 1) 恶意对象键（null、路径穿越、前导斜杠、反斜杠、CRLF、NUL、尾随换行、未知前缀、大写 UUID、query/fragment）
        List<String> badKeys = java.util.Arrays.asList(
            null,
            "",
            "../" + validKey,
            "qiniu/../11111111-1111-1111-1111-111111111111.png",
            "/" + validKey,
            "\\qiniu\\11111111-1111-1111-1111-111111111111.png",
            validKey + "\n",
            validKey + "\r\nX-Injected: 1",
            "qiniu/11111111-1111-1111-1111-111111111111\0.png",
            "other/11111111-1111-1111-1111-111111111111.png",
            "qiniu/1111111A-1111-1111-1111-111111111111.png",
            validKey + "?token=1",
            validKey + "#frag",
            "qiniu/%2e%2e/11111111-1111-1111-1111-111111111111.png"
        );
        for (String badKey : badKeys) {
            assertFalse(QiniuObjectGateway.isValidObjectKey(badKey), "非法对象键必须判定无效: " + badKey);
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(realPng, badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.upload(realPng, badKey, "image/png"));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.delete(badKey));
            assertCode(ResponseCode.ILLEGAL_PARAMETER, () -> gateway.downloadUrl(badKey));
        }

        // 2) 非法 MIME / CRLF 注入 / 伪造非 PNG 魔数 / 超大负载 -> UPLOAD_INVALID (AI0004)
        for (String badMime : java.util.Arrays.asList(
            null,
            "",
            "image/svg+xml",
            "text/html",
            "image/jpeg",
            "image/png\r\nX-Evil: 1",
            "application/octet-stream"
        )) {
            assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(realPng, validKey, badMime));
        }
        byte[] svgPayload = "<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>".getBytes(StandardCharsets.UTF_8);
        byte[] jpegPayload = new byte[] { (byte) 0xFF, (byte) 0xD8, (byte) 0xFF, (byte) 0xE0, 0, 16, 'J', 'F', 'I', 'F' };
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(svgPayload, validKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(jpegPayload, validKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(new byte[] { 1, 2, 3 }, validKey, "image/png"));

        byte[] oversizedPng = new byte[QiniuObjectGateway.MAX_UPLOAD_BYTES + 1];
        System.arraycopy(realPng, 0, oversizedPng, 0, Math.min(realPng.length, oversizedPng.length));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversizedPng, validKey));
        assertCode(ResponseCode.UPLOAD_INVALID, () -> gateway.upload(oversizedPng, validKey, "image/png"));

        // 所有参数校验拒绝都不得调用 SDK，也不得污染熔断器失败计数
        verifyNoInteractions(uploadManager, bucketManager);
        assertEquals(0, gateway.uploadCircuitBreaker().snapshot().recentFailures());
        assertEquals(DownstreamCircuitBreaker.State.CLOSED, gateway.uploadCircuitBreaker().snapshot().state());

        // 3) SSRF / 内网 / 元数据 / 畸形下载域名必须在构造期与运行时 downloadUrl 均被拦截
        for (String unsafeHost : List.of(
            "localhost",
            "api.localhost",
            "store.local",
            "metadata.google.internal",
            "service.internal",
            "127.0.0.1",
            "169.254.169.254",
            "cdn.example.com:8443",
            "user:pass@cdn.example.com",
            "cdn.example.com/evil",
            "cdn.example.com\r\nX-Evil: 1"
        )) {
            assertFalse(QiniuObjectGateway.isSafeDownloadHost(unsafeHost), "不安全下载主机必须拒绝: " + unsafeHost);
        }
        ProductImageStorageProperties internalProps = qiniuProps(akSentinel, skSentinel, "metadata.google.internal", true);
        assertThrows(IllegalStateException.class, () -> new QiniuObjectGateway(internalProps, FIXED_CLOCK));

        // 模拟运行期配置被篡改为内网域名，downloadUrl 必须拒绝且不泄露凭据
        ProductImageStorageProperties mutatedProps = qiniuProps(akSentinel, skSentinel, "cdn.example.com", true);
        QiniuObjectGateway mutatedGateway = new QiniuObjectGateway(mutatedProps, FIXED_CLOCK);
        mutatedProps.getQiniu().setDownloadDomain("metadata.google.internal");
        assertCode(ResponseCode.UN_ERROR, () -> mutatedGateway.downloadUrl(validKey));

        // 4) 非 2xx HTTP 响应与 QiniuException 必须关闭响应流且绝不泄露 AK/SK/Authorization/下游正文
        com.qiniu.http.Response non2xxUpload = mock(com.qiniu.http.Response.class);
        when(non2xxUpload.isOK()).thenReturn(false);
        doAnswer(inv -> {
            UpCompletionHandler cb = inv.getArgument(6);
            cb.complete(validKey, non2xxUpload);
            return null;
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());
        AppException uploadErr = assertThrows(AppException.class, () -> gateway.upload(realPng, validKey, "image/png"));
        assertEquals(ResponseCode.UN_ERROR.getCode(), uploadErr.getCode());
        assertNull(uploadErr.getCause());
        verify(non2xxUpload).close();

        com.qiniu.http.Response non2xxDelete = mock(com.qiniu.http.Response.class);
        when(non2xxDelete.isOK()).thenReturn(false);
        when(bucketManager.delete("fake-bucket", validKey)).thenReturn(non2xxDelete);
        AppException deleteErr = assertThrows(AppException.class, () -> gateway.delete(validKey));
        assertEquals(ResponseCode.UN_ERROR.getCode(), deleteErr.getCode());
        assertNull(deleteErr.getCause());
        verify(non2xxDelete).close();

        com.qiniu.http.Response qiniuErrResp = mock(com.qiniu.http.Response.class);
        QiniuException sdkFailure = new QiniuException(qiniuErrResp);
        clearInvocations(qiniuErrResp);
        when(bucketManager.delete("fake-bucket", validKey)).thenThrow(sdkFailure);
        AppException sdkErr = assertThrows(AppException.class, () -> gateway.delete(validKey));
        assertEquals(ResponseCode.UN_ERROR.getCode(), sdkErr.getCode());
        assertNull(sdkErr.getCause());
        verify(qiniuErrResp).close();

        String diagnostics = output.getAll() + " " + gateway + " " + uploadErr.getMessage() + " " + deleteErr.getMessage();
        assertFalse(diagnostics.contains(akSentinel), "日志/诊断/toString 严禁泄露七牛 AccessKey");
        assertFalse(diagnostics.contains(skSentinel), "日志/诊断/toString 严禁泄露七牛 SecretKey");
        assertFalse(diagnostics.contains("Authorization"), "日志/诊断严禁泄露认证头");
    }

    // ==================== Helpers ====================

    private static void assertCode(ResponseCode expected, Runnable action) {
        AppException ex = assertThrows(AppException.class, action::run);
        assertEquals(expected.getCode(), ex.getCode());
    }

    private static MockHttpServletRequest streamingChunkedRequest(String method, String uri, long totalBytes, AtomicLong pulledCounter) {
        MockHttpServletRequest request = new MockHttpServletRequest(method, uri) {
            @Override
            public long getContentLengthLong() {
                return -1L;
            }

            @Override
            public int getContentLength() {
                return -1;
            }

            @Override
            public ServletInputStream getInputStream() {
                return new ServletInputStream() {
                    private long remaining = totalBytes;
                    private final AtomicBoolean finished = new AtomicBoolean(false);

                    @Override
                    public int read() {
                        if (remaining <= 0) {
                            finished.set(true);
                            return -1;
                        }
                        remaining--;
                        pulledCounter.incrementAndGet();
                        return 'a';
                    }

                    @Override
                    public int read(byte[] b, int off, int len) {
                        if (remaining <= 0) {
                            finished.set(true);
                            return -1;
                        }
                        int chunk = (int) Math.min(len, Math.min(remaining, 8192L));
                        for (int i = 0; i < chunk; i++) {
                            b[off + i] = 'a';
                        }
                        remaining -= chunk;
                        pulledCounter.addAndGet(chunk);
                        if (remaining == 0) {
                            finished.set(true);
                        }
                        return chunk;
                    }

                    @Override
                    public boolean isFinished() {
                        return finished.get();
                    }

                    @Override
                    public boolean isReady() {
                        return true;
                    }

                    @Override
                    public void setReadListener(ReadListener readListener) {}
                };
            }
        };
        request.addHeader("Transfer-Encoding", "chunked");
        return request;
    }

    private static void drainStream(ServletInputStream in) throws IOException {
        byte[] buf = new byte[4096];
        while (in.read(buf) >= 0) {
            // 持续消费直到 EOF 或触发 PayloadTooLargeException
        }
    }

    private static ProductImageStorageProperties qiniuProps(String ak, String sk, String domain, boolean privateBucket) {
        ProductImageStorageProperties props = new ProductImageStorageProperties();
        props.setProvider("QINIU");
        ProductImageStorageProperties.Qiniu qiniu = props.getQiniu();
        qiniu.setAccessKey(ak);
        qiniu.setSecretKey(sk);
        qiniu.setBucket("fake-bucket");
        qiniu.setDownloadDomain(domain);
        qiniu.setPrivateBucket(privateBucket);
        qiniu.setRegion("z0");
        return props;
    }

    private static QiniuObjectGateway qiniuGateway(String ak, String sk, String domain, boolean privateBucket) {
        return new QiniuObjectGateway(qiniuProps(ak, sk, domain, privateBucket), FIXED_CLOCK);
    }

    private static byte[] realPng() throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        ImageIO.write(new java.awt.image.BufferedImage(4, 4, java.awt.image.BufferedImage.TYPE_INT_RGB), "png", out);
        return out.toByteArray();
    }
}
