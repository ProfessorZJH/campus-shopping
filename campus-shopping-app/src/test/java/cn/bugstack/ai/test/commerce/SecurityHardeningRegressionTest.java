package cn.bugstack.ai.test.commerce;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.security.test.web.servlet.setup.SecurityMockMvcConfigurers.springSecurity;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import cn.bugstack.ai.config.ProductionSecurityGuard;
import cn.bugstack.ai.config.SessionSecurityConfig;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.infrastructure.adapter.repository.RequestQuotaRepository;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageConfig;
import cn.bugstack.ai.infrastructure.redis.CampusRedisHub;
import cn.bugstack.ai.infrastructure.redis.RedisClients;
import cn.bugstack.ai.trigger.http.AuthenticationRateFilter;
import cn.bugstack.ai.trigger.http.ProtectedQuotaFilter;
import cn.bugstack.ai.trigger.http.PublicAntiCrawlerFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.FilterChain;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.support.DefaultListableBeanFactory;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockServletContext;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

/**
 * Track 8 安全加固与防刷精度回归测试：
 * 覆盖生产启动门禁（防凭据泄露）、现代防御纵深 HTTP 响应头、标准 Retry-After、防伪造 X-Forwarded-For 及降级本地滑窗内存上限。
 */
class SecurityHardeningRegressionTest {

    private static final String STRONG_AI_KEY = "kX9_vP2-mN8qR4tW7yZ1cB5fH3jL6sD0gK8pQ2wE4rT";
    private static final String STRONG_ADMIN_PWD = "Adm!n#Campus9876";

    private final ObjectMapper mapper = new ObjectMapper();

    private static MockEnvironment strongProdEnv() {
        return new MockEnvironment()
            .withProperty("server.servlet.session.cookie.secure", "true")
            .withProperty("SESSION_COOKIE_SECURE", "true")
            .withProperty("spring.datasource.url", "jdbc:mysql://mysql:3306/campus_shopping?sslMode=VERIFY_IDENTITY")
            .withProperty("campus.redis.enabled", "true")
            .withProperty("campus.redis.security-password", "sec-redis-prod-auth-918273")
            .withProperty("campus.redis.cache-password", "cache-redis-prod-auth-654321")
            .withProperty("campus.redis.namespace", "cs:prod")
            .withProperty("campus.ai.url", "http://ai:8100")
            .withProperty("campus.ai.service-key", STRONG_AI_KEY)
            .withProperty("campus.ai.secret.master-key", "M4st3r#K3y_Prod_AiPr0v1der_9xQ7wL2nR8vT5")
            .withProperty("campus.bootstrap.enabled", "true")
            .withProperty("campus.bootstrap.username", "campus_admin")
            .withProperty("campus.bootstrap.password", STRONG_ADMIN_PWD);
    }

    @Test
    void productionGuardRejectsWeakAiServiceKeyAndNeverLeaksSecret() {
        assertDoesNotThrow(() -> ProductionSecurityGuard.validate(strongProdEnv()));

        List<String> weakKeys = List.of(
            "",
            "   ",
            "short-secret-123",
            "changeme",
            "test",
            "dev-key",
            "changeme-production-key-00001",
            "dev-key-12345678901234567890",
            "test-key-12345678901234567890",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "1234567890123456789012345678"
        );
        for (String weakKey : weakKeys) {
            IllegalStateException ex = assertThrows(
                IllegalStateException.class,
                () -> ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.ai.service-key", weakKey)),
                "弱 AI_SERVICE_KEY 必须被拒绝"
            );
            String trimmed = weakKey.trim();
            if (trimmed.length() >= 4) {
                assertFalse(ex.getMessage().contains(trimmed), "异常消息严禁泄露 AI_SERVICE_KEY 原文");
            }
        }

        IllegalStateException envKeyEx = assertThrows(IllegalStateException.class, () ->
            ProductionSecurityGuard.validate(
                strongProdEnv().withProperty("campus.ai.service-key", "").withProperty("AI_SERVICE_KEY", "dev-key-placeholder-secret-99")
            )
        );
        assertFalse(envKeyEx.getMessage().contains("dev-key-placeholder-secret-99"));
    }

    @Test
    void productionGuardRejectsInsecureCookieAndWeakBootstrapPasswordWithoutLeakingPassword() {
        assertThrows(IllegalStateException.class, () ->
            ProductionSecurityGuard.validate(strongProdEnv().withProperty("server.servlet.session.cookie.secure", "false"))
        );
        for (String falseLike : List.of("false", "0", "no", "off")) {
            assertThrows(IllegalStateException.class, () -> ProductionSecurityGuard.validate(strongProdEnv().withProperty("SESSION_COOKIE_SECURE", falseLike)));
        }

        IllegalStateException malformedDbUrlEx = assertThrows(IllegalStateException.class, () ->
            ProductionSecurityGuard.validate(
                strongProdEnv().withProperty(
                    "spring.datasource.url",
                    "jdbc:mysql://mysql:3306/campus_shopping?sslMode=VERIFY_IDENTITY&trustCertificateKeyStorePassword=Top%ZZSecret99"
                )
            )
        );
        assertFalse(malformedDbUrlEx.getMessage().contains("Top%ZZSecret99"));
        assertFalse(malformedDbUrlEx.getMessage().contains("ZZ"));

        List<String> weakPasswords = List.of(
            "",
            "Sh0rt!789",
            "onlylowercaseletters",
            "ONLYUPPERCASELETTERS",
            "lowercaseanddigits99",
            "Password#2026Campus",
            "Changeme!2026Campus",
            "Aa1!Aa1!Aa1!Aa1!"
        );
        for (String weakPwd : weakPasswords) {
            IllegalStateException ex = assertThrows(
                IllegalStateException.class,
                () -> ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.bootstrap.password", weakPwd)),
                "弱管理员初始密码必须被拒绝"
            );
            if (!weakPwd.isBlank()) {
                assertFalse(ex.getMessage().contains(weakPwd), "异常消息严禁泄露管理员密码原文");
            }
        }

        // 未启用 BOOTSTRAP_ADMIN 时不强制要求 ADMIN_PASSWORD
        assertDoesNotThrow(() ->
            ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.bootstrap.enabled", "false").withProperty("campus.bootstrap.password", ""))
        );
    }

    @Test
    void productionGuardEnforcesWildcardAndStrictTlsAiUrlRules() {
        for (String badUrl : List.of(
            "http://*:8100",
            "https://*.ai.example.com",
            "http://0.0.0.0:8100",
            "http://[::]:8100",
            "http://[::0]:8100",
            "http://svc_user:TopSecretUrlPwd99@ai:8100"
        )) {
            IllegalStateException ex = assertThrows(IllegalStateException.class, () ->
                ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.ai.url", badUrl))
            );
            assertFalse(ex.getMessage().contains("TopSecretUrlPwd99"), "异常消息严禁泄露 URL 内嵌凭据");
        }

        // 默认 campus.security.require-tls-ai=false 允许回环与容器内网 HTTP
        assertDoesNotThrow(() -> ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.ai.url", "http://127.0.0.1:8100")));
        assertDoesNotThrow(() -> ProductionSecurityGuard.validate(strongProdEnv().withProperty("campus.ai.url", "http://ai:8100")));

        // 开启严格 TLS 后：拒绝非回环明文 HTTP（含非法伪回环段），放行回环 HTTP 与外部 HTTPS
        for (String plainExternal : List.of("http://ai.external.example.com:8100", "http://203.0.113.25:8100", "http://ai:8100", "http://127.999.0.1:8100")) {
            assertThrows(IllegalStateException.class, () ->
                ProductionSecurityGuard.validate(
                    strongProdEnv().withProperty("campus.security.require-tls-ai", "true").withProperty("campus.ai.url", plainExternal)
                )
            );
        }
        assertDoesNotThrow(() ->
            ProductionSecurityGuard.validate(
                strongProdEnv().withProperty("campus.security.require-tls-ai", "true").withProperty("campus.ai.url", "https://ai.external.example.com")
            )
        );
        assertDoesNotThrow(() ->
            ProductionSecurityGuard.validate(
                strongProdEnv().withProperty("campus.security.require-tls-ai", "true").withProperty("campus.ai.url", "http://127.0.0.1:8100")
            )
        );
    }

    @Test
    void productionSecurityGuardBeanOnlyFiresUnderProdProfileAndKeepsDevTestClean() {
        ApplicationContextRunner runner = new ApplicationContextRunner().withUserConfiguration(ProductionSecurityGuard.class);

        for (String nonProdProfile : List.of("dev", "test")) {
            runner
                .withPropertyValues(
                    "spring.profiles.active=" + nonProdProfile,
                    "SESSION_COOKIE_SECURE=false",
                    "AI_SERVICE_KEY=dev-key",
                    "BOOTSTRAP_ADMIN=true",
                    "ADMIN_PASSWORD=weak"
                )
                .run(context -> assertNull(context.getStartupFailure(), nonProdProfile + " 环境不得误触发 prod 强校验"));
        }

        runner
            .withPropertyValues(
                "spring.profiles.active=prod",
                "server.servlet.session.cookie.secure=true",
                "spring.datasource.url=jdbc:mysql://mysql:3306/campus?sslMode=VERIFY_IDENTITY",
                "campus.redis.enabled=true",
                "campus.redis.security-password=sec-pass",
                "campus.redis.cache-password=cache-pass",
                "campus.redis.namespace=cs:prod",
                "campus.ai.url=http://ai:8100",
                "campus.ai.service-key=LeakSentinelWeakKey12"
            )
            .run(context -> {
                Throwable failure = context.getStartupFailure();
                assertNotNull(failure, "prod 环境弱密钥必须阻断启动");
                assertFalse(failure.toString().contains("LeakSentinelWeakKey12"), "启动异常链严禁包含密钥明文");
            });

        runner
            .withPropertyValues(
                "spring.profiles.active=prod",
                "server.servlet.session.cookie.secure=true",
                "spring.datasource.url=jdbc:mysql://mysql:3306/campus?sslMode=VERIFY_IDENTITY",
                "campus.redis.enabled=true",
                "campus.redis.security-password=sec-pass",
                "campus.redis.cache-password=cache-pass",
                "campus.redis.namespace=cs:prod",
                "campus.ai.url=https://ai.internal.example.com",
                "campus.security.require-tls-ai=true",
                "campus.ai.service-key=" + STRONG_AI_KEY,
                "campus.ai.secret.master-key=M4st3r#K3y_Prod_AiPr0v1der_9xQ7wL2nR8vT5",
                "campus.bootstrap.enabled=true",
                "campus.bootstrap.password=" + STRONG_ADMIN_PWD
            )
            .run(context -> assertNull(context.getStartupFailure(), "合规 prod 配置应正常完成启动校验"));
    }

    @Test
    void sessionSecurityConfigEmitsHardenedResponseHeadersWithoutBreakingPublicRoutesOrCsp() throws Exception {
        try (AnnotationConfigWebApplicationContext context = new AnnotationConfigWebApplicationContext()) {
            MockServletContext servletContext = new MockServletContext();
            context.setServletContext(servletContext);
            MockEnvironment env = new MockEnvironment()
                .withProperty("campus.security.rate-limit-enabled", "false")
                .withProperty("campus.images.provider", "LOCAL");
            context.setEnvironment(env);
            context.register(HeaderTestMvcConfig.class);
            context.refresh();

            MockMvc mockMvc = MockMvcBuilders.webAppContextSetup(context).apply(springSecurity()).build();

            for (String publicPath : List.of("/api/v1/categories", "/images/milk.webp")) {
                MvcResult okResult = mockMvc
                    .perform(get(publicPath))
                    .andExpect(status().isOk())
                    .andExpect(header().string("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()"))
                    .andExpect(header().string("Cross-Origin-Opener-Policy", "same-origin"))
                    .andExpect(header().string("Cross-Origin-Resource-Policy", "same-origin"))
                    .andExpect(header().string("X-Content-Type-Options", "nosniff"))
                    .andExpect(header().string("Referrer-Policy", "strict-origin-when-cross-origin"))
                    .andReturn();
                String csp = okResult.getResponse().getHeader("Content-Security-Policy");
                assertNotNull(csp);
                assertTrue(csp.contains("default-src 'self'"));
                assertTrue(csp.contains("frame-ancestors 'none'"));
            }

            mockMvc
                .perform(get("/api/v1/orders"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()"))
                .andExpect(header().string("Cross-Origin-Opener-Policy", "same-origin"))
                .andExpect(header().string("Cross-Origin-Resource-Policy", "same-origin"))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"));
        }
    }

    @Test
    void rateLimitFiltersEmitRetryAfterAndIgnoreSpoofedXForwardedForHeaders() throws Exception {
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        RequestQuotaRepository localQuotaRepo = new RequestQuotaRepository(emptyBeans.getBeanProvider(RedisClients.class));
        FilterChain okChain = (req, res) -> ((MockHttpServletResponse) res).setStatus(200);

        // 1) AuthenticationRateFilter：同一真实对端 IP 伪造不同 X-Forwarded-For 仍被精准限流，且其他真实 IP 不受污染
        AuthenticationRateFilter authFilter = new AuthenticationRateFilter(mapper, true, localQuotaRepo);
        for (int i = 0; i < 30; i++) {
            MockHttpServletRequest req = new MockHttpServletRequest("POST", "/api/v1/auth/register");
            req.setRemoteAddr("198.51.100.10");
            req.addHeader("X-Forwarded-For", "10.0.0." + i);
            req.addHeader("X-Real-IP", "172.16.0." + i);
            req.addHeader("Forwarded", "for=192.0.2." + i);
            MockHttpServletResponse res = new MockHttpServletResponse();
            authFilter.doFilter(req, res, okChain);
            assertEquals(200, res.getStatus());
        }
        MockHttpServletRequest authBlocked = new MockHttpServletRequest("POST", "/api/v1/auth/register");
        authBlocked.setRemoteAddr("198.51.100.10");
        authBlocked.addHeader("X-Forwarded-For", "8.8.8.8");
        MockHttpServletResponse authBlockedRes = new MockHttpServletResponse();
        authFilter.doFilter(authBlocked, authBlockedRes, okChain);
        assertEquals(429, authBlockedRes.getStatus());
        int authRetry = Integer.parseInt(authBlockedRes.getHeader("Retry-After"));
        assertTrue(authRetry >= 1 && authRetry <= 300);
        assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), mapper.readTree(authBlockedRes.getContentAsString()).get("code").asText());

        MockHttpServletRequest cleanClient = new MockHttpServletRequest("POST", "/api/v1/auth/register");
        cleanClient.setRemoteAddr("198.51.100.99");
        cleanClient.addHeader("X-Forwarded-For", "198.51.100.10");
        MockHttpServletResponse cleanRes = new MockHttpServletResponse();
        authFilter.doFilter(cleanClient, cleanRes, okChain);
        assertEquals(200, cleanRes.getStatus(), "伪造被封禁 IP 的转发头不得误伤其他真实客户端");

        // 2) PublicAntiCrawlerFilter：忽略伪造转发头，超限返回 Retry-After，连续 3 次违例升级 300s 封禁
        CampusRedisHub hub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), mapper);
        PublicAntiCrawlerFilter crawlerFilter = new PublicAntiCrawlerFilter(mapper, true, localQuotaRepo, hub);
        for (int i = 0; i < 600; i++) {
            MockHttpServletRequest req = new MockHttpServletRequest("GET", "/api/v1/products/page");
            req.setRemoteAddr("203.0.113.55");
            req.addHeader("X-Forwarded-For", "10.99." + i / 250 + "." + (i % 250));
            MockHttpServletResponse res = new MockHttpServletResponse();
            crawlerFilter.doFilter(req, res, okChain);
            assertEquals(200, res.getStatus());
        }
        MockHttpServletResponse firstViolation = new MockHttpServletResponse();
        MockHttpServletRequest over1 = new MockHttpServletRequest("GET", "/api/v1/products/page");
        over1.setRemoteAddr("203.0.113.55");
        over1.addHeader("X-Forwarded-For", "1.2.3.4");
        crawlerFilter.doFilter(over1, firstViolation, okChain);
        assertEquals(429, firstViolation.getStatus());
        int browseRetry = Integer.parseInt(firstViolation.getHeader("Retry-After"));
        assertTrue(browseRetry >= 1 && browseRetry <= 60);

        crawlerFilter.doFilter(over1, new MockHttpServletResponse(), okChain);
        MockHttpServletResponse thirdViolation = new MockHttpServletResponse();
        crawlerFilter.doFilter(over1, thirdViolation, okChain);
        assertEquals(429, thirdViolation.getStatus());
        assertEquals("300", thirdViolation.getHeader("Retry-After"), "第 3 次触发突发限流须升级为 300 秒封禁");

        // 3) ProtectedQuotaFilter：超限返回标准 Retry-After 与 A0007，运行期仓储故障返回 503 拒绝绕过
        ProtectedQuotaFilter protectedFilter = new ProtectedQuotaFilter(null, mapper, true);
        for (int i = 0; i < 10; i++) {
            MockHttpServletRequest aiReq = new MockHttpServletRequest("POST", "/api/v1/ai/chat");
            aiReq.setUserPrincipal(() -> "buyer-quota-1");
            MockHttpServletResponse aiRes = new MockHttpServletResponse();
            protectedFilter.doFilter(aiReq, aiRes, okChain);
            assertEquals(200, aiRes.getStatus());
        }
        MockHttpServletRequest aiOver = new MockHttpServletRequest("POST", "/api/v1/ai/chat");
        aiOver.setUserPrincipal(() -> "buyer-quota-1");
        MockHttpServletResponse aiOverRes = new MockHttpServletResponse();
        protectedFilter.doFilter(aiOver, aiOverRes, okChain);
        assertEquals(429, aiOverRes.getStatus());
        int aiRetry = Integer.parseInt(aiOverRes.getHeader("Retry-After"));
        assertTrue(aiRetry >= 1 && aiRetry <= 60);
        assertEquals(ResponseCode.AUTH_RATE_LIMITED.getCode(), mapper.readTree(aiOverRes.getContentAsString()).get("code").asText());

        ProtectedQuotaFilter failingQuotaFilter = new ProtectedQuotaFilter(
            (policy, subject, permits, seconds) -> {
                throw new IllegalStateException("redis-security-down");
            },
            mapper,
            true
        );
        MockHttpServletResponse failClosedRes = new MockHttpServletResponse();
        failingQuotaFilter.doFilter(aiOver, failClosedRes, okChain);
        assertEquals(503, failClosedRes.getStatus());
    }

    @Test
    void degradedLocalFallbackMapsStayStrictlyBoundedUnderHighCardinalityIpFlood() throws Exception {
        AtomicLong clockMillis = new AtomicLong(1_700_000_000_000L);
        int maxEntries = 64;
        IRequestQuotaRepository brokenRedisQuotas = (policy, subject, permits, seconds) -> {
            throw new IllegalStateException("redis-security-unavailable");
        };
        DefaultListableBeanFactory emptyBeans = new DefaultListableBeanFactory();
        CampusRedisHub hub = new CampusRedisHub(emptyBeans.getBeanProvider(RedisClients.class), mapper);

        PublicAntiCrawlerFilter crawlerFilter = new PublicAntiCrawlerFilter(mapper, true, brokenRedisQuotas, hub, maxEntries, clockMillis::get);
        AuthenticationRateFilter authFilter = new AuthenticationRateFilter(mapper, true, null, maxEntries, clockMillis::get);
        ProtectedQuotaFilter quotaFilter = new ProtectedQuotaFilter(null, mapper, true, maxEntries, clockMillis::get);
        FilterChain okChain = (req, res) -> ((MockHttpServletResponse) res).setStatus(200);

        // 模拟 2,500 个随机伪造 IP 洪泛：所有本地窗口必须严格 <= maxEntries，绝不无界增长
        for (int i = 0; i < 2_500; i++) {
            String floodIp = "10." + ((i >> 16) & 0xFF) + "." + ((i >> 8) & 0xFF) + "." + (i & 0xFF);
            MockHttpServletRequest browseReq = new MockHttpServletRequest("GET", "/api/v1/discovery/home");
            browseReq.setRemoteAddr(floodIp);
            crawlerFilter.doFilter(browseReq, new MockHttpServletResponse(), okChain);
            assertTrue(crawlerFilter.localBrowseWindowCount() <= maxEntries, "浏览降级窗口不得突破容量上限");

            MockHttpServletRequest loginReq = new MockHttpServletRequest("POST", "/api/v1/auth/login");
            loginReq.setRemoteAddr(floodIp);
            authFilter.doFilter(loginReq, new MockHttpServletResponse(), okChain);
            assertTrue(authFilter.localWindowCount() <= maxEntries, "认证降级窗口不得突破容量上限");

            MockHttpServletRequest verifyReq = new MockHttpServletRequest("POST", "/api/v1/merchants/m1/orders/o1/verify");
            int userSeq = i;
            verifyReq.setUserPrincipal(() -> "staff-" + userSeq);
            quotaFilter.doFilter(verifyReq, new MockHttpServletResponse(), okChain);
            assertTrue(quotaFilter.localWindowCount() <= maxEntries, "保护配额本地窗口不得突破容量上限");
        }

        // 在安全 Redis 故障期间，单一高频抓取 IP 仍被本地降级窗口拦截并返回 Retry-After
        String scraperIp = "198.51.100.200";
        for (int i = 0; i < 600; i++) {
            MockHttpServletRequest req = new MockHttpServletRequest("GET", "/api/v1/products");
            req.setRemoteAddr(scraperIp);
            MockHttpServletResponse res = new MockHttpServletResponse();
            crawlerFilter.doFilter(req, res, okChain);
            assertEquals(200, res.getStatus());
        }
        MockHttpServletRequest burstOver = new MockHttpServletRequest("GET", "/api/v1/products");
        burstOver.setRemoteAddr(scraperIp);
        MockHttpServletResponse burstOverRes = new MockHttpServletResponse();
        crawlerFilter.doFilter(burstOver, burstOverRes, okChain);
        assertEquals(429, burstOverRes.getStatus());
        assertNotNull(burstOverRes.getHeader("Retry-After"));

        // 推进时钟跨过 60s 窗口后，过期条目优先回收，正常访问自动恢复
        clockMillis.addAndGet(61_000L);
        MockHttpServletResponse recoveredRes = new MockHttpServletResponse();
        crawlerFilter.doFilter(burstOver, recoveredRes, okChain);
        assertEquals(200, recoveredRes.getStatus());
        assertTrue(crawlerFilter.localBrowseWindowCount() <= maxEntries);
    }

    @Test
    void publicAntiCrawlerFilterKeepsPropagatingToHealthyHubAndProtectsHotAttackerUnderLruEviction() throws Exception {
        AtomicLong clockMillis = new AtomicLong(1_700_000_000_000L);
        int smallCap = 4;
        FilterChain okChain = (req, res) -> ((MockHttpServletResponse) res).setStatus(200);

        // 1) 当安全 Redis 正常时，即使 localViolations 已达到容量上限，仍须持续向 redisHub 上报违例以维护集群 Penalty-Box
        ICampusRedisPort healthyHub = mock(ICampusRedisPort.class);
        when(healthyHub.isIpBanned(anyString())).thenReturn(false);
        when(healthyHub.recordRateViolationAndMaybeBan(anyString())).thenReturn(0L);
        IRequestQuotaRepository alwaysOverQuota = (policy, subject, permits, seconds) -> 30L;
        PublicAntiCrawlerFilter healthyFilter = new PublicAntiCrawlerFilter(mapper, true, alwaysOverQuota, healthyHub, smallCap, clockMillis::get);

        for (int i = 0; i < smallCap + 3; i++) {
            MockHttpServletRequest req = new MockHttpServletRequest("GET", "/api/v1/products");
            req.setRemoteAddr("198.51.100." + (i + 1));
            MockHttpServletResponse res = new MockHttpServletResponse();
            healthyFilter.doFilter(req, res, okChain);
            assertEquals(429, res.getStatus());
        }
        assertEquals(smallCap, healthyFilter.localViolationCount());
        verify(healthyHub, times(smallCap + 3)).recordRateViolationAndMaybeBan(anyString());

        // 2) Redis 降级时，LRU 淘汰应优先淘汰冷流量 IP，持续高频攻击源不得被 1 次性冷 IP 洪泛挤出窗口
        IRequestQuotaRepository brokenQuotas = (policy, subject, permits, seconds) -> {
            throw new IllegalStateException("redis-down");
        };
        PublicAntiCrawlerFilter degradedFilter = new PublicAntiCrawlerFilter(mapper, true, brokenQuotas, null, smallCap, clockMillis::get);
        String hotScraper = "203.0.113.250";
        for (int i = 0; i < 600; i++) {
            MockHttpServletRequest scraperReq = new MockHttpServletRequest("GET", "/api/v1/products");
            scraperReq.setRemoteAddr(hotScraper);
            MockHttpServletResponse scraperRes = new MockHttpServletResponse();
            degradedFilter.doFilter(scraperReq, scraperRes, okChain);
            assertEquals(200, scraperRes.getStatus());

            // 持续穿插大量 1 次性冷 IP，总数远超 smallCap
            MockHttpServletRequest coldReq = new MockHttpServletRequest("GET", "/api/v1/products");
            coldReq.setRemoteAddr("10.1." + i / 250 + "." + (i % 250));
            degradedFilter.doFilter(coldReq, new MockHttpServletResponse(), okChain);
            assertTrue(degradedFilter.localBrowseWindowCount() <= smallCap);
        }
        MockHttpServletRequest overReq = new MockHttpServletRequest("GET", "/api/v1/products");
        overReq.setRemoteAddr(hotScraper);
        MockHttpServletResponse overRes = new MockHttpServletResponse();
        degradedFilter.doFilter(overReq, overRes, okChain);
        assertEquals(429, overRes.getStatus(), "持续高频抓取源在 LRU 淘汰下不得被冷 IP 挤出而重置配额");
        assertNotNull(overRes.getHeader("Retry-After"));
    }

    @Configuration
    @EnableWebMvc
    @EnableWebSecurity
    @Import({ SessionSecurityConfig.class, ProductImageStorageConfig.class, StubPublicController.class })
    static class HeaderTestMvcConfig {

        @Bean
        ObjectMapper objectMapper() {
            return new ObjectMapper();
        }

        @Bean
        IUserAccountService userAccountService() {
            return mock(IUserAccountService.class);
        }

        @Bean
        IRequestQuotaRepository requestQuotaRepository() {
            return (policy, subject, permits, seconds) -> 0L;
        }
    }

    @RestController
    static class StubPublicController {

        @GetMapping(value = "/api/v1/categories", produces = MediaType.APPLICATION_JSON_VALUE)
        public Map<String, String> categories() {
            return Map.of("code", "0000");
        }

        @GetMapping(value = "/images/milk.webp", produces = MediaType.APPLICATION_OCTET_STREAM_VALUE)
        public byte[] image() {
            return new byte[] { 1, 2, 3 };
        }
    }
}
