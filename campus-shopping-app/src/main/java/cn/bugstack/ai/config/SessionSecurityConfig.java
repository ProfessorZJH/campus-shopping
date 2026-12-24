package cn.bugstack.ai.config;

import cn.bugstack.ai.cases.shoppingai.agent.TurnCapabilityTokenService;
import cn.bugstack.ai.domain.identity.adapter.port.ICampusRedisPort;
import cn.bugstack.ai.domain.identity.service.IUserAccountService;
import cn.bugstack.ai.domain.shoppingai.service.IConversationService;
import cn.bugstack.ai.infrastructure.config.ProductImageStorageProperties;
import cn.bugstack.ai.trigger.http.AccountStatusFilter;
import cn.bugstack.ai.trigger.http.AgentInternalToolAuthFilter;
import cn.bugstack.ai.trigger.http.ApiErrorWriter;
import cn.bugstack.ai.trigger.http.AuthenticationRateFilter;
import cn.bugstack.ai.trigger.http.PublicAntiCrawlerFilter;
import cn.bugstack.ai.trigger.http.RequestBodyLimitFilter;
import cn.bugstack.ai.types.enums.ResponseCode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.DispatcherType;
import java.util.List;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpMethod;
import org.springframework.security.config.Customizer;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.access.intercept.AuthorizationFilter;
import org.springframework.security.web.authentication.logout.*;
import org.springframework.security.web.authentication.session.*;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.security.web.csrf.*;
import org.springframework.security.web.header.writers.CrossOriginOpenerPolicyHeaderWriter;
import org.springframework.security.web.header.writers.CrossOriginResourcePolicyHeaderWriter;
import org.springframework.security.web.header.writers.ReferrerPolicyHeaderWriter;

/** 同源 Cookie Session 认证：不混用内存 Basic 账号和 JWT。 */
@Configuration
public class SessionSecurityConfig {

    @org.springframework.beans.factory.annotation.Value("${campus.security.rate-limit-enabled:true}")
    private boolean rateLimitEnabled;

    @Bean
    public SecurityContextRepository securityContextRepository() {
        HttpSessionSecurityContextRepository repository = new HttpSessionSecurityContextRepository();
        repository.setDisableUrlRewriting(true);
        return repository;
    }

    @Bean
    public CsrfTokenRepository csrfTokenRepository() {
        return new HttpSessionCsrfTokenRepository();
    }

    @Bean
    public SessionAuthenticationStrategy sessionAuthenticationStrategy(CsrfTokenRepository csrfTokenRepository) {
        return new CompositeSessionAuthenticationStrategy(
            List.of(new ChangeSessionIdAuthenticationStrategy(), new CsrfAuthenticationStrategy(csrfTokenRepository))
        );
    }

    @Bean
    public LogoutHandler sessionLogoutHandler(SecurityContextRepository repository, CsrfTokenRepository csrfTokenRepository) {
        SecurityContextLogoutHandler contextHandler = new SecurityContextLogoutHandler();
        contextHandler.setSecurityContextRepository(repository);
        return new CompositeLogoutHandler(new CsrfLogoutHandler(csrfTokenRepository), contextHandler, new CookieClearingLogoutHandler("JSESSIONID"));
    }

    @Bean
    @Order(1)
    public SecurityFilterChain internalAgentToolSecurityFilterChain(
        HttpSecurity http,
        ObjectProvider<TurnCapabilityTokenService> tokenServiceProvider,
        ObjectProvider<IConversationService> conversationsProvider,
        ObjectMapper mapper,
        @Value("${campus.ai.service-key:}") String aiServiceKey,
        @Value("${campus.ai.agent.allow-empty-service-key:false}") boolean allowEmptyServiceKey
    ) throws Exception {
        return http
            .securityMatcher("/internal/v1/ai/tools/**")
            .csrf(AbstractHttpConfigurer::disable)
            .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .requestCache(AbstractHttpConfigurer::disable)
            .formLogin(AbstractHttpConfigurer::disable)
            .httpBasic(AbstractHttpConfigurer::disable)
            .logout(AbstractHttpConfigurer::disable)
            .authorizeHttpRequests(a -> a.requestMatchers("/internal/v1/ai/tools/**").hasAuthority("ROLE_AGENT_TOOL_INTERNAL").anyRequest().denyAll())
            .exceptionHandling(e ->
                e
                    .authenticationEntryPoint((request, response, exception) -> ApiErrorWriter.write(mapper, response, ResponseCode.AUTH_UNAUTHENTICATED))
                    .accessDeniedHandler((request, response, exception) -> ApiErrorWriter.write(mapper, response, ResponseCode.AUTH_FORBIDDEN))
            )
            .addFilterBefore(new RequestBodyLimitFilter(mapper), AuthorizationFilter.class)
            .addFilterBefore(
                new AgentInternalToolAuthFilter(
                    aiServiceKey,
                    tokenServiceProvider.getIfAvailable(),
                    conversationsProvider.getIfAvailable(),
                    mapper,
                    allowEmptyServiceKey
                ),
                AuthorizationFilter.class
            )
            .build();
    }

    @Bean
    @Order(2)
    public SecurityFilterChain securityFilterChain(
        HttpSecurity http,
        SecurityContextRepository repository,
        CsrfTokenRepository csrfRepository,
        LogoutHandler sessionLogoutHandler,
        IUserAccountService accountService,
        ObjectMapper mapper,
        cn.bugstack.ai.domain.identity.adapter.repository.IRequestQuotaRepository quotas,
        ProductImageStorageProperties images,
        cn.bugstack.ai.infrastructure.config.QiniuPublicHttpPolicy publicHttpPolicy,
        ObjectProvider<ICampusRedisPort> redisHubProvider,
        @org.springframework.beans.factory.annotation.Value("${campus.genui.frame-origin:}") String genuiFrameOrigin
    ) throws Exception {
        return http
            .securityContext(s -> s.securityContextRepository(repository).requireExplicitSave(true))
            .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.IF_REQUIRED))
            // 登录、注册也保留 CSRF 校验，不使用 permitAll 代替安全校验。
            .csrf(c -> c.csrfTokenRepository(csrfRepository))
            .headers(h ->
                h
                    .contentSecurityPolicy(c -> c.policyDirectives(cspPolicy(images, publicHttpPolicy, genuiFrameOrigin)))
                    .contentTypeOptions(Customizer.withDefaults())
                    .referrerPolicy(r -> r.policy(ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
                    .permissionsPolicyHeader(p -> p.policy("camera=(), microphone=(), geolocation=(), payment=()"))
                    .crossOriginOpenerPolicy(coop -> coop.policy(CrossOriginOpenerPolicyHeaderWriter.CrossOriginOpenerPolicy.SAME_ORIGIN))
                    .crossOriginResourcePolicy(corp -> corp.policy(CrossOriginResourcePolicyHeaderWriter.CrossOriginResourcePolicy.SAME_ORIGIN))
            )
            .requestCache(AbstractHttpConfigurer::disable)
            .formLogin(AbstractHttpConfigurer::disable)
            .httpBasic(AbstractHttpConfigurer::disable)
            // 退出统一从 IAuthApi 对应 Controller 进入，复用框架 LogoutHandler。
            .logout(AbstractHttpConfigurer::disable)
            .authorizeHttpRequests(a ->
                a
                    .dispatcherTypeMatchers(DispatcherType.ERROR)
                    .permitAll()
                    .requestMatchers(
                        HttpMethod.GET,
                        "/",
                        "/index.html",
                        "/ui.bundle.js",
                        "/chunks/**",
                        "/assets/**",
                        "/src/styles/**",
                        "/vendor/**",
                        "/images/**",
                        "/media/**",
                        "/favicon.ico"
                    )
                    .permitAll()
                    .requestMatchers(
                        HttpMethod.GET,
                        "/api/v1/auth/csrf",
                        "/api/v1/products",
                        "/api/v1/products/*",
                        "/api/v1/products/*/reviews",
                        "/api/v1/products/*/recommendations",
                        "/api/v1/discovery/home",
                        "/api/v1/categories",
                        "/api/v1/merchants/public",
                        "/api/v1/merchants/public/page",
                        "/api/v1/merchants/public/{merchantId}"
                    )
                    .permitAll()
                    .requestMatchers(HttpMethod.POST, "/api/v1/auth/register", "/api/v1/auth/login")
                    .anonymous()
                    .requestMatchers("/api/v1/**")
                    .authenticated()
                    .anyRequest()
                    .denyAll()
            )
            .exceptionHandling(e ->
                e
                    .authenticationEntryPoint((request, response, exception) -> ApiErrorWriter.write(mapper, response, ResponseCode.AUTH_UNAUTHENTICATED))
                    .accessDeniedHandler((request, response, exception) ->
                        ApiErrorWriter.write(
                            mapper,
                            response,
                            exception instanceof CsrfException ? ResponseCode.AUTH_CSRF_INVALID : ResponseCode.AUTH_FORBIDDEN
                        )
                    )
            )
            .addFilterBefore(new RequestBodyLimitFilter(mapper), CsrfFilter.class)
            .addFilterBefore(new AuthenticationRateFilter(mapper, rateLimitEnabled, quotas), CsrfFilter.class)
            .addFilterBefore(new PublicAntiCrawlerFilter(mapper, rateLimitEnabled, quotas, redisHubProvider.getIfAvailable()), AuthorizationFilter.class)
            .addFilterBefore(new AccountStatusFilter(accountService, sessionLogoutHandler, mapper), AuthorizationFilter.class)
            .addFilterAfter(new cn.bugstack.ai.trigger.http.ProtectedQuotaFilter(quotas, mapper, rateLimitEnabled), AuthorizationFilter.class)
            .build();
    }

    /**
     * 图片只允许同源、data: 与已校验的七牛下载域名；未完整配置七牛时保持原策略字节语义。
     * downloadDomain 由 qiniuEnabled() 统一规范化并校验为纯 host，不接受任意 scheme 或通配符。
     * 本机公开测试模式只额外追加精确的 http://<测试host>，其余字符不变。
     */
    static String cspPolicy(ProductImageStorageProperties images, cn.bugstack.ai.infrastructure.config.QiniuPublicHttpPolicy publicHttpPolicy) {
        return cspPolicy(images, publicHttpPolicy, "");
    }

    static String cspPolicy(
        ProductImageStorageProperties images,
        cn.bugstack.ai.infrastructure.config.QiniuPublicHttpPolicy publicHttpPolicy,
        String genuiFrameOrigin
    ) {
        String imgSrc = images != null && images.qiniuEnabled() ? "'self' data: https://" + images.getQiniu().getDownloadDomain() : "'self' data:";
        String extra = publicHttpPolicy != null ? publicHttpPolicy.cspImageSource() : "";
        if (!extra.isEmpty()) imgSrc = imgSrc + " " + extra;
        // 使用标准最小权限 'wasm-unsafe-eval' 与 worker-src 'self' 支持同源 QuickJS-NG WASM 沙箱 Worker；
        // 严禁放开全局 'unsafe-eval'。
        String base =
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self'; img-src " +
            imgSrc +
            "; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
        // 仅当显式配置且通过严格单源校验时才追加 frame-src（未配置时字节语义 100% 不变）
        String trimmedFrame = genuiFrameOrigin == null ? "" : genuiFrameOrigin.trim();
        if (trimmedFrame.matches("^https?://(?:127\\.0\\.0\\.1|localhost)(?::\\d{2,5})?$|^https://[A-Za-z0-9.-]+(?::\\d{2,5})?$")) {
            base = base + "; frame-src 'self' " + trimmedFrame;
        }
        return base;
    }
}
