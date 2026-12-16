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
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.domain.identity.adapter.repository.IRoleRepository;
import cn.bugstack.ai.domain.identity.model.aggregate.UserAccountAggregate;
import cn.bugstack.ai.domain.identity.model.valobj.InvitationVO;
import cn.bugstack.ai.domain.identity.model.valobj.MembershipVO;
import cn.bugstack.ai.domain.identity.model.valobj.MerchantPermissions;
import cn.bugstack.ai.domain.identity.model.valobj.UserAccountStatusEnumVO;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.identity.service.impl.AccessServiceImpl;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.infrastructure.config.QiniuPublicHttpPolicy;
import cn.bugstack.ai.infrastructure.gateway.GatewayCircuitBreaker;
import cn.bugstack.ai.infrastructure.gateway.QiniuObjectGateway;
import cn.bugstack.ai.trigger.http.AuthController;
import cn.bugstack.ai.trigger.http.GlobalApiExceptionHandler;
import cn.bugstack.ai.trigger.http.RequestBodyLimitFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import cn.bugstack.ai.types.exception.AppException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.qiniu.common.QiniuException;
import com.qiniu.storage.BucketManager;
import com.qiniu.storage.UpCompletionHandler;
import com.qiniu.storage.UploadManager;
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ReadListener;
import jakarta.servlet.ServletInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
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
import org.springframework.security.web.authentication.logout.LogoutHandler;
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
        for (String uploadPath : List.of("/api/v1/knowledge/bases/kb-1/documents", "/api/v1/merchants/m-1/images", "/api/v1/merchants/m-1/store/images")) {
            AtomicLong uploadPulled = new AtomicLong();
            MockHttpServletRequest uploadReq = streamingChunkedRequest("POST", uploadPath, 64L * 1024 * 1024, uploadPulled);
            MockHttpServletResponse uploadRes = new MockHttpServletResponse();
            filter.doFilter(uploadReq, uploadRes, (req, res) -> drainStream(req.getInputStream()));

            assertEquals(413, uploadRes.getStatus(), "上传路由超 3 MB 必须返回 413: " + uploadPath);
            assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(uploadRes.getContentAsString()).get("code").asText());
            assertTrue(uploadPulled.get() <= RequestBodyLimitFilter.MAX_BODY_BYTES + 1L, "上传流读取量不得超过 MAX_BODY_BYTES + 1: " + uploadPulled.get());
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

    @Test
    void adversarialRequestBodyFilterBlocksAllReadPathsOverflowSmugglingFormBypassAndCommittedEdgeCases() throws Exception {
        RequestBodyLimitFilter filter = new RequestBodyLimitFilter(MAPPER);
        FilterChain neverCalled = (req, res) -> fail("走私或畸形请求头不得进入后续过滤器链");

        // 1) 所有读取路径（read() / read(byte[]) / read(byte[], off, len) / readLine / transferTo）均在 MAX_JSON_BODY_BYTES + 1 截断
        long hugeStreamSize = 32L * 1024 * 1024;
        for (String mode : List.of("singleByte", "byteArray", "slice", "readLine", "transferTo")) {
            AtomicLong pulled = new AtomicLong();
            MockHttpServletRequest req = streamingChunkedRequest("POST", "/api/v1/orders", hugeStreamSize, pulled);
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, (wrappedReq, wrappedRes) -> {
                ServletInputStream in = wrappedReq.getInputStream();
                switch (mode) {
                    case "singleByte" -> {
                        while (in.read() >= 0) {
                            // 逐字节读取直至超限
                        }
                    }
                    case "byteArray" -> {
                        byte[] buf = new byte[4096];
                        while (in.read(buf) >= 0) {
                            // 全数组读取直至超限
                        }
                    }
                    case "slice" -> {
                        byte[] buf = new byte[4096];
                        while (in.read(buf, 16, 2048) >= 0) {
                            // 偏移切片读取直至超限
                        }
                    }
                    case "readLine" -> {
                        byte[] line = new byte[1024];
                        while (in.readLine(line, 0, line.length) >= 0) {
                            // 按行读取直至超限
                        }
                    }
                    case "transferTo" -> in.transferTo(OutputStream.nullOutputStream());
                    default -> fail("未知模式: " + mode);
                }
            });
            assertEquals(413, res.getStatus(), "读取模式超限必须返回 413: " + mode);
            assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(res.getContentAsString()).get("code").asText());
            assertTrue(
                pulled.get() <= RequestBodyLimitFilter.MAX_JSON_BODY_BYTES + 1L,
                "读取模式 " + mode + " 拉取字节数不得超过上限+1，实际：" + pulled.get()
            );
        }

        // 2) 有符号 long 溢出防护：恶意/异常底层流返回大 n 且 count 接近 Long.MAX_VALUE 时不得回绕绕过
        AtomicBoolean closed = new AtomicBoolean(false);
        MockHttpServletRequest overflowDelegateReq = new MockHttpServletRequest("POST", "/api/v1/orders") {
            @Override
            public long getContentLengthLong() {
                return -1L;
            }

            @Override
            public ServletInputStream getInputStream() {
                return new ServletInputStream() {
                    @Override
                    public int read() {
                        return 'x';
                    }

                    @Override
                    public int read(byte[] b, int off, int len) {
                        // 故意违背契约返回 Integer.MAX_VALUE，验证过滤器用差值比较而非 count + n 累加。
                        return Integer.MAX_VALUE;
                    }

                    @Override
                    public void close() {
                        closed.set(true);
                    }

                    @Override
                    public boolean isFinished() {
                        return false;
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
        MockHttpServletResponse overflowDelegateRes = new MockHttpServletResponse();
        filter.doFilter(overflowDelegateReq, overflowDelegateRes, (req, res) -> {
            try (ServletInputStream in = req.getInputStream()) {
                ReflectionTestUtils.setField(in, "count", Long.MAX_VALUE - 4L);
                ReflectionTestUtils.setField(in, "maxBytes", Long.MAX_VALUE);
                in.read(new byte[16], 0, 16);
                fail("长整型边界溢出必须触发 PayloadTooLargeException");
            }
        });
        assertEquals(413, overflowDelegateRes.getStatus());
        assertTrue(closed.get(), "BoundedServletInputStream.close() 必须关闭底层委托流");

        // 3) CL+TE 走私、控制字符/NUL/CRLF Content-Length、超大与冲突/非法双头、容器长度冲突 -> 全部 400 0002
        MockHttpServletRequest clTeReq = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        clTeReq.addHeader("Content-Length", "16");
        clTeReq.addHeader("Transfer-Encoding", "chunked");
        MockHttpServletResponse clTeRes = new MockHttpServletResponse();
        filter.doFilter(clTeReq, clTeRes, neverCalled);
        assertEquals(400, clTeRes.getStatus());
        assertEquals(ResponseCode.ILLEGAL_PARAMETER.getCode(), MAPPER.readTree(clTeRes.getContentAsString()).get("code").asText());

        for (String controlCl : List.of("10\r\n", "10\n", "10\0", "\010")) {
            MockHttpServletRequest req = new MockHttpServletRequest("POST", "/api/v1/auth/login");
            req.addHeader("Content-Length", controlCl);
            MockHttpServletResponse res = new MockHttpServletResponse();
            filter.doFilter(req, res, neverCalled);
            assertEquals(400, res.getStatus(), "含控制字符的 Content-Length 必须 400 拒绝");
        }

        MockHttpServletRequest hugeThenBad = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        hugeThenBad.addHeader("Content-Length", "999999999999999999999999999999");
        hugeThenBad.addHeader("Content-Length", "abc");
        MockHttpServletResponse hugeThenBadRes = new MockHttpServletResponse();
        filter.doFilter(hugeThenBad, hugeThenBadRes, neverCalled);
        assertEquals(400, hugeThenBadRes.getStatus());

        MockHttpServletRequest hugeThenSmall = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        hugeThenSmall.addHeader("Content-Length", "999999999999999999999999999999");
        hugeThenSmall.addHeader("Content-Length", "16");
        MockHttpServletResponse hugeThenSmallRes = new MockHttpServletResponse();
        filter.doFilter(hugeThenSmall, hugeThenSmallRes, neverCalled);
        assertEquals(400, hugeThenSmallRes.getStatus());

        MockHttpServletRequest mismatchContainer = new MockHttpServletRequest("POST", "/api/v1/auth/login") {
            @Override
            public long getContentLengthLong() {
                return 64L;
            }
        };
        mismatchContainer.addHeader("Content-Length", "16");
        MockHttpServletResponse mismatchContainerRes = new MockHttpServletResponse();
        filter.doFilter(mismatchContainer, mismatchContainerRes, neverCalled);
        assertEquals(400, mismatchContainerRes.getStatus());

        // 4) 编码路径穿越、矩阵参数与尾部换行不得获取 3 MB 上传配额
        for (String spoofedRoute : List.of(
            "/api/v1/merchants/%2e%2e/images",
            "/api/v1/merchants/m-1;bypass=1/images",
            "/api/v1/merchants/m-1/images\n",
            "/api/v1/knowledge/bases/kb-1/documents\r\n"
        )) {
            assertEquals(
                RequestBodyLimitFilter.MAX_JSON_BODY_BYTES,
                RequestBodyLimitFilter.resolveMaxBodyBytes(new MockHttpServletRequest("POST", spoofedRoute)),
                "伪造路由不得获得 3 MB 额度: " + spoofedRoute
            );
        }

        // 5) 分块 application/x-www-form-urlencoded 经 getParameter("_csrf") 不得绕过 256 KiB 限制
        AtomicLong formPulled = new AtomicLong();
        MockHttpServletRequest chunkedFormReq = streamingChunkedRequest("POST", "/api/v1/auth/login", hugeStreamSize, formPulled);
        chunkedFormReq.setContentType("application/x-www-form-urlencoded; charset=UTF-8");
        MockHttpServletResponse chunkedFormRes = new MockHttpServletResponse();
        filter.doFilter(chunkedFormReq, chunkedFormRes, (req, res) -> req.getParameter("_csrf"));
        assertEquals(413, chunkedFormRes.getStatus());
        assertTrue(formPulled.get() <= RequestBodyLimitFilter.MAX_JSON_BODY_BYTES + 1L);

        // 6) 响应已提交边界：前置超限不破坏已提交响应；链内已提交后超限不篡改已提交正文并向上抛异常；未提交脏缓冲与吞异常均写干净 413
        MockHttpServletRequest preCommittedReq = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        preCommittedReq.addHeader("Content-Length", String.valueOf(RequestBodyLimitFilter.MAX_JSON_BODY_BYTES + 10L));
        MockHttpServletResponse preCommittedRes = new MockHttpServletResponse();
        preCommittedRes.setStatus(202);
        preCommittedRes.getWriter().write("already-sent");
        preCommittedRes.flushBuffer();
        assertTrue(preCommittedRes.isCommitted());
        assertDoesNotThrow(() -> filter.doFilter(preCommittedReq, preCommittedRes, neverCalled));
        assertEquals(202, preCommittedRes.getStatus());
        assertEquals("already-sent", preCommittedRes.getContentAsString());

        AtomicLong committedPulled = new AtomicLong();
        MockHttpServletRequest midCommittedReq = streamingChunkedRequest("POST", "/api/v1/orders", hugeStreamSize, committedPulled);
        MockHttpServletResponse midCommittedRes = new MockHttpServletResponse();
        assertThrows(RequestBodyLimitFilter.PayloadTooLargeException.class, () ->
            filter.doFilter(midCommittedReq, midCommittedRes, (req, res) -> {
                ((MockHttpServletResponse) res).setStatus(200);
                res.getWriter().write("stream-started");
                res.flushBuffer();
                drainStream(req.getInputStream());
            })
        );
        assertEquals(200, midCommittedRes.getStatus());
        assertEquals("stream-started", midCommittedRes.getContentAsString());

        AtomicLong dirtyOutPulled = new AtomicLong();
        MockHttpServletRequest dirtyOutReq = streamingChunkedRequest("POST", "/api/v1/orders", hugeStreamSize, dirtyOutPulled);
        MockHttpServletResponse dirtyOutRes = new MockHttpServletResponse();
        filter.doFilter(dirtyOutReq, dirtyOutRes, (req, res) -> {
            res.getOutputStream().write("partial-bytes".getBytes(StandardCharsets.UTF_8));
            drainStream(req.getInputStream());
        });
        assertEquals(413, dirtyOutRes.getStatus());
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(dirtyOutRes.getContentAsString()).get("code").asText());
        assertFalse(dirtyOutRes.getContentAsString().contains("partial-bytes"));

        AtomicLong swallowedPulled = new AtomicLong();
        MockHttpServletRequest swallowedReq = streamingChunkedRequest("POST", "/api/v1/orders", hugeStreamSize, swallowedPulled);
        MockHttpServletResponse swallowedRes = new MockHttpServletResponse();
        filter.doFilter(swallowedReq, swallowedRes, (req, res) -> {
            try {
                drainStream(req.getInputStream());
            } catch (IOException ignored) {
                ((MockHttpServletResponse) res).setStatus(200);
            }
        });
        assertEquals(413, swallowedRes.getStatus());
        assertEquals(ResponseCode.REQUEST_TOO_LARGE.getCode(), MAPPER.readTree(swallowedRes.getContentAsString()).get("code").asText());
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

        // 5) 空白角色、跨用户/跨商户行泄露、撤销跨商户错配、空过期时间邀请与不可变权限映射均必须默拒或过滤
        when(repo.member("blank-role-u", "m-1", true)).thenReturn(new MembershipVO("m-1", "blank-role-u", "   ", "ACTIVE"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.requireMember("blank-role-u", "m-1", false));

        when(repo.memberships("owner-a")).thenReturn(
            List.of(new MembershipVO("m-1", "owner-a", "OWNER", "ACTIVE"), new MembershipVO("m-2", "other-u", "OWNER", "ACTIVE"))
        );
        List<MembershipVO> ownMemberships = access.memberships("owner-a");
        assertEquals(1, ownMemberships.size());
        assertEquals("owner-a", ownMemberships.get(0).userId());

        when(repo.member("owner-a", "m-1", true)).thenReturn(new MembershipVO("m-1", "owner-a", "OWNER", "ACTIVE"));
        when(repo.members("m-1")).thenReturn(
            List.of(new MembershipVO("m-1", "clerk-a", "CLERK", "ACTIVE"), new MembershipVO("m-other", "clerk-b", "CLERK", "ACTIVE"))
        );
        List<MembershipVO> scopedMembers = access.members("owner-a", "m-1");
        assertEquals(1, scopedMembers.size());
        assertEquals("m-1", scopedMembers.get(0).merchantId());

        when(repo.member("clerk-b", "m-1", false)).thenReturn(new MembershipVO("m-other", "clerk-b", "CLERK", "ACTIVE"));
        assertCode(ResponseCode.AUTH_FORBIDDEN, () -> access.revoke("owner-a", "m-1", "clerk-b"));

        when(repo.invitation("inv-no-exp")).thenReturn(new InvitationVO("inv-no-exp", "m-1", "u-invitee", "PENDING", null));
        assertCode(ResponseCode.STATE_CONFLICT, () -> access.accept("u-invitee", "inv-no-exp"));

        clearInvocations(accounts);
        assertCode(ResponseCode.NOT_FOUND, () -> access.invite("owner-a", "m-1", "   "));
        verify(accounts, never()).findUserId(any());

        Map<String, Set<String>> wsPerms = access.workspacePermissions("owner-a", List.of(new MembershipVO("m-1", "owner-a", "OWNER", "ACTIVE")));
        assertThrows(UnsupportedOperationException.class, () -> wsPerms.put("m-evil", MerchantPermissions.OWNER));
    }

    // ==================== 3. AuthController ====================

    @Test
    void authControllerRotatesSessionOnRegisterAndLoginInvalidatesOnLogoutAndNeverLeaksSecrets(CapturedOutput output) throws Exception {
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

        GlobalApiExceptionHandler exceptionHandler = new GlobalApiExceptionHandler(new ObjectMapper());

        // 3) /me 拒绝 null 或空白 principal
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED, assertThrows(AppException.class, () -> controller.me(null)).getResponseCode());
        assertEquals(ResponseCode.AUTH_UNAUTHENTICATED, assertThrows(AppException.class, () -> controller.me(() -> "   ")).getResponseCode());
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
            (org.springframework.security.web.context.SecurityContextRepository) mock(org.springframework.security.web.context.SecurityContextRepository.class)
        );
        doThrow(new IllegalStateException("redis-write-failed password=" + rawPassword))
            .when((org.springframework.security.web.context.SecurityContextRepository) ReflectionTestUtils.getField(controller, "securityContextRepository"))
            .saveContext(any(), any(), any());
        IllegalStateException failedLoginEx = assertThrows(IllegalStateException.class, () -> controller.login(loginReq));
        var failedLoginEntity = exceptionHandler.handleUnexpected(failedLoginEx, request, response);
        assertEquals(500, failedLoginEntity.getStatusCode().value());
        assertEquals(ResponseCode.UN_ERROR.getCode(), failedLoginEntity.getBody().getCode());
        assertTrue(midFailSession.isInvalid(), "登录中途异常必须销毁半成品会话");
        assertNull(SecurityContextHolder.getContext().getAuthentication(), "登录中途异常必须清空线程上下文");
        assertFalse(String.valueOf(failedLoginEntity.getBody().getInfo()).contains(rawPassword));
        assertFalse(output.getAll().contains(rawPassword), "日志严禁泄露明文密码");

        // 6) 无会话匿名注册不得报错也不得创建多余会话；/me 遇到停用账号立即销毁会话；logoutHandler 抛异常时仍兜底销毁会话；超长用户名限流键被收敛
        MockHttpServletRequest statelessReq = new MockHttpServletRequest("POST", "/api/v1/auth/register");
        MockHttpServletResponse statelessRes = new MockHttpServletResponse();
        ReflectionTestUtils.setField(controller, "servletRequest", statelessReq);
        ReflectionTestUtils.setField(controller, "servletResponse", statelessRes);
        assertEquals(ResponseCode.SUCCESS.getCode(), controller.register(registerReq).getCode());
        assertNull(statelessReq.getSession(false), "无既有会话的注册不得凭空创建会话");
        assertEquals("no-store", statelessRes.getHeader("Cache-Control"));

        MockHttpSession disabledSession = new MockHttpSession();
        MockHttpServletRequest disabledReq = new MockHttpServletRequest("GET", "/api/v1/auth/me");
        disabledReq.setSession(disabledSession);
        MockHttpServletResponse disabledRes = new MockHttpServletResponse();
        ReflectionTestUtils.setField(controller, "servletRequest", disabledReq);
        ReflectionTestUtils.setField(controller, "servletResponse", disabledRes);
        when(userAccountService.requireActive("disabled-u")).thenThrow(new AppException(ResponseCode.AUTH_ACCOUNT_DISABLED));
        AppException disabledMe = assertThrows(AppException.class, () -> controller.me(() -> "disabled-u"));
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED, disabledMe.getResponseCode());
        assertEquals(403, disabledMe.getHttpStatus());
        assertTrue(disabledSession.isInvalid(), "/me 检测到停用账号必须立即销毁会话");
        assertEquals("no-store", disabledRes.getHeader("Cache-Control"));

        MockHttpSession brokenLogoutSession = new MockHttpSession();
        MockHttpServletRequest brokenLogoutReq = new MockHttpServletRequest("POST", "/api/v1/auth/logout");
        brokenLogoutReq.setSession(brokenLogoutSession);
        MockHttpServletResponse brokenLogoutRes = new MockHttpServletResponse();
        ReflectionTestUtils.setField(controller, "servletRequest", brokenLogoutReq);
        ReflectionTestUtils.setField(controller, "servletResponse", brokenLogoutRes);
        LogoutHandler throwingLogout = (req, res, auth) -> {
            throw new IllegalStateException("redis-csrf-clear-error password=" + rawPassword);
        };
        ReflectionTestUtils.setField(controller, "logoutHandler", throwingLogout);
        assertEquals(ResponseCode.SUCCESS.getCode(), controller.logout().getCode());
        assertTrue(brokenLogoutSession.isInvalid(), "即使 LogoutHandler 抛异常，兜底清理仍必须销毁 HttpSession");
        assertNull(SecurityContextHolder.getContext().getAuthentication());

        // 即使上游账号服务异常返回停用聚合，login() 二次核验也必须以 A0003 拒绝且不建会话
        UserAccountAggregate disabledAccount = UserAccountAggregate.reconstitute(
            "u-disabled-2",
            "disabled_user",
            "停用账号",
            UserAccountStatusEnumVO.DISABLED,
            1L
        );
        when(userAccountService.authenticate("disabled_user", rawPassword)).thenReturn(disabledAccount);
        MockHttpServletRequest disabledLoginReq = new MockHttpServletRequest("POST", "/api/v1/auth/login");
        MockHttpServletResponse disabledLoginRes = new MockHttpServletResponse();
        ReflectionTestUtils.setField(controller, "servletRequest", disabledLoginReq);
        ReflectionTestUtils.setField(controller, "servletResponse", disabledLoginRes);
        LoginRequestDTO disabledLoginDto = new LoginRequestDTO();
        disabledLoginDto.setUsername("disabled_user");
        disabledLoginDto.setPassword(rawPassword);
        AppException disabledLoginEx = assertThrows(AppException.class, () -> controller.login(disabledLoginDto));
        assertEquals(ResponseCode.AUTH_ACCOUNT_DISABLED, disabledLoginEx.getResponseCode());
        assertEquals(403, disabledLoginEx.getHttpStatus());
        assertNull(disabledLoginReq.getSession(false));
        assertEquals("no-store", disabledLoginRes.getHeader("Cache-Control"));

        // 超长用户名限流键不得直接膨胀写入配额后端
        IRequestQuotaRepository quotaMock = mock(IRequestQuotaRepository.class);
        when(quotaMock.acquire(eq("login-account"), eq("__oversized__"), eq(30), eq(60))).thenReturn(15L);
        ReflectionTestUtils.setField(controller, "quotas", quotaMock);
        ReflectionTestUtils.setField(controller, "rateLimitEnabled", true);
        LoginRequestDTO hugeUserDto = new LoginRequestDTO();
        hugeUserDto.setUsername("u".repeat(5000));
        hugeUserDto.setPassword(rawPassword);
        MockHttpServletResponse rateLimitedRes = new MockHttpServletResponse();
        ReflectionTestUtils.setField(controller, "servletResponse", rateLimitedRes);
        AppException rateLimitedEx = assertThrows(AppException.class, () -> controller.login(hugeUserDto));
        var rateLimitedEntity = exceptionHandler.handleAppException(rateLimitedEx, disabledLoginReq, rateLimitedRes);
        assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), rateLimitedEntity.getBody().getCode());
        assertEquals(429, rateLimitedEntity.getStatusCode().value());
        assertEquals("15", rateLimitedEntity.getHeaders().getFirst("Retry-After"));
        assertEquals("no-store", rateLimitedRes.getHeader("Cache-Control"));
        verify(quotaMock).acquire("login-account", "__oversized__", 30, 60);
        assertFalse(output.getAll().contains(rawPassword), "所有认证异常路径均严禁泄露明文密码");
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
        assertEquals(CircuitBreaker.State.CLOSED, gateway.uploadCircuitBreaker().snapshot().state());

        // 3) SSRF / 内网 / 元数据 / DNS 重绑定 / 畸形下载域名必须在构造期与运行时 downloadUrl 均被拦截
        for (String unsafeHost : List.of(
            "localhost",
            "api.localhost",
            "store.local",
            "metadata.google.internal",
            "metadata.goog",
            "metadata.tencentyun.com",
            "service.internal",
            "service.lan",
            "internal.corp",
            "1.0.0.127.in-addr.arpa",
            "127.0.0.1.nip.io",
            "169.254.169.254.sslip.io",
            "10.0.0.1.xip.io",
            "localtest.me",
            "sub.lvh.me",
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "100.100.100.200",
            "0.0.0.0",
            "[::1]",
            "::1",
            "169.254.169.254",
            "CDN.EXAMPLE.COM",
            "cdn.example.com.",
            "cdn.example.com:8443",
            "user:pass@cdn.example.com",
            "cdn.example.com/evil",
            "cdn.example.com\r\nX-Evil: 1",
            "cdn.example.com\0.evil.com"
        )) {
            assertFalse(QiniuObjectGateway.isSafeDownloadHost(unsafeHost), "不安全下载主机必须拒绝: " + unsafeHost);
        }
        ProductImageStorageProperties internalProps = qiniuProps(akSentinel, skSentinel, "metadata.google.internal", true);
        assertThrows(IllegalStateException.class, () -> new QiniuObjectGateway(internalProps, FIXED_CLOCK));
        ProductImageStorageProperties rebindProps = qiniuProps(akSentinel, skSentinel, "169.254.169.254.nip.io", true);
        assertThrows(IllegalStateException.class, () -> new QiniuObjectGateway(rebindProps, FIXED_CLOCK));

        // 模拟运行期配置被篡改为内网域名、TTL 越界或明文 HTTP 域名被篡改，downloadUrl 必须拒绝且不泄露凭据
        ProductImageStorageProperties mutatedProps = qiniuProps(akSentinel, skSentinel, "cdn.example.com", true);
        QiniuObjectGateway mutatedGateway = new QiniuObjectGateway(mutatedProps, FIXED_CLOCK);
        mutatedProps.getQiniu().setDownloadDomain("metadata.google.internal");
        assertCode(ResponseCode.UN_ERROR, () -> mutatedGateway.downloadUrl(validKey));
        mutatedProps.getQiniu().setDownloadDomain("cdn.example.com");
        mutatedProps.getQiniu().setSignatureTtlSeconds(Long.MAX_VALUE);
        assertCode(ResponseCode.UN_ERROR, () -> mutatedGateway.downloadUrl(validKey));
        mutatedProps.getQiniu().setSignatureTtlSeconds(0L);
        assertCode(ResponseCode.UN_ERROR, () -> mutatedGateway.downloadUrl(validKey));

        ProductImageStorageProperties publicTestProps = qiniuProps(akSentinel, skSentinel, "abcd1234.hb-bkt.clouddn.com", false);
        QiniuPublicHttpPolicy publicHttpPolicy = QiniuPublicHttpPolicy.resolve(true, Set.of("dev"), Set.of(), "127.0.0.1", publicTestProps);
        QiniuObjectGateway publicHttpGateway = new QiniuObjectGateway(publicTestProps, FIXED_CLOCK, publicHttpPolicy);
        assertTrue(publicHttpGateway.downloadUrl(validKey).startsWith("http://abcd1234.hb-bkt.clouddn.com/"));
        publicTestProps.getQiniu().setDownloadDomain("cdn.example.com");
        assertCode(ResponseCode.UN_ERROR, () -> publicHttpGateway.downloadUrl(validKey));

        // 4) 非 2xx HTTP 响应、含 token/AK/SK/下游正文的异常与 QiniuException 必须关闭响应流且绝不泄露敏感信息
        String downstreamBodySentinel = "downstream-secret-body-7733";
        AtomicReference<String> capturedUploadToken = new AtomicReference<>();
        com.qiniu.http.Response non2xxUpload = mock(com.qiniu.http.Response.class);
        when(non2xxUpload.isOK()).thenReturn(false);
        doAnswer(inv -> {
            capturedUploadToken.set(inv.getArgument(2));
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
        assertNotNull(capturedUploadToken.get());

        // 模拟 SDK 抛出携带 uploadToken、AK、SK 与下游响应正文的 IOException，验证零泄露
        doAnswer(inv -> {
            String tok = inv.getArgument(2);
            throw new IOException("Authorization: UpToken " + tok + " ak=" + akSentinel + " sk=" + skSentinel + " body=" + downstreamBodySentinel);
        })
            .when(uploadManager)
            .asyncPut(any(byte[].class), anyString(), anyString(), any(), anyString(), anyBoolean(), any());
        AppException leakAttemptErr = assertThrows(AppException.class, () -> gateway.upload(realPng, validKey, "image/png"));
        assertEquals(ResponseCode.UN_ERROR.getCode(), leakAttemptErr.getCode());
        assertNull(leakAttemptErr.getCause());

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

        String diagnostics = output.getAll() + " " + gateway + " " + uploadErr.getMessage() + " " + leakAttemptErr.getMessage() + " " + deleteErr.getMessage();
        assertFalse(diagnostics.contains(akSentinel), "日志/诊断/toString 严禁泄露七牛 AccessKey");
        assertFalse(diagnostics.contains(skSentinel), "日志/诊断/toString 严禁泄露七牛 SecretKey");
        assertFalse(diagnostics.contains(capturedUploadToken.get()), "日志/诊断严禁泄露七牛 uploadToken");
        assertFalse(diagnostics.contains(downstreamBodySentinel), "日志/诊断严禁泄露下游异常正文");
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
